/**
 * Adaptador claim-aware entre `channel.update_received` e os efeitos Telegram fenced.
 *
 * Este factory permanece deliberadamente fora de `consumidores.ts`: a ingestão
 * core não cerca ainda o fechamento canônico dos negócios nem os demais efeitos
 * de `aplicarEfeitosPosEntrada`, então ativá-lo
 * consumiria o evento antes de a reconciliação estar completa.
 */
import type { EventHandler, EventRow, HandlerResult } from "@/lib/event-log/dispatcher";
import { ehPedidoDeOptOut } from "@/lib/opt-out/deteccao";
import { lerNotaDaResposta } from "@/lib/atendimento/satisfacao";
import { lerPessoalDoContato } from "@/lib/contacts/contato-pessoal";
import type { NascimentoDoLead } from "@/lib/leads/nascimento-do-lead";
import type { SupabaseClient } from "@supabase/supabase-js";

import { classificarSemInteresse } from "@/lib/opt-out/sem-interesse";
import type { TelegramClaimedFollowupInput } from "@/lib/followup/reactivity";
import { readTelegramMessage } from "./webhook";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface TelegramArchive {
  archiveId: string;
  organizationId: string;
  channelSessionId: string;
  provider: "telegram";
  status: "received" | "processed" | "ignored";
  validSignature: true;
  rawBody: string;
}

interface RpcReply {
  data: unknown;
  error: unknown | null;
}

export interface TelegramClaimHandlerDependencies {
  /** Retorna somente arquivo aceito, ainda recebido e no escopo do evento. */
  loadAcceptedArchive(input: {
    organizationId: string;
    archiveId: string;
    channelSessionId: string;
  }): Promise<TelegramArchive | null>;
  /** Leitura tenant-scoped da marca que faz a mensagem encerrar no early-exit pessoal. */
  isPersonalContact(input: { organizationId: string; contactId: string }): Promise<boolean>;
  /** Reage ao inbound pela lógica compartilhada, preservando a claim Telegram. */
  applyFollowupClaimed(input: TelegramClaimedFollowupInput): Promise<void>;
  /** Registra a atribuição de campanha sob a mesma claim, sem chamar o consumer genérico. */
  applyCampaignReplyClaimed(input: TelegramCampaignReplyClaim): Promise<void>;
  /** Planeja pelo fluxo canônico e grava o lead pela RPC Telegram cercada. */
  ensureLeadClaimed(input: {
    organizationId: string;
    contactId: string;
    conversationId: string;
    messageId: string;
    displayName: string | null;
    eventId: string;
    claimToken: string;
    archiveId: string;
    channelSessionId: string;
  }): Promise<NascimentoDoLead>;
  rpc(
    name: "fn_telegram_ingest_claimed",
    args: {
      p_event_id: string;
      p_claim_token: string;
      p_organization_id: string;
      p_archive_id: string;
      p_channel_session_id: string;
      p_user_id: string;
      p_chat_id: string;
      p_message_id: string;
      p_text: string;
      p_sent_at: string;
      p_display_name: string | null;
    },
  ): Promise<RpcReply>;
  closeOptOutLeads(input: {
    organizationId: string;
    eventId: string;
    claimToken: string;
    archiveId: string;
    channelSessionId: string;
    messageId: string;
    contactId: string;
    conversationId: string;
  }): Promise<void>;
  deferProspecting(input: {
    organizationId: string;
    eventId: string;
    claimToken: string;
    archiveId: string;
    channelSessionId: string;
    messageId: string;
    contactId: string;
    conversationId: string;
    text: string;
  }): Promise<void>;
  refuseProspecting(input: {
    organizationId: string;
    eventId: string;
    claimToken: string;
    archiveId: string;
    channelSessionId: string;
    messageId: string;
    contactId: string;
    conversationId: string;
  }): Promise<"aplicada" | "fora_do_escopo">;
  rpc(
    name: "fn_telegram_ignore_claimed",
    args: {
      p_event_id: string;
      p_claim_token: string;
      p_organization_id: string;
      p_archive_id: string;
      p_channel_session_id: string;
    },
  ): Promise<RpcReply>;
  rpc(
    name: "fn_telegram_opt_out_claimed",
    args: {
      p_event_id: string;
      p_claim_token: string;
      p_organization_id: string;
      p_archive_id: string;
      p_channel_session_id: string;
      p_message_id: string;
      p_contact_id: string;
    },
  ): Promise<RpcReply>;
  rpc(
    name: "fn_telegram_opt_out_demands_claimed",
    args: {
      p_event_id: string;
      p_claim_token: string;
      p_organization_id: string;
      p_archive_id: string;
      p_channel_session_id: string;
      p_message_id: string;
      p_contact_id: string;
    },
  ): Promise<RpcReply>;
  rpc(
    name: "fn_telegram_satisfaction_claimed",
    args: {
      p_event_id: string;
      p_claim_token: string;
      p_organization_id: string;
      p_archive_id: string;
      p_channel_session_id: string;
      p_message_id: string;
      p_contact_id: string;
      p_conversation_id: string;
      p_note: number;
    },
  ): Promise<RpcReply>;
  rpc(
    name: "fn_telegram_origin_claimed",
    args: {
      p_event_id: string;
      p_claim_token: string;
      p_organization_id: string;
      p_archive_id: string;
      p_channel_session_id: string;
      p_contact_id: string;
      p_conversation_id: string;
      p_message_id: string;
    },
  ): Promise<RpcReply>;
  rpc(
    name: "fn_telegram_entry_campaign_claimed",
    args: {
      p_event_id: string;
      p_claim_token: string;
      p_organization_id: string;
      p_archive_id: string;
      p_channel_session_id: string;
      p_message_id: string;
      p_contact_id: string;
      p_conversation_id: string;
    },
  ): Promise<RpcReply>;
}

