import type { SupabaseClient } from "@supabase/supabase-js";

import { idsDoContatoEGemeos } from "@/lib/channels/contato-por-telefone";

import { createSupabaseAdminClient, type AdminClient } from "./engine";
import { idsDeEtapaCitados, funilUnicoDasEtapas } from "./etapas-citadas";
import type { FlowEdge, FlowGraph, FlowNode } from "./graph-schema";
import {
  avaliarLoteMatchReplyInboundExato,
  ultimoDesfechoDe,
  type EnrollmentRow,
  type EnrollmentEventRef,
  type ExactInboundMatchReplyCandidate,
  type LeadFacts,
} from "./node-handlers";

const PAGE_SIZE_PADRAO = 100;

export interface TelegramInboundMessageReference {
  organization_id: string;
  contact_id: string;
  conversation_id: string;
  channel_session_id: string;
  message_id: string;
}

export interface TelegramInboundReplyEvidence extends TelegramInboundMessageReference {
  /** Lidos da linha `messages`; a escrita fenced ainda revalida claim e vínculo. */
  sent_at: string;
  text: string;
}

/** Snapshot do candidate com a trilha real para materialização pura posterior. */
export interface TelegramExactInboundMatchReplyCandidate extends ExactInboundMatchReplyCandidate {
  events: EnrollmentEventRef[];
  /** Snapshot da versão publicada usada para avaliar a continuação do grafo. */
  nodes: FlowNode[];
}

export interface MatchReplyTelegramSnapshotSource {
  loadInboundEvidence(
    reference: TelegramInboundMessageReference,
  ): Promise<TelegramInboundReplyEvidence>;
  resolveContactIds(organizationId: string, contactId: string): Promise<readonly string[]>;
  listWaitingReplyPage(
    organizationId: string,
    contactIds: readonly string[],
    afterId: string | null,
    pageSize: number,
  ): Promise<readonly EnrollmentRow[]>;
  /** Retorna null quando a enrollment está em outro tipo de nó de espera. */
  loadSnapshot(enrollment: EnrollmentRow): Promise<TelegramExactInboundMatchReplyCandidate | null>;
}

export interface MatchReplyTelegramSnapshotBatch {
  /** Conjunto inteiro conhecido de contatos, incluindo o contato da mensagem. */
  allowed_contact_ids: string[];
  /** Todas as waiting_reply lidas, também as que não são match_reply. */
  enrollments: EnrollmentRow[];
  /** Subconjunto que pode ser avaliado pelo matcher puro match_reply. */
  candidates: TelegramExactInboundMatchReplyCandidate[];
  /** IDs classificados pelo loader como waiting_reply em outro tipo de nó. */
  non_match_reply_enrollment_ids: string[];
}

export interface MatchReplyTelegramEvaluatedBatch extends MatchReplyTelegramSnapshotBatch {
  /** Evidência vinculada à mensagem lida; preservada para a decisão integrada de ownership. */
  inbound: TelegramInboundReplyEvidence;
  evaluations: ReturnType<typeof avaliarLoteMatchReplyInboundExato>;
}

/**
 * Lê o conjunto completo de inscrições waiting_reply por paginação keyset.
 * Cada linha e cada página são validadas; qualquer consulta incompleta ou
 * resultado fora do escopo interrompe o caminho antes de qualquer efeito.
 */
