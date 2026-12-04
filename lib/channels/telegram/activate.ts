import { randomBytes } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import {
  CHANNEL_CONNECTIONS,
  createConnectionLifecycle,
  decideConnectionLifecycle,
} from "@/lib/channels";
import {
  atualizarEstadoDaSessaoTelegram,
  prepararSessaoTelegram,
  resolverSessaoTelegram,
  telegramSessionReferenceKeys,
} from "@/lib/channels/telegram/session";
import { deleteTelegramWebhook } from "@/lib/channels/telegram/bot-api";
import { decryptWebhookSecret, encryptWebhookSecret } from "@/lib/webhooks/secrets";
import { basePublicaDoWebhookTelegram } from "@/lib/webhooks/url-publica";
import { logger } from "@/lib/logger";
import { reserveTelegramConnection, TelegramConnectionReservationError } from "./reservation";
import { releasePausedTelegramUpdates } from "./release-paused-updates";

type TelegramConnectionForActivation = {
  id: string;
  telegram_bot_connection_id?: string | null;
  telegram_bot_id: string;
  display_name: string;
  token_encrypted: string;
  status: string;
  webhook_path_token: string | null;
};

function telegramMetadataWith(metadata: unknown, patch: Record<string, unknown>) {
  const root =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : {};
  const telegram =
    root.telegram && typeof root.telegram === "object" && !Array.isArray(root.telegram)
      ? (root.telegram as Record<string, unknown>)
      : {};
  return { ...root, telegram: { ...telegram, ...patch } };
}

