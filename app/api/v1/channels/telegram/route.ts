import { randomBytes, randomUUID } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { audit } from "@/lib/audit";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { activateTelegramBot } from "@/lib/channels/telegram/activate";
import { archiveTelegramConnection } from "@/lib/channels/telegram/archive-connection";
import {
  createTelegramBotConnection,
  legacyTelegramStatusFromSession,
  saveTelegramBotBindings,
} from "@/lib/channels/telegram/connection-admin";
import { telegramModuleDisabledResponse } from "@/lib/channels/telegram/module-guard";
import { decryptWebhookSecret, encryptWebhookSecret } from "@/lib/webhooks/secrets";
import { setTelegramWebhook } from "@/lib/channels/telegram/bot-api";
import { basePublicaDoWebhookTelegram } from "@/lib/webhooks/url-publica";
import { CHANNEL_CONNECTIONS, createConnectionLifecycle } from "@/lib/channels";
import { reserveTelegramConnection } from "@/lib/channels/telegram/reservation";
import { telegramWebhookUpdatesForGrants } from "@/lib/channels/telegram/webhook-updates";
import {
  isManagedTelegramSession,
  resolverSessaoTelegram,
  telegramSessionReferenceKeys,
} from "@/lib/channels/telegram/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const surfaceNames = ["inbox", "team_alerts", "human_cases"] as const;
const capabilitiesBySurface = {
  inbox: ["receive_messages", "human_replies", "ai_replies", "group_messages"],
  team_alerts: ["send_alerts"],
  human_cases: ["read_cases", "reply_to_cases"],
} as const;
type Surface = keyof typeof capabilitiesBySurface;

const connectSchema = z.object({
  display_name: z.string().trim().min(1).max(80),
  token: z
    .string()
    .trim()
    .regex(/^\d{5,15}:[A-Za-z0-9_-]{20,}$/),
});

const settingsSchema = z
  .object({
    connection_id: z.string().uuid(),
    bindings: z
      .array(
        z.object({
          surface: z.enum(surfaceNames),
          capabilities: z.array(z.string().min(1).max(40)).max(10),
        }),
      )
      .max(5),
  })
  .superRefine((input, context) => {
    const surfaces = new Set<string>();
    for (const binding of input.bindings) {
      if (surfaces.has(binding.surface)) {
        context.addIssue({ code: "custom", message: "surface_duplicated" });
      }
      surfaces.add(binding.surface);
      const allowed: readonly string[] = capabilitiesBySurface[binding.surface as Surface];
      for (const capability of binding.capabilities) {
        if (!allowed.includes(capability)) {
          context.addIssue({ code: "custom", message: "capability_not_allowed_for_surface" });
        }
      }
      if (
        binding.capabilities.includes("group_messages") &&
        !binding.capabilities.includes("receive_messages")
      ) {
        context.addIssue({ code: "custom", message: "group_messages_requires_receive_messages" });
      }
    }
  });

const lifecycleSchema = z.object({
  action: z.enum(["activate", "pause", "reactivate", "disconnect", "delete"]),
  connection_id: z.string().uuid(),
});

function telegramMetadataWith(
  metadata: unknown,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const current =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : {};
  const telegram =
    current.telegram && typeof current.telegram === "object" && !Array.isArray(current.telegram)
      ? (current.telegram as Record<string, unknown>)
      : {};
  return { ...current, telegram: { ...telegram, ...patch } };
}

function codigoSeguroDaFalhaTelegram(cause: unknown, fallback: string): string {
  const message = cause instanceof Error ? cause.message : "";
  return message.match(/^(telegram_[a-z0-9_]{1,80})/i)?.[1] ?? fallback;
}

