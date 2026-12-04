import { randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { CHANNEL_CONNECTIONS, createConnectionLifecycle } from "@/lib/channels";
import { fecharAvisoDePausaDoCanalArquivado } from "@/lib/channels/central-de-pausa";
import { legacyTelegramStatusFromSession } from "@/lib/channels/telegram/connection-admin";
import {
  reserveTelegramConnection,
  TelegramConnectionReservationError,
} from "@/lib/channels/telegram/reservation";
import { logger } from "@/lib/logger";
import { decryptWebhookSecret, encryptWebhookSecret } from "@/lib/webhooks/secrets";

type Connection = {
  id: string;
  telegram_bot_id: string;
  telegram_bot_connection_id?: string | null;
  display_name?: string | null;
  status: string;
  status_reason: string | null;
  archived_at?: string | null;
  telegram_token_encrypted: string | null;
  webhook_path_token: string | null;
  metadata: unknown;
};

type ArchiveInput = {
  admin: SupabaseClient;
  authDb: SupabaseClient;
  organizationId: string;
  actorUserId: string;
  requestId: string;
  connection: Connection;
};

export type ArchiveTelegramResult =
  | {
      ok: true;
      webhookRemoved: boolean;
      warningCode: string | null;
      reservationFinishCode: string | null;
    }
  | { ok: false; code: string; status: number; message: string };

function safeTelegramCode(cause: unknown, fallback: string): string {
  const message = cause instanceof Error ? cause.message : "";
  return message.match(/^(telegram_[a-z0-9_]{1,80})/i)?.[1] ?? fallback;
}

function metadataAfterArchive(metadata: unknown, actorUserId: string): Record<string, unknown> {
  const current =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : {};
  const telegram =
    current.telegram && typeof current.telegram === "object" && !Array.isArray(current.telegram)
      ? (current.telegram as Record<string, unknown>)
      : {};
  return {
    ...current,
    telegram: {
      ...telegram,
      token_last4: "----",
      deleted_by: actorUserId,
      last_updated_by: actorUserId,
    },
  };
}

/**
 * Shared by the multibot lifecycle API and generic channel DELETE. Telegram's
 * pending updates are retained by the registered driver; local secrets and the
 * webhook path are invalidated in the same archive operation.
 */
export async function archiveTelegramConnection(
  input: ArchiveInput,
): Promise<ArchiveTelegramResult> {
  const { admin, authDb, organizationId, actorUserId, requestId, connection } = input;
  const legacyStatus = legacyTelegramStatusFromSession(connection);
  let warningCode: string | null = null;
  let reservation: Awaited<ReturnType<typeof reserveTelegramConnection>> | null = null;

  if (connection.telegram_token_encrypted) {
    let token: string | null = null;
    try {
      token = await decryptWebhookSecret(admin, connection.telegram_token_encrypted);
    } catch {
      warningCode = "telegram_session_credential_unavailable";
    }
    if (!token) warningCode ??= "telegram_session_credential_unavailable";

    if (token) {
      try {
        reservation = await reserveTelegramConnection(authDb, admin, {
          organizationId,
          channelSessionId: connection.id,
          botId: connection.telegram_bot_id,
          requestId,
          action: "deactivate",
        });
      } catch (cause) {
        const code =
          cause instanceof TelegramConnectionReservationError
            ? cause.code
            : "telegram_connection_reservation_failed";
        return {
          ok: false,
          code,
          status: cause instanceof TelegramConnectionReservationError ? cause.status : 503,
          message:
            code === "telegram_connection_in_progress"
              ? "Outra operação deste bot está em andamento; aguarde antes de arquivá-lo."
              : "O CRM não autorizou a reserva do bot para exclusão. Atualize a tela e tente novamente.",
        };
      }

      try {
        const lifecycle = createConnectionLifecycle(CHANNEL_CONNECTIONS.get("telegram"));
        const result = await lifecycle.deactivate(
          {
            organizationId,
            connectionId: connection.id,
            actorUserId,
            expectedAccountId: connection.telegram_bot_id,
          },
          { provider: "telegram", status: legacyStatus, grants: [] },
          "delete",
        );
        if (!result.allowed) {
          await reservation.finish("failed").catch(() => undefined);
          return {
            ok: false,
            code: "telegram_invalid_lifecycle_transition",
            status: 409,
            message:
              "O estado atual do bot não permite arquivamento. Atualize a tela e tente novamente.",
          };
        }
      } catch (cause) {
        warningCode = safeTelegramCode(cause, "telegram_webhook_cleanup_failed");
        logger.warn("[telegram.archive] bot será arquivado sem confirmação da remoção do webhook", {
          request_id: requestId,
          organization_id: organizationId,
          connection_id: connection.id,
          code: warningCode,
        });
      }
    }
  } else {
    warningCode = "telegram_session_credential_unavailable";
  }

  const newWebhookSecret = await encryptWebhookSecret(admin, randomBytes(32).toString("base64url"));
  if (!newWebhookSecret) {
    if (reservation) await reservation.finish("failed").catch(() => undefined);
    return {
      ok: false,
      code: "telegram_webhook_secret_rotation_failed",
      status: 422,
      message: "Não foi possível renovar o segredo local do webhook; o bot não foi arquivado.",
    };
  }

  const { error } = await admin
    .from("channel_sessions")
    .update({
      status: "STOPPED",
      status_reason: "telegram_connection_deleted",
      archived_at: new Date().toISOString(),
      telegram_token_encrypted: null,
      webhook_path_token: randomBytes(32).toString("base64url"),
      webhook_secret_encrypted: newWebhookSecret,
      metadata: metadataAfterArchive(connection.metadata, actorUserId),
    })
    .eq("organization_id", organizationId)
    .eq("id", connection.id)
    .eq("provider", "telegram");
  if (error) {
    if (reservation) await reservation.finish("failed").catch(() => undefined);
    return {
      ok: false,
      code: "telegram_archive_persist_failed",
      status: 500,
      message: "O webhook foi tratado, mas o CRM não conseguiu registrar o arquivamento do bot.",
    };
  }

  // Archiving removes the channel from the active pause scan. Close its open
  // operational notice after the durable archive, using the shared lifecycle.
  await fecharAvisoDePausaDoCanalArquivado(admin, {
    id: connection.id,
    organization_id: organizationId,
  });

  let reservationFinishCode: string | null = null;
  if (reservation) {
    try {
      await reservation.finish(warningCode ? "failed" : "succeeded");
    } catch (cause) {
      reservationFinishCode = safeTelegramCode(cause, "telegram_connection_checkpoint_failed");
      logger.error("[telegram.archive] reserva não foi concluída após arquivamento", {
        request_id: requestId,
        organization_id: organizationId,
        connection_id: connection.id,
        code: reservationFinishCode,
      });
    }
  }

  return {
    ok: true,
    webhookRemoved: warningCode === null,
    warningCode: warningCode ?? reservationFinishCode,
    reservationFinishCode,
  };
}
