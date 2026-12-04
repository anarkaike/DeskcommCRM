import type { SupabaseClient } from "@supabase/supabase-js";

import type { Actor, HandlerCtx } from "@/lib/api/handlers/types";
import {
  encerraDemandaTelegramClaimed,
  type TelegramLeadClosureClaim,
} from "@/lib/leads/encerramento";
import { motivoDePerdaSemInteresse } from "@/lib/lgpd/sem-interesse";

export interface PedidoDeRecusaTelegramClaimed extends TelegramLeadClosureClaim {
  organizationId: string;
  contactId: string;
}

export type ResultadoDaRecusaTelegram = "aplicada" | "fora_do_escopo";

interface RpcData {
  status?: unknown;
  campaign_id?: unknown;
}

function asRecord(value: unknown): RpcData | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RpcData) : null;
}

function asRows(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) {
    return value.filter(
      (row): row is Record<string, unknown> =>
        !!row && typeof row === "object" && !Array.isArray(row),
    );
  }
  const parsed = asRecord(value);
  return parsed ? [parsed as Record<string, unknown>] : [];
}

const ATOR_DA_MENSAGEM: Actor = { type: "webhook_source", id: "canal-inbound" };

/**
 * Persiste a recusa de marketing somente na conversa Telegram de prospecção e
 * dentro da janela canônica. Cada escrita usa a claim na própria RPC; os recibos
 * permitem que outra claim retome os efeitos após uma falha parcial.
 */
export async function registrarSemInteresseTelegramClaimed(
  admin: SupabaseClient,
  pedido: PedidoDeRecusaTelegramClaimed,
): Promise<ResultadoDaRecusaTelegram> {
  const escopo = {
    p_event_id: pedido.eventId,
    p_claim_token: pedido.claimToken,
    p_organization_id: pedido.organizationId,
  };
  const { data: receiptRaw, error: receiptError } = await admin.rpc(
    "fn_telegram_prospecting_refusal_claimed" as never,
    {
      ...escopo,
      p_archive_id: pedido.archiveId,
      p_channel_session_id: pedido.channelSessionId,
      p_message_id: pedido.messageId,
      p_contact_id: pedido.contactId,
      p_conversation_id: pedido.conversationId,
    } as never,
  );
  if (receiptError) throw new Error("telegram_prospecting_refusal_rpc_failed");
  const receipt = asRecord(receiptRaw);
  if (!receipt || typeof receipt.status !== "string") {
    throw new Error("telegram_prospecting_refusal_result_invalid");
  }
  if (receipt.status === "not_applicable") return "fora_do_escopo";
  if (receipt.status !== "applied" || typeof receipt.campaign_id !== "string") {
    throw new Error("telegram_prospecting_refusal_result_invalid");
  }

  const claim: TelegramLeadClosureClaim = {
    eventId: pedido.eventId,
    claimToken: pedido.claimToken,
    archiveId: pedido.archiveId,
    channelSessionId: pedido.channelSessionId,
    messageId: pedido.messageId,
    conversationId: pedido.conversationId,
  };
  const ctx: HandlerCtx = {
    organization_id: pedido.organizationId,
    actor: ATOR_DA_MENSAGEM,
    requestId: `telegram:${pedido.eventId}`,
  };

  // Se a claim anterior atualizou o lead e perdeu o lease antes de finalizar a
  // timeline/auditoria, resolva os recibos antes de listar apenas leads abertos.
  const { data: pendingRaw, error: pendingError } = await admin.rpc(
    "fn_telegram_prospecting_refusal_lead_closures_claimed" as never,
    { ...escopo, p_lead_id: null } as never,
  );
  if (pendingError) throw new Error("telegram_prospecting_refusal_pending_lookup_failed");
  for (const pending of asRows(pendingRaw)) {
    if (typeof pending.lead_id !== "string" || typeof pending.lost_reason !== "string") {
      throw new Error("telegram_prospecting_refusal_pending_result_invalid");
    }
    await encerraDemandaTelegramClaimed(
      admin,
      ctx,
      {
        leadId: pending.lead_id,
        desfecho: "lost",
        motivo: pending.lost_reason,
        razaoNaTimeline: "O cliente disse que não tem interesse",
        travaOtimista: true,
      },
      claim,
      "prospecting_refusal",
    );
  }

  const { data: leadsRaw, error: leadsError } = await admin
    .from("crm_leads")
    .select("id, pipeline_id")
    .eq("organization_id", pedido.organizationId)
    .eq("contact_id", pedido.contactId)
    .eq("source", "prospecting")
    .eq("status", "open");
  if (leadsError) throw new Error("telegram_prospecting_refusal_leads_lookup_failed");
  const leads = (leadsRaw ?? []) as Array<{ id: string; pipeline_id: string }>;
  const pipelineIds = [...new Set(leads.map((lead) => lead.pipeline_id))];
  const settingsByPipeline = new Map<string, unknown>();
  if (pipelineIds.length > 0) {
    const { data: pipelinesRaw, error: pipelinesError } = await admin
      .from("crm_pipelines")
      .select("id, settings")
      .eq("organization_id", pedido.organizationId)
      .in("id", pipelineIds);
    if (pipelinesError) throw new Error("telegram_prospecting_refusal_pipeline_lookup_failed");
    for (const pipeline of (pipelinesRaw ?? []) as Array<{ id: string; settings: unknown }>) {
      settingsByPipeline.set(pipeline.id, pipeline.settings);
    }
  }

  for (const lead of leads) {
    await encerraDemandaTelegramClaimed(
      admin,
      ctx,
      {
        leadId: lead.id,
        desfecho: "lost",
        motivo: motivoDePerdaSemInteresse(settingsByPipeline.get(lead.pipeline_id)),
        razaoNaTimeline: "O cliente disse que não tem interesse",
        payloadNaTimeline: {
          motivo: "sem_interesse",
          origem: "conversa_de_prospeccao",
          conversation_id: pedido.conversationId,
          prospecting_campaign_id: receipt.campaign_id,
        },
        travaOtimista: true,
      },
      claim,
      "prospecting_refusal",
    );
  }

  const { data: followupsRaw, error: followupsError } = await admin.rpc(
    "fn_telegram_prospecting_refusal_followups_claimed" as never,
    {
      ...escopo,
      p_archive_id: pedido.archiveId,
      p_channel_session_id: pedido.channelSessionId,
      p_message_id: pedido.messageId,
      p_contact_id: pedido.contactId,
      p_conversation_id: pedido.conversationId,
    } as never,
  );
  if (followupsError || asRecord(followupsRaw)?.status !== "cancelled") {
    throw new Error("telegram_prospecting_refusal_followups_failed");
  }

  return "aplicada";
}