export interface TelegramCampaignReplyClaim {
  event_id: string;
  claim_token: string;
  organization_id: string;
  archive_id: string;
  channel_session_id: string;
  message_id: string;
  contact_id: string;
  conversation_id: string;
}

/** Lê o arquivo durável pelo tenant, sessão, provider e estado de aceite. */
export async function loadAcceptedTelegramArchive(
  admin: SupabaseClient,
  input: { organizationId: string; archiveId: string; channelSessionId: string },
): Promise<TelegramArchive | null> {
  const { data, error } = await admin
    .from("webhook_events_log")
    .select("id, organization_id, channel_session_id, provider, status, valid_signature, raw_body")
    .eq("id", input.archiveId)
    .eq("organization_id", input.organizationId)
    .eq("channel_session_id", input.channelSessionId)
    .eq("provider", "telegram")
    .in("status", ["received", "processed", "ignored"])
    .eq("valid_signature", true)
    .maybeSingle();

  if (error) throw new Error("telegram_archive_lookup_failed");
  if (
    !data ||
    data.id !== input.archiveId ||
    data.organization_id !== input.organizationId ||
    data.channel_session_id !== input.channelSessionId ||
    data.provider !== "telegram" ||
    !["received", "processed", "ignored"].includes(data.status) ||
    data.valid_signature !== true ||
    typeof data.raw_body !== "string"
  ) {
    return null;
  }

  return {
    archiveId: data.id,
    organizationId: data.organization_id,
    channelSessionId: data.channel_session_id,
    provider: "telegram",
    status: data.status,
    validSignature: true,
    rawBody: data.raw_body,
  };
}

/** Leitura estrita: falha não pode transformar contato pessoal em lead comercial. */
export async function isTelegramContactPersonal(
  admin: SupabaseClient,
  input: { organizationId: string; contactId: string },
): Promise<boolean> {
  const leitura = await lerPessoalDoContato(admin, input);
  if (leitura.erro) throw new Error("telegram_personal_contact_lookup_failed");
  return leitura.pessoal;
}

function erro(detail: string): HandlerResult {
  return { consumer_key: "telegram-claimed-ingest", status: "error", detail };
}

