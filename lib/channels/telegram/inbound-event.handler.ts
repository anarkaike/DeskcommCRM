/** Core `event_log` consumer for one durably accepted Telegram webhook. */
import type { EventHandler, EventRow } from "@/lib/event-log/dispatcher";
import { createAdminClient } from "@/lib/supabase/admin";

import { fecharArquivoDoWebhook } from "../arquivo-de-webhook";
import { processarEntradaAceita } from "../entrada-aceita";

const EVENT_TYPE = "channel.update_received";
const CONSUMER_KEY = "channel-inbound.v1";

/**
 * Build the core event handler. The client factory seam lets process-level
 * invariants use the real consumer with an isolated PostgreSQL adapter.
 */
export function createTelegramInboundEventHandler(
  getAdmin: typeof createAdminClient = createAdminClient,
): EventHandler {
  async function handle(row: EventRow) {
    const admin = getAdmin();
    const archiveId = row.payload.webhook_event_id;
    if (typeof archiveId !== "string" || row.entity_id !== archiveId) {
      throw new Error("telegram_ingress_event_invalid_archive_reference");
    }

    const { data: archive, error: archiveError } = await admin
      .from("webhook_events_log")
      .select("id, organization_id, channel_session_id, raw_body, status, valid_signature")
      .eq("id", archiveId)
      .eq("organization_id", row.organization_id)
      .eq("provider", "telegram")
      .maybeSingle();
    if (archiveError)
      throw new Error(`telegram_ingress_archive_read_failed: ${archiveError.message}`);
    if (!archive) throw new Error("telegram_ingress_archive_missing");

    // If the archive is already terminal, this event was replayed after a partial
    // failure. Treat it as handled; the message idempotency key protects effects.
    if (archive.status !== "received") {
      return {
        consumer_key: CONSUMER_KEY,
        status: "skipped" as const,
        detail: `archive_${archive.status}`,
      };
    }
    if (archive.valid_signature !== true)
      throw new Error("telegram_ingress_archive_not_signature_accepted");
    if (!archive.raw_body) throw new Error("telegram_ingress_archive_body_missing");
    if (!archive.channel_session_id) throw new Error("telegram_ingress_session_reference_missing");

    const { data: session, error: sessionError } = await admin
      .from("channel_sessions")
      .select("id, organization_id, provider, display_name, phone_number, status, status_reason")
      .eq("id", archive.channel_session_id)
      .eq("organization_id", row.organization_id)
      .eq("provider", "telegram")
      .is("archived_at", null)
      .maybeSingle();
    if (sessionError)
      throw new Error(`telegram_ingress_session_read_failed: ${sessionError.message}`);
    if (!session) {
      const closed = await fecharArquivoDoWebhook(admin, archive.id, {
        status: "error",
        validSignature: true,
        erro: "telegram_session_unavailable_at_processing_time",
      });
      if (!closed) throw new Error("telegram_ingress_archive_close_failed_for_missing_session");
      return {
        consumer_key: CONSUMER_KEY,
        status: "skipped" as const,
        detail: "session_missing_or_archived",
      };
    }

    const lifecycle = session as { status?: string | null; status_reason?: string | null };
    if (lifecycle.status !== "WORKING") {
      if (lifecycle.status === "STOPPED" && lifecycle.status_reason === "telegram_paused") {
        // Keep this core event pending without attempts; reactivation advances its retry time.
        return {
          consumer_key: CONSUMER_KEY,
          status: "retry" as const,
          retry_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          safe_diagnostic: "telegram_bot_paused_waiting_for_reactivation",
        };
      }
      const closed = await fecharArquivoDoWebhook(admin, archive.id, {
        status: "error",
        validSignature: true,
        erro: "telegram_session_inactive_at_processing_time",
      });
      if (!closed) throw new Error("telegram_ingress_archive_close_failed_for_inactive_session");
      return {
        consumer_key: CONSUMER_KEY,
        status: "skipped" as const,
        detail: "telegram_session_inactive_at_processing_time",
      };
    }

    const outcome = await processarEntradaAceita(
      admin,
      {
        sessao: session,
        rawBody: archive.raw_body,
        arquivoId: archive.id,
      },
      { retomada: row.attempts > 0 },
    );
    if (outcome.tipo === "falhou") {
      throw new Error(`telegram_ingress_processing_failed: ${outcome.detalhe.slice(0, 300)}`);
    }

    // A permanent contract rejection is terminal and already recorded in the
    // archive; retrying the same signed payload cannot make it valid.
    return {
      consumer_key: CONSUMER_KEY,
      status:
        outcome.tipo === "recusada" || outcome.tipo === "ignorada"
          ? ("skipped" as const)
          : ("ok" as const),
      ...(outcome.tipo === "recusada"
        ? { detail: `telegram_payload_rejected: ${outcome.motivo.slice(0, 240)}` }
        : outcome.tipo === "ignorada"
          ? { detail: "telegram_update_ignored_by_inbound_driver" }
          : {}),
    };
  }

  return {
    key: CONSUMER_KEY,
    events: [EVENT_TYPE],
    naOrgParada: "roda",
    // Recuperação no worker conserva o limite operacional legado sem alterar
    // o tamanho global dos lotes de outros consumers do event_log.
    batchLimit: 25,
    handle,
  };
}

export const telegramInboundEventHandler = createTelegramInboundEventHandler();

/** Keep the event contract explicit for focused tests and event producers. */
export const TELEGRAM_INBOUND_EVENT = EVENT_TYPE;
export const TELEGRAM_INBOUND_CONSUMER = CONSUMER_KEY;