export async function GET(): Promise<NextResponse> {
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: "channel_sessions" });
  if (!authz.ok) return authz.response;
  const moduleDisabled = await telegramModuleDisabledResponse(requestId);
  if (moduleDisabled) return moduleDisabled;
  const admin = createAdminClient();
  const { data: rows, error } = await admin
    .from("channel_sessions")
    .select(
      "id, telegram_bot_connection_id, telegram_bot_id, display_name, metadata, status, status_reason, archived_at, created_at, updated_at",
    )
    .eq("organization_id", authz.org.orgId)
    .eq("provider", "telegram")
    .is("archived_at", null)
    .order("created_at", { ascending: false });
  if (error)
    return fail("internal_error", "Não foi possível carregar os bots Telegram.", 500, {
      requestId,
    });

  // Keep native core Telegram sessions out of this fork-specific multi-bot UI.
  // The managed marker remains valid after the temporary legacy alias is retired.
  const managedRows = (rows ?? []).filter((row) => isManagedTelegramSession(row));
  const ids = [...new Set(managedRows.flatMap((row) => telegramSessionReferenceKeys(row)))];
  const { data: bindings, error: bindingsError } = ids.length
    ? await admin
        .from("telegram_bot_bindings")
        .select("connection_id, surface")
        .eq("organization_id", authz.org.orgId)
        .in("connection_id", ids)
    : { data: [], error: null };
  if (bindingsError)
    return fail("internal_error", "Não foi possível carregar os usos dos bots.", 500, {
      requestId,
    });

  const { data: capabilities, error: capabilitiesError } = ids.length
    ? await admin
        .from("telegram_bot_surface_capabilities")
        .select("connection_id, surface, capability")
        .eq("organization_id", authz.org.orgId)
        .in("connection_id", ids)
    : { data: [], error: null };
  if (capabilitiesError)
    return fail("internal_error", "Não foi possível carregar as permissões dos bots.", 500, {
      requestId,
    });

  const result = managedRows.map((row) => {
    const referenceKeys = telegramSessionReferenceKeys(row);
    const rowBindings = (bindings ?? []).filter((binding) =>
      referenceKeys.includes(binding.connection_id),
    );
    const surfaces = [...new Set(rowBindings.map((binding) => binding.surface))];
    return {
      // New clients must use the core session ID. The resolver still accepts
      // the legacy alias at API boundaries while the database cutover runs.
      id: row.id,
      telegram_bot_id: row.telegram_bot_id,
      bot_username:
        typeof (row.metadata as { telegram?: { bot_username?: unknown } } | null)?.telegram
          ?.bot_username === "string"
          ? (row.metadata as { telegram: { bot_username: string } }).telegram.bot_username
          : null,
      display_name: row.display_name,
      token_last4:
        typeof (row.metadata as { telegram?: { token_last4?: unknown } } | null)?.telegram
          ?.token_last4 === "string"
          ? (row.metadata as { telegram: { token_last4: string } }).telegram.token_last4
          : "",
      status: legacyTelegramStatusFromSession(row),
      created_at: row.created_at,
      channel_session_id: row.id,
      bindings: surfaces.map((surface) => ({
        surface,
        capabilities: (capabilities ?? [])
          .filter(
            (capability) =>
              referenceKeys.includes(capability.connection_id) && capability.surface === surface,
          )
          .map((capability) => capability.capability),
      })),
    };
  });
  return ok({ bots: result }, { requestId });
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: "channel_sessions" });
  if (!authz.ok) return authz.response;
  const moduleDisabled = await telegramModuleDisabledResponse(requestId);
  if (moduleDisabled) return moduleDisabled;
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;
  const parsed = connectSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success)
    return fail("validation_error", "Informe um nome e um token de bot Telegram válido.", 422, {
      requestId,
    });

  const admin = createAdminClient();
  const authDb = await createClient();
  const created = await createTelegramBotConnection(admin, {
    organizationId: authz.org.orgId,
    actorUserId: authz.user.id,
    requestId,
    authDb,
    token: parsed.data.token,
    displayName: parsed.data.display_name,
  });
  if (!created.ok && created.reason === "invalid_credentials")
    return fail(
      "invalid_credentials",
      "O Telegram não validou esse token. Confira o token no BotFather e tente novamente.",
      422,
      { requestId },
    );
  if (!created.ok && created.reason === "credential_validation_unavailable")
    return fail(
      "telegram_validation_unavailable",
      "Não foi possível validar o bot com o Telegram agora. Nenhum bot foi salvo; tente novamente.",
      503,
      { requestId, details: { code: created.detail ?? created.reason } },
    );
  if (!created.ok && created.reason === "credential_encryption_unavailable")
    return fail(
      "unprocessable_entity",
      "A instalação não está pronta para armazenar credenciais com segurança. Avise o administrador.",
      422,
      { requestId },
    );
  if (!created.ok && created.reason === "bot_already_registered")
    return fail(
      "state_conflict",
      "Este bot já está conectado em uma organização desta instalação.",
      409,
      {
        requestId,
      },
    );
  if (!created.ok && created.reason === "archived_session_ambiguous")
    return fail(
      "state_conflict",
      "Há mais de uma sessão arquivada para este bot. A restauração automática foi bloqueada para preservar o histórico; peça uma revisão administrativa.",
      409,
      { requestId, details: { code: created.reason } },
    );
  if (!created.ok && created.reason === "archived_session_requires_review")
    return fail(
      "state_conflict",
      "Este bot pertence a uma sessão arquivada fora do modo multibot. A restauração automática foi bloqueada para não trocar a origem do histórico.",
      409,
      { requestId, details: { code: created.reason } },
    );
  if (!created.ok && created.reason === "connection_reservation_failed")
    return fail(
      created.status === 403 ? "forbidden" : "state_conflict",
      created.status === 403
        ? "Sua sessão não pode restaurar este bot. Confira a permissão de administrador e a confirmação adicional da conta."
        : "Não foi possível reservar a identidade deste bot para restauração. Atualize a página e tente novamente.",
      created.status ?? 503,
      { requestId, details: { code: created.detail ?? created.reason } },
    );
  if (
    !created.ok &&
    (created.reason === "connection_lookup_failed" ||
      created.reason === "connection_restore_failed")
  )
    return fail(
      "internal_error",
      "Não foi possível restaurar a sessão Telegram arquivada. O histórico foi preservado; atualize a lista antes de tentar novamente.",
      500,
      { requestId, details: { code: created.detail ?? created.reason } },
    );
  if (!created.ok)
    return fail("internal_error", "Não foi possível salvar o bot validado.", 500, {
      requestId,
      details: { code: created.detail ?? created.reason },
    });
  const { bot } = created;

  if (!bot.restored) {
    await audit({
      action: "telegram.bot_connected",
      actorUserId: authz.user.id,
      organizationId: authz.org.orgId,
      resourceType: "telegram_bot_connection",
      resourceId: bot.id,
      requestId,
      metadata: { telegram_bot_id: bot.telegram_bot_id, bot_username: bot.bot_username },
    });
  }
  const { token_encrypted: _tokenEncrypted, ...publicBot } = bot;
  return ok({ bot: publicBot }, { status: 201, requestId });
}

