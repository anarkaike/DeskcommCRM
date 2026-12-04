import type { SupabaseClient } from "@supabase/supabase-js";
import { randomBytes, randomUUID } from "node:crypto";

import { encryptWebhookSecret } from "@/lib/webhooks/secrets";
import { metadataInicialDoCanal } from "@/lib/ai/elegibilidade/pre-go-live";
import { reactivateChannelSession } from "@/lib/channels/reactivate";
import { logger } from "@/lib/logger";
import { getTelegramBotIdentity, type TelegramBotIdentity } from "./bot-api";
import { isManagedTelegramSession } from "./session";
import { reserveTelegramConnection, TelegramConnectionReservationError } from "./reservation";
import type { ChannelConnectionStatus } from "@/lib/channels/connection-types";

export type TelegramBinding = {
  surface: string;
  capabilities: string[];
};

export type CreateTelegramBotInput = {
  organizationId: string;
  actorUserId: string;
  token: string;
  displayName?: string;
  /** Needed only when an archived managed session must be restored safely. */
  authDb?: SupabaseClient;
  requestId?: string;
};

export type CreateTelegramBotResult =
  | {
      ok: true;
      bot: {
        id: string;
        telegram_bot_id: string;
        bot_username: string | null;
        display_name: string;
        token_encrypted: string;
        token_last4: string;
        status: string;
        created_at: string;
        telegram_bot_connection_id?: string | null;
        restored?: boolean;
      };
    }
  | {
      ok: false;
      reason:
        | "invalid_credentials"
        | "credential_validation_unavailable"
        | "credential_encryption_unavailable"
        | "bot_already_registered"
        | "archived_session_ambiguous"
        | "archived_session_requires_review"
        | "connection_lookup_failed"
        | "connection_restore_failed"
        | "connection_reservation_failed"
        | "connection_persist_failed";
      detail?: string;
      status?: number;
    };

export function legacyTelegramStatusFromSession(session: {
  status: string;
  status_reason: string | null;
  archived_at?: string | null;
}): ChannelConnectionStatus {
  if (session.archived_at) return "deleted";
  if (session.status === "WORKING") return "active";
  if (session.status === "FAILED") return "error";
  switch (session.status_reason) {
    case "telegram_configured":
      return "configured";
    case "telegram_paused":
      return "paused";
    case "telegram_disconnected":
      return "disconnected";
    case "telegram_connection_error":
      return "error";
    default:
      return "draft";
  }
}

