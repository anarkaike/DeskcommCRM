/**
 * Adapter fino que pluga `applyReactivityEvent` (lib/followup/reactivity.ts)
 * no dispatcher genérico do event_log — mesmo padrão de
 * `workers/ai-response-worker.handler.ts` (handler key isolado do pipeline,
 * pra não puxar o registry pra dentro dos testes unit do pipeline puro).
 */
import type { EventHandler, HandlerResult } from "@/lib/event-log/dispatcher";
import { aplicarTextoNosFollowups, textoDoPayloadInbound } from "@/lib/followup/aplicar-inbound";
import { canalDoEventoDesativado } from "@/lib/channels/desativado";
import { applyReactivityEvent, createSupabaseReactivityClient } from "@/lib/followup/reactivity";
import { createAdminClient } from "@/lib/supabase/admin";

export const FOLLOWUP_REACTIVITY_HANDLER_KEY = "followup-reactivity.v1";
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const followupReactivityHandler: EventHandler = {
  key: FOLLOWUP_REACTIVITY_HANDLER_KEY,
  naOrgParada: "roda",
  events: ["message.received", "ai.handoff_triggered", "ai.handoff_resolved"],
  async handle(row): Promise<HandlerResult> {
    // Telegram messages accepted by the claim-aware ingress are tagged by the
    // database trigger in the same transaction as INSERT. Their follow-up
    // reaction must run through the Telegram event claim, never this generic
    // consumer. Older Telegram rows without this provenance and all other
    // channels keep the canonical shared path below.
    if (
      row.event_type === "message.received" &&
      typeof row.payload.telegram_claimed_ingress_event_id === "string" &&
      UUID.test(row.payload.telegram_claimed_ingress_event_id)
    ) {
      return {
        consumer_key: FOLLOWUP_REACTIVITY_HANDLER_KEY,
        status: "skipped",
        detail: "telegram_claimed_ingress_owns_followup",
      };
    }

    try {
      const admin = createAdminClient();
      // Canal DESATIVADO (#2329): o fluxo não anda com mensagem de um canal
      // que o operador desligou — a entrega foi gravada, mas ninguém está
      // atendendo por ali. Sem a guarda, o `message.received` de um canal
      // pausado avançava o nó e gravava texto no follow-up.
      if (await canalDoEventoDesativado(admin, row.organization_id, row.payload)) {
        return {
          consumer_key: FOLLOWUP_REACTIVITY_HANDLER_KEY,
          status: "skipped",
          detail: "canal_desativado",
        };
      }
      const db = createSupabaseReactivityClient(admin);
      const summary = await applyReactivityEvent(db, () => new Date(), row);
      if (row.event_type === "message.received") {
        const contactId = typeof row.payload.contact_id === "string" ? row.payload.contact_id : null;
        if (contactId) {
          await aplicarTextoNosFollowups(admin, {
            organizationId: row.organization_id,
            contactId,
            texto: textoDoPayloadInbound(row.payload) || null,
          });
        }
      }
      return {
        consumer_key: FOLLOWUP_REACTIVITY_HANDLER_KEY,
        status: summary.matched ? "ok" : "skipped",
        detail: `reacted=${summary.reacted}`,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { consumer_key: FOLLOWUP_REACTIVITY_HANDLER_KEY, status: "error", detail };
    }
  },
};