export async function PATCH(req: NextRequest): Promise<NextResponse> {
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: "channel_sessions" });
  if (!authz.ok) {
    logger.warn("[telegram.settings] autorização recusada", {
      requestId,
      status: authz.response.status,
    });
    return authz.response;
  }
  const moduleDisabled = await telegramModuleDisabledResponse(requestId);
  if (moduleDisabled) return moduleDisabled;
  const supportDenied = await requireSupportWrite();
  if (supportDenied) {
    logger.warn("[telegram.settings] gravação recusada pela guarda de suporte", {
      requestId,
      status: supportDenied.status,
    });
    return supportDenied;
  }
  const body = await req.json().catch(() => null);
  const lifecycle = lifecycleSchema.safeParse(body);
  if (lifecycle.success) {
    return manageLifecycle({
      requestId,
      organizationId: authz.org.orgId,
      actorUserId: authz.user.id,
      req,
      ...lifecycle.data,
    });
  }

  const parsed = settingsSchema.safeParse(body);
  if (!parsed.success) {
    logger.warn("[telegram.settings] payload recusado pela validação", {
      requestId,
      issues: parsed.error.issues.map((issue) => ({ code: issue.code, path: issue.path })),
    });
    return fail("validation_error", "As opções de uso do bot são inválidas.", 422, { requestId });
  }

  const admin = createAdminClient();
  const { session: resolvedSession, error: resolveError } = await resolverSessaoTelegram(admin, {
    organizationId: authz.org.orgId,
    referenceId: parsed.data.connection_id,
  });
  if (resolveError) {
    const ambiguous = resolveError.code === "ambiguous_telegram_session_reference";
    const invalid = resolveError.code === "invalid_telegram_session_reference";
    return fail(
      ambiguous ? "state_conflict" : invalid ? "validation_error" : "internal_error",
      ambiguous
        ? "A referência deste bot corresponde a mais de uma sessão. Atualize a lista e tente novamente."
        : invalid
          ? "A referência do bot Telegram é inválida."
          : "Não foi possível resolver a sessão do bot Telegram.",
      ambiguous ? 409 : invalid ? 422 : 500,
      { requestId, details: { code: resolveError.code ?? "telegram_session_lookup_failed" } },
    );
  }
  if (!resolvedSession) {
    return fail("not_found", "Esse bot não foi encontrado nesta organização.", 404, { requestId });
  }
  const { data: connection, error: connectionError } = await admin
    .from("channel_sessions")
    .select(
      "id, telegram_bot_connection_id, telegram_bot_id, status, status_reason, archived_at, metadata, telegram_token_encrypted, webhook_path_token, webhook_secret_encrypted",
    )
    .eq("organization_id", authz.org.orgId)
    .eq("id", resolvedSession.id)
    .eq("provider", "telegram")
    .is("archived_at", null)
    .maybeSingle();
  if (connectionError) {
    logger.error("[telegram.settings] falha ao consultar a conexão", {
      requestId,
      code: connectionError.code,
      message: connectionError.message,
    });
    return fail("internal_error", "Não foi possível verificar o estado do bot.", 500, {
      requestId,
    });
  }
  if (!connection) {
    logger.warn("[telegram.settings] conexão não encontrada na organização ativa", { requestId });
    return fail("not_found", "Esse bot não foi encontrado nesta organização.", 404, { requestId });
  }
  const { data: existingBindings, error: bindingsReadError } = await admin
    .from("telegram_bot_bindings")
    .select("surface")
    .eq("organization_id", authz.org.orgId)
    .in("connection_id", telegramSessionReferenceKeys(resolvedSession));
  const { data: existingCapabilities, error: capabilitiesReadError } = await admin
    .from("telegram_bot_surface_capabilities")
    .select("surface, capability")
    .eq("organization_id", authz.org.orgId)
    .in("connection_id", telegramSessionReferenceKeys(resolvedSession));
  if (bindingsReadError || capabilitiesReadError) {
    const error = bindingsReadError ?? capabilitiesReadError;
    logger.error("[telegram.settings] falha ao ler permissões existentes para preservação", {
      requestId,
      code: error?.code,
    });
    return fail("internal_error", "Não foi possível carregar as permissões atuais do bot.", 500, {
      requestId,
    });
  }

  const visibleSurfaces = new Set<string>(surfaceNames);
  const visibleBindings = parsed.data.bindings.map((binding) => {
    const allowed = capabilitiesBySurface[binding.surface] as readonly string[];
    const preservedCapabilities = (existingCapabilities ?? [])
      .filter(
        (current) => current.surface === binding.surface && !allowed.includes(current.capability),
      )
      .map((current) => current.capability);
    return {
      surface: binding.surface,
      capabilities: Array.from(new Set([...binding.capabilities, ...preservedCapabilities])),
    };
  });
  const hiddenSurfaces = [
    ...new Set(
      (existingBindings ?? [])
        .map((binding) => binding.surface)
        .filter((surface) => !visibleSurfaces.has(surface)),
    ),
  ];
  const hiddenBindings = hiddenSurfaces.map((surface) => ({
    surface,
    capabilities: [
      ...new Set(
        (existingCapabilities ?? [])
          .filter((capability) => capability.surface === surface)
          .map((capability) => capability.capability),
      ),
    ],
  }));
  const payload = [...visibleBindings, ...hiddenBindings];
  const reconcilesActiveWebhook =
    legacyTelegramStatusFromSession(connection) === "active" &&
    Boolean(connection.webhook_path_token && connection.telegram_bot_id);
  const telegramWebhookBase = reconcilesActiveWebhook ? basePublicaDoWebhookTelegram() : null;
  if (reconcilesActiveWebhook && !telegramWebhookBase) {
    return fail(
      "base_publica_nao_configurada",
      "Configure TELEGRAM_WEBHOOK_BASE_URL ou NEXT_PUBLIC_APP_URL com um endereço HTTPS público antes de alterar as permissões deste bot ativo.",
      503,
      { requestId, details: { code: "telegram_webhook_base_not_configured" } },
    );
  }
  let webhookReservation: Awaited<ReturnType<typeof reserveTelegramConnection>> | null = null;
  if (reconcilesActiveWebhook) {
    try {
      webhookReservation = await reserveTelegramConnection(await createClient(), admin, {
        organizationId: authz.org.orgId,
        channelSessionId: connection.id,
        botId: connection.telegram_bot_id!,
        requestId,
        action: "webhook_reconcile",
      });
    } catch (cause) {
      const code =
        cause instanceof Error ? cause.message : "telegram_connection_reservation_failed";
      return fail(
        "state_conflict",
        code.includes("telegram_connection_in_progress")
          ? "Outra operação deste bot ainda está em andamento. Aguarde e tente novamente."
          : "Não foi possível reservar a conexão antes de atualizar o webhook.",
        code.includes("telegram_connection_in_progress") ? 409 : 503,
        { requestId, details: { code } },
      );
    }
  }
  const { data, error } = await saveTelegramBotBindings(admin, {
    organizationId: authz.org.orgId,
    connectionId: connection.id,
    actorUserId: authz.user.id,
    bindings: payload,
  });
  if (error?.code === "P0002") {
    await webhookReservation?.finish("failed").catch(() => undefined);
    logger.warn("[telegram.settings] RPC não encontrou a conexão", {
      requestId,
      code: error.code,
      message: error.message,
    });
    return fail("not_found", "Esse bot não foi encontrado nesta organização.", 404, { requestId });
  }
  if (error) {
    await webhookReservation?.finish("failed").catch(() => undefined);
    logger.error("[telegram.settings] RPC de gravação falhou", {
      requestId,
      code: error.code,
      message: error.message,
      hint: error.hint,
    });
    return fail("internal_error", "Não foi possível salvar a configuração do bot.", 500, {
      requestId,
    });
  }
  if (!data) {
    await webhookReservation?.finish("failed").catch(() => undefined);
    logger.error("[telegram.settings] RPC não confirmou a gravação", { requestId });
    return fail("internal_error", "A configuração do bot não foi confirmada.", 500, { requestId });
  }

  // Existing active bots may still have a webhook created before group callbacks
  // and membership updates were required. Reconcile without dropping pending updates.
  if (reconcilesActiveWebhook && connection.webhook_path_token && webhookReservation) {
    const token = await decryptWebhookSecret(admin, String(connection.telegram_token_encrypted));
    const webhookSecret = connection.webhook_secret_encrypted
      ? await decryptWebhookSecret(admin, String(connection.webhook_secret_encrypted))
      : null;
    try {
      if (!token || !webhookSecret) throw new Error("telegram_webhook_credentials_unavailable");
      await setTelegramWebhook({
        token,
        url: `${telegramWebhookBase}/api/v1/webhooks/channel/${connection.webhook_path_token}`,
        secretToken: webhookSecret,
        allowedUpdates: telegramWebhookUpdatesForGrants(
          payload.map((binding) => ({
            surface: binding.surface,
            capabilities: binding.capabilities,
          })),
        ),
      });
      await admin
        .from("channel_sessions")
        .update({
          status_reason: null,
          updated_at: new Date().toISOString(),
          metadata: telegramMetadataWith(connection.metadata, {
            webhook_reconcile_error: null,
            webhook_reconcile_error_at: null,
          }),
        })
        .eq("organization_id", authz.org.orgId)
        .eq("id", connection.id);
    } catch (error) {
      await webhookReservation.finish("failed").catch(() => undefined);
      logger.error("[telegram.settings] falha ao reconciliar eventos do webhook", {
        requestId,
        code: error instanceof Error ? error.message : "telegram_webhook_reconcile_failed",
      });
      await admin
        .from("channel_sessions")
        .update({
          updated_at: new Date().toISOString(),
          metadata: telegramMetadataWith(connection.metadata, {
            webhook_reconcile_error: "settings_webhook_reconcile_failed",
            webhook_reconcile_error_at: new Date().toISOString(),
          }),
        })
        .eq("organization_id", authz.org.orgId)
        .eq("id", connection.id);
      return fail(
        "upstream_error",
        "As permissões foram salvas, mas não foi possível atualizar o webhook do Telegram. Tente salvar novamente ou verifique a conexão.",
        502,
        { requestId },
      );
    }
    try {
      await webhookReservation.finish("succeeded");
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "telegram_connection_checkpoint_failed";
      return fail(
        "internal_error",
        "As permissões e o webhook foram atualizados, mas o CRM não confirmou o encerramento. Aguarde antes de repetir.",
        503,
        { requestId, details: { code } },
      );
    }
  }

  await audit({
    action: "telegram.bot_settings_updated",
    actorUserId: authz.user.id,
    organizationId: authz.org.orgId,
    resourceType: "telegram_bot_connection",
    resourceId: parsed.data.connection_id,
    requestId,
    metadata: { surfaces: payload.map((binding) => binding.surface) },
  });
  return ok({ saved: true }, { requestId });
}