/** Shared credential validation and canonical registration for all Telegram entry points. */
export async function createTelegramBotConnection(
  admin: SupabaseClient,
  input: CreateTelegramBotInput,
): Promise<CreateTelegramBotResult> {
  const token = input.token.trim();
  let identity: TelegramBotIdentity;
  try {
    identity = await getTelegramBotIdentity(token);
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : "telegram_get_me_failed";
    if (
      /^telegram_get_me_invalid\b/.test(detail) ||
      /^telegram_get_me_failed:\s*401\b/.test(detail)
    )
      return { ok: false, reason: "invalid_credentials", detail: "telegram_token_rejected" };
    // A transport or non-auth provider failure says nothing about token validity.
    // Keep its sanitized stable code so the operator can diagnose/retry correctly.
    return { ok: false, reason: "credential_validation_unavailable", detail };
  }

  const { data: matchingSessions, error: lookupError } = await admin
    .from("channel_sessions")
    .select(
      "id, telegram_bot_connection_id, telegram_bot_id, display_name, metadata, status, status_reason, archived_at, created_at, webhook_path_token",
    )
    .eq("organization_id", input.organizationId)
    .eq("provider", "telegram")
    .eq("telegram_bot_id", identity.id)
    .limit(3);
  if (lookupError) {
    return {
      ok: false,
      reason: "connection_lookup_failed",
      detail: lookupError.code ?? "telegram_connection_lookup_failed",
    };
  }
  const sessions = matchingSessions ?? [];
  if (sessions.some((session) => !session.archived_at)) {
    return { ok: false, reason: "bot_already_registered" };
  }
  const archived = sessions.filter((session) => Boolean(session.archived_at));
  if (archived.length > 1) return { ok: false, reason: "archived_session_ambiguous" };
  if (archived.length === 1) {
    const session = archived[0];
    if (!session?.archived_at) return { ok: false, reason: "connection_lookup_failed" };
    if (!isManagedTelegramSession(session))
      return { ok: false, reason: "archived_session_requires_review" };
    if (!input.authDb || !input.requestId)
      return { ok: false, reason: "connection_reservation_failed" };
    return restaurarSessaoTelegramArquivada(admin, input.authDb, input, identity, session, token);
  }

  const encrypted = await encryptWebhookSecret(admin, token);
  if (!encrypted) return { ok: false, reason: "credential_encryption_unavailable" };
  const webhookSecret = await encryptWebhookSecret(admin, randomBytes(32).toString("base64url"));
  if (!webhookSecret) return { ok: false, reason: "credential_encryption_unavailable" };

  const displayName =
    input.displayName?.trim() || identity.firstName || identity.username || "Telegram bot";
  const id = randomUUID();
  const webhookPathToken = randomBytes(32).toString("base64url");
  const { data: bot, error } = await admin
    .from("channel_sessions")
    .insert({
      id,
      organization_id: input.organizationId,
      provider: "telegram",
      telegram_bot_id: identity.id,
      display_name: displayName,
      telegram_token_encrypted: encrypted,
      webhook_path_token: webhookPathToken,
      webhook_secret_encrypted: webhookSecret,
      status: "STOPPED",
      status_reason: "telegram_draft",
      created_by: input.actorUserId,
      // Todo canal começa em pré-publicação; manter os dados Telegram sob sua chave própria.
      metadata: {
        ...metadataInicialDoCanal(),
        telegram: {
          integration_mode: "managed",
          bot_username: identity.username,
          token_last4: token.slice(-4),
          last_updated_by: input.actorUserId,
        },
      },
    })
    .select(
      "id, telegram_bot_connection_id, telegram_bot_id, display_name, telegram_token_encrypted, status, status_reason, created_at, metadata",
    )
    .maybeSingle();

  if (error?.code === "23505") return { ok: false, reason: "bot_already_registered" };
  if (error || !bot) {
    return {
      ok: false,
      reason: "connection_persist_failed",
      detail: error?.code ?? "empty_insert_result",
    };
  }

  const metadata = (bot.metadata ?? {}) as { telegram?: Record<string, unknown> };
  const telegram = metadata.telegram ?? {};
  const status = legacyTelegramStatusFromSession(bot);
  return {
    ok: true,
    bot: {
      id: bot.id,
      telegram_bot_id: bot.telegram_bot_id,
      bot_username: typeof telegram.bot_username === "string" ? telegram.bot_username : null,
      display_name: bot.display_name ?? displayName,
      token_encrypted: bot.telegram_token_encrypted ?? encrypted,
      token_last4:
        typeof telegram.token_last4 === "string" ? telegram.token_last4 : token.slice(-4),
      status,
      created_at: bot.created_at,
      restored: false,
    },
  };
}