export async function carregarSnapshotsMatchReplyTelegram(
  source: MatchReplyTelegramSnapshotSource,
  input: { organization_id: string; contact_id: string; page_size?: number },
): Promise<MatchReplyTelegramSnapshotBatch> {
  const pageSize = input.page_size ?? PAGE_SIZE_PADRAO;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) {
    throw new Error("telegram_followup_page_size_invalid");
  }

  const contactIds = [
    ...new Set(await source.resolveContactIds(input.organization_id, input.contact_id)),
  ].sort();
  if (!contactIds.includes(input.contact_id) || contactIds.some((id) => !id.trim())) {
    throw new Error("telegram_contact_twin_lookup_failed");
  }

  const enrollments: EnrollmentRow[] = [];
  const candidates: TelegramExactInboundMatchReplyCandidate[] = [];
  const nonMatchReplyEnrollmentIds: string[] = [];
  const seenIds = new Set<string>();
  let afterId: string | null = null;

  for (;;) {
    const page = await source.listWaitingReplyPage(
      input.organization_id,
      contactIds,
      afterId,
      pageSize,
    );
    if (page.length > pageSize) throw new Error("telegram_followup_candidate_page_invalid");
    let priorId = afterId;
    for (const enrollment of page) {
      if (
        enrollment.organization_id !== input.organization_id ||
        enrollment.status !== "waiting_reply" ||
        !contactIds.includes(enrollment.contact_id) ||
        !enrollment.id
      ) {
        throw new Error("telegram_followup_candidate_scope_invalid");
      }
      if ((priorId !== null && enrollment.id <= priorId) || seenIds.has(enrollment.id)) {
        throw new Error("telegram_followup_candidate_page_invalid");
      }
      priorId = enrollment.id;
      seenIds.add(enrollment.id);
      enrollments.push(enrollment);
    }

    if (page.length === 0) break;
    for (const enrollment of page) {
      const candidate = await source.loadSnapshot(enrollment);
      if (candidate) candidates.push(candidate);
      else nonMatchReplyEnrollmentIds.push(enrollment.id);
    }
    afterId = page[page.length - 1]!.id;
    if (page.length < pageSize) break;
  }

  return {
    allowed_contact_ids: contactIds,
    enrollments,
    candidates,
    non_match_reply_enrollment_ids: nonMatchReplyEnrollmentIds,
  };
}

/** Carrega snapshots e os avalia com a evidência exata, sem persistir nem enfileirar. */
export async function carregarEAvaliarLoteMatchReplyTelegram(
  source: MatchReplyTelegramSnapshotSource,
  input: {
    organization_id: string;
    contact_id: string;
    inbound: TelegramInboundMessageReference;
    clock: () => Date;
    page_size?: number;
  },
): Promise<MatchReplyTelegramEvaluatedBatch> {
  const inbound = await source.loadInboundEvidence(input.inbound);
  if (
    inbound.organization_id !== input.organization_id ||
    inbound.contact_id !== input.contact_id ||
    inbound.conversation_id !== input.inbound.conversation_id ||
    inbound.channel_session_id !== input.inbound.channel_session_id ||
    inbound.message_id !== input.inbound.message_id
  ) {
    throw new Error("telegram_inbound_scope_invalid");
  }
  const snapshots = await carregarSnapshotsMatchReplyTelegram(source, input);
  const evaluations = avaliarLoteMatchReplyInboundExato({
    organization_id: input.organization_id,
    allowed_contact_ids: snapshots.allowed_contact_ids,
    candidates: snapshots.candidates,
    inbound,
    clock: input.clock,
  });
  return { ...snapshots, inbound, evaluations };
}