async function manageLifecycle(input: {
  requestId: string;
  organizationId: string;
  actorUserId: string;
  req: NextRequest;
  action: z.infer<typeof lifecycleSchema>["action"];
  connection_id: string;
}): Promise<NextResponse> {
  const admin = createAdminClient();
  const authDb = await createClient();
  const { session: resolvedSession, error: resolveError } = await resolverSessaoTelegram(admin, {
    organizationId: input.organizationId,
    referenceId: input.connection_id,
  });
  if (resolveError) {
    const ambiguous = resolveError.code === "ambiguous_telegram_session_reference";
    const invalid = resolveError.code === "invalid_telegram_session_reference";
    return fail(
      ambiguous ? "state_conflict" : invalid ? "validation_error" : "internal_error",
      ambiguous
        ? "A referência deste bot corresponde a mais de uma sessão. Atualize a lista e tente novamente."
        : invalid
          ? "A referência do bot Telegram é inválida."
          : "Não foi possível resolver a sessão do bot Telegram.",
      ambiguous ? 409 : invalid ? 422 : 500,
      {
        requestId: input.requestId,
        details: { code: resolveError.code ?? "telegram_session_lookup_failed" },
      },
    );
  }
  if (!resolvedSession)
    return fail("not_found", "Esse bot não foi encontrado nesta organização.", 404, {
      requestId: input.requestId,
    });
  const { data: connection, error } = await admin
    .from("channel_sessions")
    .select(
      "id, telegram_bot_connection_id, telegram_bot_id, display_name, metadata, telegram_token_encrypted, status, status_reason, archived_at, webhook_path_token",
    )
    .eq("organization_id", input.organizationId)
    .eq("id", resolvedSession.id)
    .eq("provider", "telegram")
    .is("archived_at", null)
    .maybeSingle();
  if (error)
    return fail("internal_error", "Não foi possível carregar o bot Telegram.", 500, {
      requestId: input.requestId,
    });
  if (!connection || !connection.telegram_bot_id || !connection.telegram_token_encrypted)
    return fail("not_found", "Esse bot não foi encontrado nesta organização.", 404, {
      requestId: input.requestId,
    });
  const legacyStatus = legacyTelegramStatusFromSession(connection);
  const connectionForLifecycle = {
    id: connection.id,
    telegram_bot_connection_id: connection.telegram_bot_connection_id,
    telegram_bot_id: connection.telegram_bot_id,
    display_name: connection.display_name ?? "Telegram bot",
    token_encrypted: connection.telegram_token_encrypted,
    status: legacyStatus,
    webhook_path_token: connection.webhook_path_token,
  };

  if (input.action === "activate" || input.action === "reactivate") {
    return activateTelegramBot({
      requestId: input.requestId,
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      req: input.req,
      action: input.action,
      connection_id: connection.id,
      authDb,
      admin,
      connection: connectionForLifecycle as {
        id: string;
        telegram_bot_connection_id: string | null;
        telegram_bot_id: string;
        display_name: string;
        token_encrypted: string;
        status: string;
        webhook_path_token: string | null;
      },
    });
  }

  if (input.action === "delete") {
    const archived = await archiveTelegramConnection({
      admin,
      authDb,
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      requestId: input.requestId,
      connection: {
        ...connection,
        telegram_bot_id: connection.telegram_bot_id,
      },
    });
    if (!archived.ok)
      return fail("telegram_archive_failed", archived.message, archived.status, {
        requestId: input.requestId,
        details: { code: archived.code },
      });

    await audit({
      action: "telegram.bot_deleted",
      actorUserId: input.actorUserId,
      organizationId: input.organizationId,
      resourceType: "telegram_bot_connection",
      resourceId: connection.telegram_bot_connection_id ?? connection.id,
      requestId: input.requestId,
      metadata: {
        telegram_bot_id: connection.telegram_bot_id,
        webhook_removed: archived.webhookRemoved,
        webhook_cleanup_code: archived.warningCode,
        reservation_finish_code: archived.reservationFinishCode,
        deletion_entrypoint: "multibot_lifecycle",
      },
    });
    return ok(
      {
        status: "deleted",
        webhook_removed: archived.webhookRemoved,
        warning_code: archived.warningCode,
      },
      { requestId: input.requestId },
    );
  }

  const deveTentarRemoverWebhook = legacyStatus === "active";
  let token: string | null = null;
  try {
    token = deveTentarRemoverWebhook
      ? await decryptWebhookSecret(admin, String(connection.telegram_token_encrypted))
      : null;
  } catch (cause) {
    return fail(
      "unprocessable_entity",
      "Não foi possível abrir a credencial cifrada deste bot para remover o webhook.",
      422,
      {
        requestId: input.requestId,
        details: {
          code: codigoSeguroDaFalhaTelegram(cause, "telegram_session_credential_unavailable"),
        },
      },
    );
  }
  if (legacyStatus === "active" && !token)
    return fail(
      "unprocessable_entity",
      "Não foi possível abrir a credencial cifrada deste bot para remover o webhook.",
      422,
      { requestId: input.requestId },
    );

  let lifecycleReservation: Awaited<ReturnType<typeof reserveTelegramConnection>> | null = null;
  if (token && deveTentarRemoverWebhook) {
    try {
      lifecycleReservation = await reserveTelegramConnection(authDb, admin, {
        organizationId: input.organizationId,
        channelSessionId: connection.id,
        botId: connection.telegram_bot_id,
        requestId: input.requestId,
        action: "deactivate",
      });
    } catch (cause) {
      const code =
        cause instanceof Error ? cause.message : "telegram_connection_reservation_failed";
      return fail(
        "state_conflict",
        code.includes("telegram_connection_in_progress")
          ? "Outra operação deste bot ainda está em andamento. Aguarde e tente novamente."
          : "Não foi possível reservar a conexão antes de remover o webhook.",
        code.includes("telegram_connection_in_progress") ? 409 : 503,
        { requestId: input.requestId, details: { code } },
      );
    }
    try {
      const lifecycle = createConnectionLifecycle(CHANNEL_CONNECTIONS.get("telegram"));
      const { data: allCapabilities } = await admin
        .from("telegram_bot_surface_capabilities")
        .select("surface, capability")
        .eq("organization_id", input.organizationId)
        .in("connection_id", telegramSessionReferenceKeys(connection));
      const record = {
        provider: "telegram" as const,
        status: legacyStatus as
          "draft" | "configured" | "active" | "paused" | "disconnected" | "error" | "deleted",
        grants: Object.values(
          (allCapabilities ?? []).reduce<
            Record<string, { surface: string; capabilities: string[] }>
          >((map, row) => {
            const binding = map[row.surface] ?? {
              surface: row.surface,
              capabilities: [] as string[],
            };
            (binding.capabilities as string[]).push(row.capability);
            map[row.surface] = binding;
            return map;
          }, {}),
        ),
      };
      const context = {
        organizationId: input.organizationId,
        connectionId: connection.id,
        actorUserId: input.actorUserId,
        expectedAccountId: connection.telegram_bot_id,
      };
      const deactivateDecision = await lifecycle.deactivate(context, record, input.action);
      if (!deactivateDecision.allowed) {
        await lifecycleReservation.finish("failed").catch(() => undefined);
        return fail("state_conflict", "A conexão não pode ser alterada no estado atual.", 409, {
          requestId: input.requestId,
        });
      }
    } catch (cause) {
      await lifecycleReservation.finish("failed").catch(() => undefined);
      return fail(
        "upstream_error",
        "Não foi possível remover o webhook no Telegram; o estado foi mantido.",
        502,
        {
          requestId: input.requestId,
          details: { code: codigoSeguroDaFalhaTelegram(cause, "telegram_webhook_cleanup_failed") },
        },
      );
    }
  }

  {
    const status = input.action === "pause" ? "paused" : "disconnected";
    const rotatedWebhookSecret = await encryptWebhookSecret(
      admin,
      randomBytes(32).toString("base64url"),
    );
    if (!rotatedWebhookSecret) {
      if (token && legacyStatus === "active")
        await lifecycleReservation?.finish("failed").catch(() => undefined);
      return fail(
        "unprocessable_entity",
        "Não foi possível renovar o segredo local do webhook.",
        422,
        {
          requestId: input.requestId,
          details: { code: "telegram_webhook_secret_rotation_failed" },
        },
      );
    }
    const { error: updateError } = await admin
      .from("channel_sessions")
      .update({
        status: "STOPPED",
        status_reason: `telegram_${status}`,
        webhook_path_token: randomBytes(32).toString("base64url"),
        webhook_secret_encrypted: rotatedWebhookSecret,
        metadata: telegramMetadataWith(connection.metadata, {
          last_updated_by: input.actorUserId,
        }),
      })
      .eq("organization_id", input.organizationId)
      .eq("id", connection.id)
      .eq("provider", "telegram");
    if (updateError) {
      if (token && legacyStatus === "active")
        await lifecycleReservation?.finish("failed").catch(() => undefined);
      return fail(
        "internal_error",
        "O webhook foi removido, mas não foi possível salvar o novo estado. Verifique a conexão antes de tentar novamente.",
        500,
        { requestId: input.requestId },
      );
    }
  }

  let reservationFinishCode: string | null = null;
  if (lifecycleReservation) {
    try {
      await lifecycleReservation.finish("succeeded");
    } catch (cause) {
      reservationFinishCode = codigoSeguroDaFalhaTelegram(
        cause,
        "telegram_connection_checkpoint_failed",
      );
      return fail(
        "internal_error",
        "O webhook foi removido, mas o CRM não confirmou o encerramento da operação. Aguarde antes de repetir.",
        503,
        { requestId: input.requestId, details: { code: reservationFinishCode } },
      );
    }
  }

  const actionByState = {
    pause: "telegram.bot_paused",
    disconnect: "telegram.bot_disconnected",
  } as const;
  await audit({
    action: actionByState[input.action],
    actorUserId: input.actorUserId,
    organizationId: input.organizationId,
    resourceType: "telegram_bot_connection",
    resourceId: input.connection_id,
    requestId: input.requestId,
    metadata: {
      telegram_bot_id: connection.telegram_bot_id,
    },
  });
  return ok(
    {
      status: input.action === "pause" ? "paused" : "disconnected",
    },
    { requestId: input.requestId },
  );
}