/** Restore the same managed row; history, grants, name and webhook path stay attached to it. */
async function restaurarSessaoTelegramArquivada(
  admin: SupabaseClient,
  authDb: SupabaseClient,
  input: CreateTelegramBotInput,
  identity: TelegramBotIdentity,
  session: {
    id: string;
    telegram_bot_connection_id: string | null;
    telegram_bot_id: string;
    display_name: string | null;
    metadata: unknown;
    archived_at: string;
    created_at: string;
    webhook_path_token: string | null;
  },
  token: string,
): Promise<CreateTelegramBotResult> {
  const encryptedToken = await encryptWebhookSecret(admin, token);
  const rawWebhookSecret = randomBytes(32).toString("base64url");
  const encryptedWebhookSecret = await encryptWebhookSecret(admin, rawWebhookSecret);
  if (!encryptedToken || !encryptedWebhookSecret)
    return { ok: false, reason: "credential_encryption_unavailable" };

  let reservation;
  try {
    reservation = await reserveTelegramConnection(authDb, admin, {
      organizationId: input.organizationId,
      channelSessionId: session.id,
      botId: identity.id,
      requestId: input.requestId!,
      action: "reactivate",
      allowArchived: true,
    });
  } catch (cause) {
    return {
      ok: false,
      reason: "connection_reservation_failed",
      status: cause instanceof TelegramConnectionReservationError ? cause.status : 503,
      detail:
        cause instanceof TelegramConnectionReservationError
          ? cause.code
          : "telegram_connection_reservation_failed",
    };
  }

  const metadata =
    session.metadata && typeof session.metadata === "object" && !Array.isArray(session.metadata)
      ? (session.metadata as Record<string, unknown>)
      : {};
  const telegram =
    metadata.telegram && typeof metadata.telegram === "object" && !Array.isArray(metadata.telegram)
      ? (metadata.telegram as Record<string, unknown>)
      : {};
  const displayName = session.display_name?.trim() || input.displayName?.trim() || "Telegram bot";
  const webhookPathToken = session.webhook_path_token || randomBytes(32).toString("base64url");
  const result = await reactivateChannelSession(
    admin,
    {
      organizationId: input.organizationId,
      channelSessionId: session.id,
      archivedAt: session.archived_at,
    },
    {
      display_name: displayName,
      telegram_bot_id: identity.id,
      telegram_token_encrypted: encryptedToken,
      webhook_secret_encrypted: encryptedWebhookSecret,
      webhook_path_token: webhookPathToken,
      status: "STOPPED",
      status_reason: "telegram_configured",
      metadata: {
        ...metadata,
        telegram: {
          ...telegram,
          integration_mode: "managed",
          bot_username: identity.username,
          token_last4: token.slice(-4),
          last_updated_by: input.actorUserId,
        },
      },
    },
    {
      userId: input.actorUserId,
      requestId: input.requestId,
      metadata: { provider: "telegram", telegram_bot_id: identity.id, restored: true },
    },
  );
  if (result.error || !result.reactivated) {
    await reservation.finish("failed").catch(() => undefined);
    return {
      ok: false,
      reason: "connection_restore_failed",
      detail: result.error?.code ?? "telegram_archived_session_not_restored",
    };
  }
  try {
    await reservation.finish("succeeded");
  } catch (cause) {
    logger.error("[telegram.connection] sessão restaurada, mas a reserva não foi fechada", {
      request_id: input.requestId,
      organization_id: input.organizationId,
      connection_id: session.id,
      code:
        cause instanceof TelegramConnectionReservationError
          ? cause.code
          : "telegram_connection_checkpoint_failed",
    });
  }

  return {
    ok: true,
    bot: {
      id: session.id,
      telegram_bot_connection_id: session.telegram_bot_connection_id,
      telegram_bot_id: identity.id,
      bot_username: identity.username,
      display_name: displayName,
      token_encrypted: encryptedToken,
      token_last4: token.slice(-4),
      status: "configured",
      created_at: session.created_at,
      restored: true,
    },
  };
}

/** Persist grants using the same tenant-checked RPC used by the multibot screen. */
export async function saveTelegramBotBindings(
  admin: SupabaseClient,
  input: {
    organizationId: string;
    connectionId: string;
    actorUserId: string;
    bindings: TelegramBinding[];
  },
) {
  return admin.rpc("fn_telegram_bot_save_bindings", {
    p_organization_id: input.organizationId,
    p_connection_id: input.connectionId,
    p_bindings: input.bindings,
    p_actor_user_id: input.actorUserId,
  });
}
