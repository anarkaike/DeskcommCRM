import type { SupabaseClient } from "@supabase/supabase-js";

import { idsDoContatoEGemeos } from "@/lib/channels/contato-por-telefone";

import { createSupabaseAdminClient, type AdminClient } from "./engine";
import { idsDeEtapaCitados, funilUnicoDasEtapas } from "./etapas-citadas";
import type { FlowEdge, FlowGraph, FlowNode } from "./graph-schema";
import {
  ultimoDesfechoDe,
  type EnrollmentRow,
  type ExactInboundMatchReplyCandidate,
  type LeadFacts,
} from "./node-handlers";

const PAGE_SIZE_PADRAO = 100;

export interface MatchReplyTelegramSnapshotSource {
  resolveContactIds(organizationId: string, contactId: string): Promise<readonly string[]>;
  listWaitingReplyPage(
    organizationId: string,
    contactIds: readonly string[],
    afterId: string | null,
    pageSize: number,
  ): Promise<readonly EnrollmentRow[]>;
  /** Retorna null quando a enrollment está em outro tipo de nó de espera. */
  loadSnapshot(enrollment: EnrollmentRow): Promise<ExactInboundMatchReplyCandidate | null>;
}

export interface MatchReplyTelegramSnapshotBatch {
  /** Conjunto inteiro conhecido de contatos, incluindo o contato da mensagem. */
  allowed_contact_ids: string[];
  /** Todas as waiting_reply lidas, também as que não são match_reply. */
  enrollments: EnrollmentRow[];
  /** Subconjunto que pode ser avaliado pelo matcher puro match_reply. */
  candidates: ExactInboundMatchReplyCandidate[];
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
  const candidates: ExactInboundMatchReplyCandidate[] = [];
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
    }
    afterId = page[page.length - 1]!.id;
    if (page.length < pageSize) break;
  }

  return { allowed_contact_ids: contactIds, enrollments, candidates };
}

/** Adapter read-only de produção; não altera enrollment, evento, job nem outbox. */
export function createSupabaseMatchReplyTelegramSnapshotSource(
  admin: SupabaseClient,
  followup: AdminClient = createSupabaseAdminClient(admin),
): MatchReplyTelegramSnapshotSource {
  const graphs = new Map<string, Promise<FlowGraph | null>>();
  const facts = new Map<string, ReturnType<AdminClient["loadLeadFacts"]>>();

  return {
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
        edges: graph.edges as FlowEdge[],
        lead,
      };
    },
  };
}