function rpcOk(reply: RpcReply, statuses: readonly string[]): boolean {
  if (
    reply.error !== null ||
    !reply.data ||
    typeof reply.data !== "object" ||
    Array.isArray(reply.data)
  ) {
    return false;
  }
  const status = (reply.data as Record<string, unknown>).status;
  return typeof status === "string" && statuses.includes(status);
}

/** Adapter RPC para o owner compor sem abrir uma segunda claim/consumer. */
export function createTelegramCampaignReplyClaimedAdapter(admin: SupabaseClient) {
  return async (input: TelegramCampaignReplyClaim): Promise<void> => {
    const { data, error } = await admin.rpc(
      "fn_telegram_campaign_reply_claimed" as never,
      {
        p_event_id: input.event_id,
        p_claim_token: input.claim_token,
        p_organization_id: input.organization_id,
        p_archive_id: input.archive_id,
        p_channel_session_id: input.channel_session_id,
        p_message_id: input.message_id,
        p_contact_id: input.contact_id,
        p_conversation_id: input.conversation_id,
      } as never,
    );
    if (error || !rpcOk({ data, error }, ["applied", "replayed"])) {
      throw new Error("telegram_campaign_reply_rpc_failed");
    }
  };
}

/** Cria o handler sem registrá-lo; a ativação depende de P05.1 completo. */
export function createTelegramClaimHandler(deps: TelegramClaimHandlerDependencies): EventHandler {
  return {
    key: "telegram-claimed-ingest",
    events: ["channel.update_received"],
    naOrgParada: "roda",
    handle: async (event: EventRow): Promise<HandlerResult> => {
      const claimToken = event.claim_token;
      const archiveId = event.entity_id;
      const sessionId = event.payload.channel_session_id;

      if (
        event.event_type !== "channel.update_received" ||
        event.entity_kind !== "webhook_event" ||
        !claimToken ||
        !UUID.test(event.id) ||
        !UUID.test(claimToken) ||
        !UUID.test(event.organization_id) ||
        !archiveId ||
        !UUID.test(archiveId) ||
        typeof sessionId !== "string" ||
        !UUID.test(sessionId) ||
        event.payload.provider !== "telegram" ||
        event.payload.webhook_event_id !== archiveId
      ) {
        return erro("telegram_event_scope_or_claim_invalid");
      }

      let archive: TelegramArchive | null;
      try {
        archive = await deps.loadAcceptedArchive({
          organizationId: event.organization_id,
          archiveId,
          channelSessionId: sessionId,
        });
      } catch {
        return erro("telegram_archive_lookup_failed");
      }
      if (
        !archive ||
        archive.archiveId !== archiveId ||
        archive.organizationId !== event.organization_id ||
        archive.channelSessionId !== sessionId ||
        archive.provider !== "telegram" ||
        !["received", "processed", "ignored"].includes(archive.status) ||
        archive.validSignature !== true
      ) {
        return erro("telegram_accepted_archive_not_found");
      }

      let payload: unknown;
      try {
        payload = JSON.parse(archive.rawBody);
      } catch {
        // A conversão para jsonb no SQL também não aceita corpo inválido.
        // Deixar o evento falhar visivelmente até existir RPC de fechamento fenced.
        return erro("telegram_archive_invalid_json");
      }

      const parsed = readTelegramMessage(payload);
      if (archive.status === "ignored" && parsed.ok) {
        // Um arquivo marcado ignored só pode ser retomado pela RPC de ignore
        // quando o parser confirma o mesmo motivo terminal. Não o reenviar ao
        // ingest, que aceita apenas received/processed.
        return erro("telegram_ignored_archive_update_mismatch");
      }
      try {
        if (!parsed.ok) {
          if (parsed.motivo === "json_invalido") return erro("telegram_update_invalid");
          const reply = await deps.rpc("fn_telegram_ignore_claimed", {
            p_event_id: event.id,
            p_claim_token: claimToken,
            p_organization_id: event.organization_id,
            p_archive_id: archiveId,
            p_channel_session_id: sessionId,
          });
          return rpcOk(reply, ["ignored"])
            ? { consumer_key: "telegram-claimed-ingest", status: "ok" }
            : erro("telegram_ignore_rpc_failed");
        }

        const message = parsed.update;
        const reply = await deps.rpc("fn_telegram_ingest_claimed", {
          p_event_id: event.id,
          p_claim_token: claimToken,
          p_organization_id: event.organization_id,
          p_archive_id: archiveId,
          p_channel_session_id: sessionId,
          p_user_id: message.userId,
          p_chat_id: message.chatId,
          p_message_id: message.messageId,
          p_text: message.text,
          p_sent_at: message.sentAt,
          p_display_name: message.displayName,
        });
        if (!rpcOk(reply, ["ingested", "duplicate"])) return erro("telegram_ingest_rpc_failed");

        const campanhaRespostaClaimed = async (
          messageId: string,
          contactId: string,
          conversationId: string,
        ): Promise<boolean> => {
          try {
            await deps.applyCampaignReplyClaimed({
              event_id: event.id,
              claim_token: claimToken,
              organization_id: event.organization_id,
              archive_id: archiveId,
              channel_session_id: sessionId,
              message_id: messageId,
              contact_id: contactId,
              conversation_id: conversationId,
            });
            return true;
          } catch {
            return false;
          }
        };

        if (ehPedidoDeOptOut(message.text)) {
          const result = reply.data as Record<string, unknown>;
          const messageId = result.message_id;
          const contactId = result.contact_id;
          const conversationId = result.conversation_id;
          if (
            typeof messageId !== "string" ||
            !UUID.test(messageId) ||
            typeof contactId !== "string" ||
            !UUID.test(contactId) ||
            typeof conversationId !== "string" ||
            !UUID.test(conversationId)
          ) {
            return erro("telegram_opt_out_ingest_result_invalid");
          }

          const optOutReply = await deps.rpc("fn_telegram_opt_out_claimed", {
            p_event_id: event.id,
            p_claim_token: claimToken,
            p_organization_id: event.organization_id,
            p_archive_id: archiveId,
            p_channel_session_id: sessionId,
            p_message_id: messageId,
            p_contact_id: contactId,
          });
          if (!rpcOk(optOutReply, ["blocked", "already_applied"])) {
            return erro("telegram_opt_out_rpc_failed");
          }

          const demandReply = await deps.rpc("fn_telegram_opt_out_demands_claimed", {
            p_event_id: event.id,
            p_claim_token: claimToken,
            p_organization_id: event.organization_id,
            p_archive_id: archiveId,
            p_channel_session_id: sessionId,
            p_message_id: messageId,
            p_contact_id: contactId,
          });
          if (!rpcOk(demandReply, ["closed", "already_applied"])) {
            return erro("telegram_opt_out_demands_rpc_failed");
          }

          await deps.closeOptOutLeads({
            organizationId: event.organization_id,
            eventId: event.id,
            claimToken,
            archiveId,
            channelSessionId: sessionId,
            messageId,
            contactId,
            conversationId,
          });
          if (!(await campanhaRespostaClaimed(messageId, contactId, conversationId))) {
            return erro("telegram_campaign_reply_rpc_failed");
          }
          return { consumer_key: "telegram-claimed-ingest", status: "ok" };
        } else if (classificarSemInteresse(message.text) === "adiamento") {
          const result = reply.data as Record<string, unknown>;
          const messageId = result.message_id;
          const contactId = result.contact_id;
          const conversationId = result.conversation_id;
          if (
            typeof messageId !== "string" ||
            !UUID.test(messageId) ||
            typeof contactId !== "string" ||
            !UUID.test(contactId) ||
            typeof conversationId !== "string" ||
            !UUID.test(conversationId)
          ) {
            return erro("telegram_defer_ingest_result_invalid");
          }
          await deps.deferProspecting({
            organizationId: event.organization_id,
            eventId: event.id,
            claimToken,
            archiveId,
            channelSessionId: sessionId,
            messageId,
            contactId,
            conversationId,
            text: message.text,
          });
          if (!(await campanhaRespostaClaimed(messageId, contactId, conversationId))) {
            return erro("telegram_campaign_reply_rpc_failed");
          }
          return { consumer_key: "telegram-claimed-ingest", status: "ok" };
        } else {
          if (classificarSemInteresse(message.text) === "recusa") {
            const result = reply.data as Record<string, unknown>;
            const messageId = result.message_id;
            const contactId = result.contact_id;
            const conversationId = result.conversation_id;
            if (
              typeof messageId !== "string" ||
              !UUID.test(messageId) ||
              typeof contactId !== "string" ||
              !UUID.test(contactId) ||
              typeof conversationId !== "string" ||
              !UUID.test(conversationId)
            ) {
              return erro("telegram_prospecting_refusal_ingest_result_invalid");
            }
            let refusal: "aplicada" | "fora_do_escopo";
            try {
              refusal = await deps.refuseProspecting({
                organizationId: event.organization_id,
                eventId: event.id,
                claimToken,
                archiveId,
                channelSessionId: sessionId,
                messageId,
                contactId,
                conversationId,
              });
            } catch {
              return erro("telegram_prospecting_refusal_rpc_failed");
            }
            if (refusal === "aplicada") {
              if (!(await campanhaRespostaClaimed(messageId, contactId, conversationId))) {
                return erro("telegram_campaign_reply_rpc_failed");
              }
              return { consumer_key: "telegram-claimed-ingest", status: "ok" };
            }
            if (refusal !== "fora_do_escopo") {
              return erro("telegram_prospecting_refusal_result_invalid");
            }
          }

          const note = lerNotaDaResposta(message.text);
          if (note !== null) {
            const result = reply.data as Record<string, unknown>;
            const messageId = result.message_id;
            const contactId = result.contact_id;
            const conversationId = result.conversation_id;
            if (
              typeof messageId !== "string" ||
              !UUID.test(messageId) ||
              typeof contactId !== "string" ||
              !UUID.test(contactId) ||
              typeof conversationId !== "string" ||
              !UUID.test(conversationId)
            ) {
              return erro("telegram_satisfaction_ingest_result_invalid");
            }
            const satisfactionReply = await deps.rpc("fn_telegram_satisfaction_claimed", {
              p_event_id: event.id,
              p_claim_token: claimToken,
              p_organization_id: event.organization_id,
              p_archive_id: archiveId,
              p_channel_session_id: sessionId,
              p_message_id: messageId,
              p_contact_id: contactId,
              p_conversation_id: conversationId,
              p_note: note,
            });
            if (!rpcOk(satisfactionReply, ["captured", "already_captured", "not_captured"])) {
              return erro("telegram_satisfaction_rpc_failed");
            }
            if (
              ["captured", "already_captured"].includes(
                (satisfactionReply.data as Record<string, unknown>).status as string,
              )
            ) {
              if (!(await campanhaRespostaClaimed(messageId, contactId, conversationId))) {
                return erro("telegram_campaign_reply_rpc_failed");
              }
              return { consumer_key: "telegram-claimed-ingest", status: "ok" };
            }
          }

          const result = reply.data as Record<string, unknown>;
          const messageId = result.message_id;
          const contactId = result.contact_id;
          const conversationId = result.conversation_id;
          if (
            typeof messageId !== "string" ||
            !UUID.test(messageId) ||
            typeof contactId !== "string" ||
            !UUID.test(contactId) ||
            typeof conversationId !== "string" ||
            !UUID.test(conversationId)
          ) {
            return erro("telegram_post_entry_ingest_result_invalid");
          }
          let isPersonal: boolean;
          try {
            isPersonal = await deps.isPersonalContact({
              organizationId: event.organization_id,
              contactId,
            });
          } catch {
            return erro("telegram_personal_contact_lookup_failed");
          }
          if (isPersonal) {
            if (!(await campanhaRespostaClaimed(messageId, contactId, conversationId))) {
              return erro("telegram_campaign_reply_rpc_failed");
            }
            return { consumer_key: "telegram-claimed-ingest", status: "ok" };
          }

          const originReply = await deps.rpc("fn_telegram_origin_claimed", {
            p_event_id: event.id,
            p_claim_token: claimToken,
            p_organization_id: event.organization_id,
            p_archive_id: archiveId,
            p_channel_session_id: sessionId,
            p_contact_id: contactId,
            p_conversation_id: conversationId,
            p_message_id: messageId,
          });
          if (
            !rpcOk(originReply, [
              "applied",
              "not_applicable",
              "already_attributed",
              "not_first_inbound",
              "ref_unmatched",
              "personal_contact",
            ])
          ) {
            return erro("telegram_origin_claimed_rpc_failed");
          }
          if ((originReply.data as Record<string, unknown>).status === "personal_contact") {
            if (!(await campanhaRespostaClaimed(messageId, contactId, conversationId))) {
              return erro("telegram_campaign_reply_rpc_failed");
            }
            return { consumer_key: "telegram-claimed-ingest", status: "ok" };
          }

          let lead: NascimentoDoLead;
          try {
            lead = await deps.ensureLeadClaimed({
              organizationId: event.organization_id,
              contactId,
              conversationId,
              messageId,
              displayName: message.displayName,
              eventId: event.id,
              claimToken,
              archiveId,
              channelSessionId: sessionId,
            });
          } catch {
            return erro("telegram_lead_entry_claimed_failed");
          }
          if (!lead.criado && lead.motivo === "erro")
            return erro("telegram_lead_entry_claimed_failed");
          if (!lead.criado && lead.motivo === "contato_pessoal") {
            if (!(await campanhaRespostaClaimed(messageId, contactId, conversationId))) {
              return erro("telegram_campaign_reply_rpc_failed");
            }
            return { consumer_key: "telegram-claimed-ingest", status: "ok" };
          }

          const campaignReply = await deps.rpc("fn_telegram_entry_campaign_claimed", {
            p_event_id: event.id,
            p_claim_token: claimToken,
            p_organization_id: event.organization_id,
            p_archive_id: archiveId,
            p_channel_session_id: sessionId,
            p_message_id: messageId,
            p_contact_id: contactId,
            p_conversation_id: conversationId,
          });
          if (
            !rpcOk(campaignReply, [
              "empty_text",
              "gate_open",
              "already_authorized",
              "no_match",
              "matched",
              "personal_contact",
            ])
          ) {
            return erro("telegram_entry_campaign_rpc_failed");
          }
          if ((campaignReply.data as Record<string, unknown>).status === "personal_contact") {
            if (!(await campanhaRespostaClaimed(messageId, contactId, conversationId))) {
              return erro("telegram_campaign_reply_rpc_failed");
            }
            return { consumer_key: "telegram-claimed-ingest", status: "ok" };
          }

          try {
            await deps.applyFollowupClaimed({
              event_id: event.id,
              claim_token: claimToken,
              organization_id: event.organization_id,
              archive_id: archiveId,
              channel_session_id: sessionId,
              message_id: messageId,
              contact_id: contactId,
              conversation_id: conversationId,
              text: message.text,
              sent_at: message.sentAt,
            });
          } catch {
            return erro("telegram_followup_reactivity_claimed_failed");
          }

          if (!(await campanhaRespostaClaimed(messageId, contactId, conversationId))) {
            return erro("telegram_campaign_reply_rpc_failed");
          }
        }

        // A mensagem já pode ter sido persistida pela RPC, mas os efeitos
        // posteriores continuam incompletos: aplicação de texto, movimento de
        // card, menu, geração/resposta da IA, fila de despacho e drenagem. Não
        // confirmar a mensagem comum até todos terem fronteiras claim-aware;
        // o replay retomará pelos recibos idempotentes.
        return erro("telegram_post_entry_pipeline_incomplete");
      } catch {
        return erro("telegram_claimed_rpc_unavailable");
      }
    },
  };
}
