import type { SupabaseClient } from "@supabase/supabase-js";
import { ARCHIVED_AT, queryTolerantToMissingArchived } from "@/lib/channels/archived";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TelegramSessionIdentity = {
  id: string;
  telegram_bot_connection_id: string | null;
  status?: string;
  webhook_path_token?: string | null;
  metadata?: unknown;
};

/** Read both canonical and legacy IDs during compatibility; all extension writes use session.id. */
export function telegramSessionReferenceKeys(session: {
  id: string;
  telegram_bot_connection_id?: string | null;
}): string[] {
  return [
    ...new Set(
      [session.id, session.telegram_bot_connection_id].filter((value): value is string =>
        Boolean(value),
      ),
    ),
  ];
}

/** The alias is a temporary fallback; the explicit mode survives alias retirement. */
export function isManagedTelegramSession(session: {
  telegram_bot_connection_id?: string | null;
  metadata?: unknown;
}): boolean {
  if (session.telegram_bot_connection_id) return true;
  if (!session.metadata || typeof session.metadata !== "object" || Array.isArray(session.metadata))
    return false;
  const telegram = (session.metadata as Record<string, unknown>).telegram;
  return Boolean(
    telegram &&
    typeof telegram === "object" &&
    !Array.isArray(telegram) &&
    (telegram as Record<string, unknown>).integration_mode === "managed",
  );
}

/**
 * Accepts the historical connection UUID at API boundaries, but returns the
 * core session ID for all internal references. The alias remains only to keep
 * old links/callers resolvable during the database cutover.
 */
export async function resolverSessaoTelegram(
  admin: SupabaseClient,
  input: { organizationId: string; referenceId: string; includeArchived?: boolean },
): Promise<{
  session: TelegramSessionIdentity | null;
  error: { code?: string | null; message?: string | null } | null;
  schemaOutdated: boolean;
}> {
  if (!UUID_RE.test(input.referenceId)) {
    return {
      session: null,
      error: {
        code: "invalid_telegram_session_reference",
        message: "Expected a UUID session or legacy alias.",
      },
      schemaOutdated: false,
    };
  }

  const query = () =>
    admin
      .from("channel_sessions")
      .select("id, telegram_bot_connection_id, status, webhook_path_token, metadata")
      .eq("organization_id", input.organizationId)
      .eq("provider", "telegram")
      .or(`id.eq.${input.referenceId},telegram_bot_connection_id.eq.${input.referenceId}`)
      // Two rows can match when one row's canonical ID equals another row's
      // legacy alias. Fetch at most two so that this is reported explicitly.
      .limit(2);
  const result = await queryTolerantToMissingArchived(
    () => (input.includeArchived ? query() : query().is(ARCHIVED_AT, null)),
    () => query(),
  );
  const matches = Array.isArray(result.data) ? result.data : [];
  const ambiguous = matches.length > 1;
  return {
    session:
      !result.error && !ambiguous
        ? ((matches[0] as TelegramSessionIdentity | undefined) ?? null)
        : null,
    error: ambiguous
      ? {
          code: "ambiguous_telegram_session_reference",
          message: "The UUID matches more than one Telegram session identity in this organization.",
        }
      : result.error,
    schemaOutdated: result.schemaOutdated,
  };
}

export async function prepararSessaoTelegram(
  admin: SupabaseClient,
  input: {
    organizationId: string;
    connectionId: string;
    botId: string;
    displayName: string;
    actorUserId: string;
    encryptedToken: string;
    webhookPathToken: string;
    encryptedSecret: string;
  },
): Promise<boolean> {
  const { session, error: lookupError } = await resolverSessaoTelegram(admin, {
    organizationId: input.organizationId,
    referenceId: input.connectionId,
  });
  if (lookupError) return false;
  if (session) {
    const { error } = await admin
      .from("channel_sessions")
      .update({
        telegram_bot_id: input.botId,
        telegram_token_encrypted: input.encryptedToken,
        webhook_path_token: input.webhookPathToken,
        status: "STOPPED",
        status_reason: "telegram_webhook_pending",
        webhook_secret_encrypted: input.encryptedSecret,
      })
      .eq("id", session.id)
      .eq("organization_id", input.organizationId);
    return !error;
  }
  const { error } = await admin.from("channel_sessions").insert({
    id: input.connectionId,
    organization_id: input.organizationId,
    // Provider identity stays on the canonical session for shared core IDs.
    telegram_bot_id: input.botId,
    telegram_token_encrypted: input.encryptedToken,
    webhook_path_token: input.webhookPathToken,
    provider: "telegram",
    waha_session_name: null,
    engine: null,
    phone_number: null,
    display_name: input.displayName,
    webhook_secret_encrypted: input.encryptedSecret,
    status: "STOPPED",
    status_reason: "telegram_webhook_pending",
    created_by: input.actorUserId,
  } as never);
  return !error;
}

export async function atualizarEstadoDaSessaoTelegram(
  admin: SupabaseClient,
  input: {
    organizationId: string;
    connectionId: string;
    status: "WORKING" | "STOPPED";
    reason: string | null;
    webhookPathToken?: string;
    encryptedSecret?: string;
  },
): Promise<boolean> {
  const updates = {
    status: input.status,
    status_reason: input.reason,
    ...(input.webhookPathToken !== undefined ? { webhook_path_token: input.webhookPathToken } : {}),
    ...(input.encryptedSecret !== undefined
      ? { webhook_secret_encrypted: input.encryptedSecret }
      : {}),
  };
  const { session, error: lookupError } = await resolverSessaoTelegram(admin, {
    organizationId: input.organizationId,
    referenceId: input.connectionId,
  });
  if (lookupError || !session) return false;

  const atualizar = () =>
    admin
      .from("channel_sessions")
      .update(updates)
      .eq("organization_id", input.organizationId)
      .eq("id", session.id);
  const { error } = await queryTolerantToMissingArchived(
    () => atualizar().is(ARCHIVED_AT, null),
    () => atualizar(),
  );
  return !error;
}