/** Shared activation path for the multibot API and its singular compatibility facade. */
export async function activateTelegramBot(input: {
  requestId: string;
  organizationId: string;
  actorUserId: string;
  req: NextRequest;
  action: "activate" | "reactivate";
  connection_id: string;
  authDb: SupabaseClient;
  admin: SupabaseClient;
  connection: TelegramConnectionForActivation;
}): Promise<NextResponse> {
  const { admin, connection } = input;
  if (input.action === "activate" || input.action === "reactivate") {
    if (!basePublicaDoWebhookTelegram()) {
      return fail(
        "base_publica_nao_configurada",
        "Configure TELEGRAM_WEBHOOK_BASE_URL ou NEXT_PUBLIC_APP_URL com um endereço HTTPS público antes de ativar este bot.",
        503,
        { requestId: input.requestId, details: { code: "telegram_webhook_base_not_configured" } },
      );
    }
    const token = await decryptWebhookSecret(admin, String(connection.token_encrypted));
    if (!token)
      return fail(
        "unprocessable_entity",
        "Não foi possível abrir a credencial cifrada deste bot.",
        422,
        { requestId: input.requestId },
      );
    const { data: receiveBinding, error: bindingError } = await admin
      .from("telegram_bot_surface_capabilities")
      .select("capability")
      .eq("organization_id", input.organizationId)
      .in(
        "connection_id",
        telegramSessionReferenceKeys({
          id: connection.id,
          telegram_bot_connection_id: connection.telegram_bot_connection_id,
        }),
      )
      .eq("surface", "inbox")
      .in("capability", ["receive_messages", "human_replies", "ai_replies"]);
    if (bindingError)
      return fail("internal_error", "Não foi possível validar o uso de Inbox deste bot.", 500, {
        requestId: input.requestId,
      });
    const capabilities = new Set((receiveBinding ?? []).map((row) => row.capability));
    if (
      !capabilities.has("receive_messages") ||
      (!capabilities.has("human_replies") && !capabilities.has("ai_replies"))
    )
      return fail(
        "state_conflict",
        "Configure o recebimento e ao menos um tipo de resposta na Inbox antes de ativar o bot.",
        409,
        { requestId: input.requestId },
      );

    const driver = CHANNEL_CONNECTIONS.get("telegram");
    const lifecycle = createConnectionLifecycle(driver);
    const identity = await lifecycle.validate(token);
    if (!identity || identity.providerAccountId !== connection.telegram_bot_id)
      return fail("invalid_credentials", "O token não é mais válido para este bot.", 422, {
        requestId: input.requestId,
      });
    const { data: allCapabilities, error: allCapabilitiesError } = await admin
      .from("telegram_bot_surface_capabilities")
      .select("surface, capability")
      .eq("organization_id", input.organizationId)
      .in(
        "connection_id",
        telegramSessionReferenceKeys({
          id: connection.id,
          telegram_bot_connection_id: connection.telegram_bot_connection_id,
        }),
      );
    if (allCapabilitiesError)
      return fail("internal_error", "Não foi possível validar as permissões deste bot.", 500, {
        requestId: input.requestId,
      });
    const record = {
      provider: "telegram" as const,
      status: connection.status as
        "draft" | "configured" | "active" | "paused" | "disconnected" | "error" | "deleted",
      grants: Object.values(
        (allCapabilities ?? []).reduce<Record<string, { surface: string; capabilities: string[] }>>(
          (map, row) => {
            const binding = map[row.surface] ?? {
              surface: row.surface,
              capabilities: [] as string[],
            };
            (binding.capabilities as string[]).push(row.capability);
            map[row.surface] = binding;
            return map;
          },
          {},
        ),
      ),
    };
    const requiredGrants = [{ surface: "inbox", capability: "receive_messages" }] as const;
    // Preflight the shared state machine before preparing credentials/webhook.
    // The driver runs only after we resolve the canonical channel_sessions ID.
    const lifecycleDecision = decideConnectionLifecycle(record, "activate", requiredGrants);
    if (!lifecycleDecision.allowed) {
      const message =
        lifecycleDecision.reason === "already_active"
          ? "Esse bot já está ativo no Telegram."
          : lifecycleDecision.reason === "missing_required_grant"
            ? "Configure o recebimento e ao menos um tipo de resposta na Inbox antes de ativar o bot."
            : "Este bot não pode ser ativado no estado atual.";
      return fail("state_conflict", message, 409, { requestId: input.requestId });
    }
    // Reconnect rotates the Telegram secret but keeps the public webhook route stable.
    // Only legacy sessions without a route need a new path token.
    const pathToken = connection.webhook_path_token || randomBytes(32).toString("base64url");
    const webhookSecret = randomBytes(32).toString("base64url");
    const encryptedSecret = await encryptWebhookSecret(admin, webhookSecret);
    if (!encryptedSecret)
      return fail(
        "unprocessable_entity",
        "A instalação não conseguiu cifrar o segredo do webhook.",
        422,
        { requestId: input.requestId },
      );

    const { session: telegramSession, error: telegramSessionError } = await resolverSessaoTelegram(
      admin,
      {
        organizationId: input.organizationId,
        referenceId: input.connection_id,
      },
    );
    if (telegramSessionError || !telegramSession) {
      return fail(
        "internal_error",
        "Não foi possível localizar a sessão canônica do bot Telegram.",
        500,
        {
          requestId: input.requestId,
          details: { code: "telegram_session_lookup_failed" },
        },
      );
    }
    let reservation;
    try {
      reservation = await reserveTelegramConnection(input.authDb, admin, {
        organizationId: input.organizationId,
        channelSessionId: telegramSession.id,
        botId: connection.telegram_bot_id,
        requestId: input.requestId,
        action: input.action,
      });
    } catch (cause) {
      const code =
        cause instanceof TelegramConnectionReservationError
          ? cause.code
          : "telegram_connection_reservation_failed";
      const status = cause instanceof TelegramConnectionReservationError ? cause.status : 503;
      return fail(
        code === "telegram_connection_in_progress" || code === "telegram_bot_already_registered"
          ? "state_conflict"
          : "upstream_unavailable",
        code === "telegram_connection_in_progress"
          ? "Outra operação deste bot ainda está em andamento. Aguarde e tente novamente."
          : code === "telegram_bot_already_registered"
            ? "Este bot já está sendo usado por outra conexão ativa."
            : "Não foi possível reservar a conexão do Telegram com segurança. Tente novamente.",
        status,
        { requestId: input.requestId, details: { code } },
      );
    }
    const finishReservation = async (status: "succeeded" | "failed") => {
      try {
        await reservation.finish(status);
        return true;
      } catch (cause) {
        logger.error("[telegram.connection] falha ao fechar reserva da conexão", {
          request_id: input.requestId,
          organization_id: input.organizationId,
          connection_id: input.connection_id,
          outcome: status,
          code:
            cause instanceof TelegramConnectionReservationError
              ? cause.code
              : "telegram_connection_checkpoint_failed",
        });
        return false;
      }
    };

    if (
      !(await prepararSessaoTelegram(admin, {
        organizationId: input.organizationId,
        connectionId: telegramSession.id,
        botId: connection.telegram_bot_id,
        displayName: connection.display_name,
        actorUserId: input.actorUserId,
        encryptedToken: String(connection.token_encrypted),
        webhookPathToken: pathToken,
        encryptedSecret,
      }))
    ) {
      await finishReservation("failed");
      return fail("internal_error", "Não foi possível preparar a sessão da Inbox Telegram.", 500, {
        requestId: input.requestId,
      });
    }
    const context = {
      organizationId: input.organizationId,
      connectionId: telegramSession.id,
      actorUserId: input.actorUserId,
      expectedAccountId: connection.telegram_bot_id,
      request: input.req,
    };
    let activated;
    try {
      activated = await lifecycle.activate(context, record, requiredGrants);
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "telegram_webhook_setup_failed";
      await deleteTelegramWebhook(token).catch(() => undefined);
      await admin
        .from("channel_sessions")
        .update({
          status: "STOPPED",
          status_reason: "telegram_webhook_setup_failed",
          webhook_path_token: randomBytes(32).toString("base64url"),
        })
        .eq("organization_id", input.organizationId)
        .eq("id", telegramSession.id)
        .eq("provider", "telegram");
      await atualizarEstadoDaSessaoTelegram(admin, {
        organizationId: input.organizationId,
        connectionId: telegramSession.id,
        status: "STOPPED",
        reason: "telegram_webhook_setup_failed",
        webhookPathToken: randomBytes(32).toString("base64url"),
      });
      await finishReservation("failed");
      const identityMismatch = code === "telegram_bot_identity_mismatch";
      const localConfigurationFailure =
        code.startsWith("telegram_session_") ||
        code.startsWith("telegram_webhook_session_") ||
        code === "telegram_expected_bot_identity_missing" ||
        code === "telegram_webhook_request_context_missing" ||
        code === "telegram_webhook_base_not_configured";
      const networkFailure = code.startsWith("telegram_network_error_");
      const kind = identityMismatch
        ? "state_conflict"
        : localConfigurationFailure
          ? "internal_error"
          : networkFailure
            ? "upstream_unavailable"
            : "upstream_error";
      const status = identityMismatch
        ? 409
        : localConfigurationFailure
          ? 500
          : networkFailure
            ? 503
            : 502;
      const message = identityMismatch
        ? "O token salvo não corresponde ao bot desta conexão. Confira o token antes de ativar."
        : localConfigurationFailure
          ? "Não foi possível preparar as credenciais e a sessão canônica do bot. Consulte o diagnóstico da solicitação."
          : networkFailure
            ? "Não foi possível alcançar a API do Telegram para configurar o webhook. Tente novamente."
            : "O Telegram não aceitou a configuração do webhook. Confira o token e a URL pública do CRM.";
      return fail(kind, message, status, {
        requestId: input.requestId,
        details: { code },
      });
    }
    if (!activated.allowed) {
      await finishReservation("failed");
      await atualizarEstadoDaSessaoTelegram(admin, {
        organizationId: input.organizationId,
        connectionId: telegramSession.id,
        status: "STOPPED",
        reason: "telegram_activation_preflight_changed",
        webhookPathToken: randomBytes(32).toString("base64url"),
      });
      return fail(
        "state_conflict",
        "O estado do bot mudou durante a ativação. Atualize e tente novamente.",
        409,
        {
          requestId: input.requestId,
          details: { code: activated.reason },
        },
      );
    }

    const { error: updateError } = await admin
      .from("channel_sessions")
      .update({
        status: "WORKING",
        status_reason: null,
        webhook_path_token: pathToken,
        webhook_secret_encrypted: encryptedSecret,
        metadata: telegramMetadataWith(telegramSession.metadata, {
          webhook_connected_at: new Date().toISOString(),
          webhook_reconcile_error: null,
          webhook_reconcile_error_at: null,
          last_updated_by: input.actorUserId,
        }),
      })
      .eq("organization_id", input.organizationId)
      .eq("id", telegramSession.id)
      .eq("provider", "telegram");
    if (updateError) {
      await deleteTelegramWebhook(token).catch(() => undefined);
      await atualizarEstadoDaSessaoTelegram(admin, {
        organizationId: input.organizationId,
        connectionId: telegramSession.id,
        status: "STOPPED",
        reason: "telegram_webhook_persist_failed",
        webhookPathToken: randomBytes(32).toString("base64url"),
      });
      await finishReservation("failed");
      return fail(
        "internal_error",
        "O webhook foi aceito, mas não foi possível registrar o estado. Tente ativar novamente.",
        500,
        { requestId: input.requestId },
      );
    }
    const { error: releaseError } = await admin
      .from("webhook_events_log")
      .update({ status: "received", error_message: null })
      .eq("organization_id", input.organizationId)
      .eq("channel_session_id", telegramSession.id)
      .eq("provider", "telegram")
      .eq("status", "error")
      .eq("error_message", "telegram_legacy_deferred_waiting_for_activation")
      .like("event_type", "telegram.legacy.deferred.%");
    const { error: coreReleaseError } = await releasePausedTelegramUpdates(admin, {
      organizationId: input.organizationId,
      channelSessionId: telegramSession.id,
    });
    if (releaseError || coreReleaseError) {
      await finishReservation("succeeded");
      logger.error("[telegram] sessão ativada, mas updates adiados não foram liberados", {
        organization_id: input.organizationId,
        channel_session_id: telegramSession.id,
        request_id: input.requestId,
        legacy_detail: releaseError?.message.slice(0, 160) ?? null,
        core_detail: coreReleaseError?.message.slice(0, 160) ?? null,
      });
      return fail(
        "internal_error",
        "Bot ativado, mas não foi possível liberar updates adiados.",
        500,
        {
          requestId: input.requestId,
          details: { code: "telegram_deferred_updates_release_failed" },
        },
      );
    }
    await audit({
      action: "telegram.bot_activated",
      actorUserId: input.actorUserId,
      organizationId: input.organizationId,
      resourceType: "telegram_bot_connection",
      resourceId: input.connection_id,
      requestId: input.requestId,
      metadata: { telegram_bot_id: connection.telegram_bot_id },
    });
    if (!(await finishReservation("succeeded"))) {
      return fail(
        "internal_error",
        "Bot ativado, mas o CRM não confirmou o encerramento da operação. Aguarde antes de repetir.",
        503,
        {
          requestId: input.requestId,
          details: { code: "telegram_connection_checkpoint_failed" },
        },
      );
    }
    return ok({ status: "active" }, { requestId: input.requestId });
  }
  return fail("internal_error", "A ativação Telegram terminou sem estado final.", 500, {
    requestId: input.requestId,
    details: { code: "telegram_activation_without_outcome" },
  });
}
