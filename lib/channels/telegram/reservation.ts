import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

export class TelegramConnectionReservationError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
  ) {
    super(code);
    this.name = "TelegramConnectionReservationError";
  }
}

type Reservation = { receipt_id?: string; lease_token?: string; replay?: boolean };

/**
 * Claim the canonical bot identity before changing Telegram's single webhook URL.
 * The authenticated client enforces tenant/admin/MFA policy in the core RPC;
 * service role is used only to finish the private receipt after transport work.
 */
export async function reserveTelegramConnection(
  authDb: SupabaseClient,
  serviceDb: SupabaseClient,
  input: {
    organizationId: string;
    channelSessionId: string;
    botId: string;
    requestId: string;
    action: "activate" | "reactivate" | "legacy_reconnect" | "webhook_reconcile" | "deactivate";
    allowArchived?: boolean;
  },
) {
  const requestHash = createHash("sha256")
    .update(
      JSON.stringify({
        organizationId: input.organizationId,
        channelSessionId: input.channelSessionId,
        botId: input.botId,
        action: input.action,
      }),
    )
    .digest("hex");
  const { data, error } = await authDb.rpc("fn_reserve_telegram_channel_connection", {
    p_org: input.organizationId,
    p_key: input.requestId,
    p_hash: requestHash,
    p_session: input.channelSessionId,
    p_bot_id: input.botId,
    p_allow_archived: input.allowArchived ?? false,
  });
  if (error) {
    const code = [
      "connection_forbidden",
      "connection_mfa_required",
      "idempotency_conflict",
      "telegram_bot_already_registered",
      "telegram_connection_in_progress",
      "telegram_connection_not_found",
      "telegram_connection_invalid_request",
    ].find((candidate) => error.message.includes(candidate));
    throw new TelegramConnectionReservationError(
      code ?? "telegram_connection_reservation_failed",
      error.code === "42501" ? 403 : code ? 409 : 503,
    );
  }
  const reservation = data as Reservation | null;
  if (reservation?.replay) {
    throw new TelegramConnectionReservationError("telegram_connection_already_completed", 409);
  }
  if (!reservation?.receipt_id || !reservation.lease_token) {
    throw new TelegramConnectionReservationError("telegram_connection_reservation_invalid", 503);
  }

  let finished = false;
  return {
    async finish(status: "succeeded" | "failed") {
      if (finished) return;
      const { error: finishError } = await serviceDb.rpc("fn_finish_telegram_channel_connection", {
        p_org: input.organizationId,
        p_receipt: reservation.receipt_id,
        p_lease: reservation.lease_token,
        p_status: status,
      });
      if (finishError) {
        throw new TelegramConnectionReservationError(
          finishError.message.includes("connection_lease_lost")
            ? "telegram_connection_lease_lost"
            : "telegram_connection_checkpoint_failed",
          503,
        );
      }
      finished = true;
    },
  };
}