/** Adapter read-only de produção; não altera enrollment, evento, job nem outbox. */
export function createSupabaseMatchReplyTelegramSnapshotSource(
  admin: SupabaseClient,
  followup: AdminClient = createSupabaseAdminClient(admin),
): MatchReplyTelegramSnapshotSource {
  const graphs = new Map<string, Promise<FlowGraph | null>>();
  const facts = new Map<string, ReturnType<AdminClient["loadLeadFacts"]>>();

  return {
    async loadInboundEvidence(reference) {
      const { data, error } = await admin
        .from("messages")
        .select(
          "id, organization_id, contact_id, conversation_id, channel_session_id, direction, sent_at, body",
        )
        .eq("id", reference.message_id)
        .eq("organization_id", reference.organization_id)
        .eq("contact_id", reference.contact_id)
        .eq("conversation_id", reference.conversation_id)
        .eq("channel_session_id", reference.channel_session_id)
        .eq("direction", "inbound")
        .maybeSingle();
      if (error) throw new Error(`telegram_inbound_message_query_failed: ${error.message}`);
      if (!data) throw new Error("telegram_inbound_message_not_found");
      const [sessionResult, conversationResult] = await Promise.all([
        admin
          .from("channel_sessions")
          .select("provider")
          .eq("organization_id", reference.organization_id)
          .eq("id", reference.channel_session_id)
          .maybeSingle(),
        admin
          .from("conversations")
          .select("channel, channel_session_id")
          .eq("organization_id", reference.organization_id)
          .eq("id", reference.conversation_id)
          .eq("contact_id", reference.contact_id)
          .maybeSingle(),
      ]);
      if (sessionResult.error) {
        throw new Error(`telegram_inbound_session_query_failed: ${sessionResult.error.message}`);
      }
      if (conversationResult.error) {
        throw new Error(
          `telegram_inbound_conversation_query_failed: ${conversationResult.error.message}`,
        );
      }
      if (
        sessionResult.data?.provider !== "telegram" ||
        conversationResult.data?.channel !== "telegram" ||
        conversationResult.data.channel_session_id !== reference.channel_session_id
      ) {
        throw new Error("telegram_inbound_channel_scope_invalid");
      }
      return {
        organization_id: data.organization_id,
        contact_id: data.contact_id,
        conversation_id: data.conversation_id,
        channel_session_id: data.channel_session_id,
        message_id: data.id,
        sent_at: data.sent_at,
        text: data.body ?? "",
      };
    },
    async resolveContactIds(organizationId, contactId) {
      return idsDoContatoEGemeos(admin, organizationId, contactId, { strict: true });
    },
    async listWaitingReplyPage(organizationId, contactIds, afterId, pageSize) {
      let query = admin
        .from("followup_enrollments")
        .select("*")
        .eq("organization_id", organizationId)
        .eq("status", "waiting_reply")
        .in("contact_id", [...contactIds])
        .order("id", { ascending: true })
        .limit(pageSize);
      if (afterId !== null) query = query.gt("id", afterId);
      const { data, error } = await query;
      if (error) throw new Error(`telegram_followup_candidate_query_failed: ${error.message}`);
      return (data ?? []) as unknown as EnrollmentRow[];
    },
    async loadSnapshot(enrollment) {
      const graphKey = `${enrollment.organization_id}:${enrollment.version_id}`;
      let graphPromise = graphs.get(graphKey);
      if (!graphPromise) {
        graphPromise = followup.loadFlowGraph(enrollment.organization_id, enrollment.version_id);
        graphs.set(graphKey, graphPromise);
      }
      const graph = await graphPromise;
      if (!graph) throw new Error("telegram_followup_flow_version_not_found");
      const node = graph.nodes.find((item) => item.id === enrollment.current_node_id);
      if (!node) throw new Error("telegram_followup_current_node_not_found");
      if (node.type !== "match_reply") return null;

      const stageIds = idsDeEtapaCitados(graph.nodes);
      const pipelineId =
        stageIds.length > 0 && followup.loadFunisDasEtapas
          ? funilUnicoDasEtapas(
              await followup.loadFunisDasEtapas(enrollment.organization_id, stageIds),
            )
          : null;
      const factsKey = `${enrollment.organization_id}:${enrollment.contact_id}:${pipelineId ?? "*"}`;
      let factsPromise = facts.get(factsKey);
      if (!factsPromise) {
        factsPromise = followup.loadLeadFacts(
          enrollment.organization_id,
          enrollment.contact_id,
          pipelineId,
        );
        facts.set(factsKey, factsPromise);
      }
      const [loadedFacts, events] = await Promise.all([
        factsPromise,
        followup.loadEnrollmentEvents(enrollment.id),
      ]);
      const lead: LeadFacts = {
        lead_stage: loadedFacts.lead_stage,
        tags: loadedFacts.tags,
        steps_taken: enrollment.steps_taken,
        last_outcome: ultimoDesfechoDe(events),
        ai_probability: loadedFacts.ai_probability ?? null,
        ai_probability_band: loadedFacts.ai_probability_band ?? null,
        lost_reason: loadedFacts.lost_reason ?? null,
        contact_name: loadedFacts.contact_name ?? null,
        custom_fields: loadedFacts.custom_fields ?? {},
      };
      return {
        enrollment,
        node: node as Extract<FlowNode, { type: "match_reply" }>,
        nodes: graph.nodes as FlowNode[],
        edges: graph.edges as FlowEdge[],
        lead,
        events,
      };
    },
  };
}
