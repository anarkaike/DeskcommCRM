/**
 * Composição pura das decisões já lidas/calculadas antes dos producers Telegram.
 *
 * Isto não valida nem transfere uma claim no banco e não executa nenhum efeito.
 * O chamador ainda precisa persistir a mesma decisão e sua intenção sob fencing,
 * e só então permitir que o owner e os consumers a executem. A variante
 * `followup_batch` representa candidatos que avançariam; ela ainda não prova
 * ONE VOICE nem autoriza materialização enquanto a política de resposta única
 * não estiver definida e aplicada.
 */
import type { DecisaoDaConversa } from "@/lib/ai/elegibilidade/gate";
import { lerPassoPreparadoDoMenu, type PreparacaoDoMenu } from "@/lib/atendimento/menu/atender";
import type { PassoDoMenu } from "@/lib/atendimento/menu/decisao";
import type { MatchReplyTelegramEvaluatedBatch } from "@/lib/followup/telegram-match-reply-loader";
import {
  avaliarContinuacaoFollowupTelegram,
  type TelegramFollowupContinuationEvaluation,
} from "@/lib/followup/telegram-followup-continuation";
import {
  planejarRespostaBatchTelegram,
  type TelegramBatchResponsePlan,
} from "@/lib/followup/telegram-batch-response-plan";
import {
  DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY,
  type VersionedTelegramFollowupResponsePolicy,
} from "@/lib/followup/telegram-response-policy";
import {
  prepararMaterializacaoDoFollowup,
  type MaterializacaoDoFollowup,
} from "@/lib/followup/materializacao";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Mantém um snapshot privado para materialização. Object.freeze não sela slots
// internos de Date, por isso não usamos os objetos expostos pelo plano.
const snapshotsPrivadosDosPlanos = new WeakMap<object, TelegramResponseOwnerPlan>();

/** Envelope de identidade para o plano; não prova que a claim ainda está viva. */
export interface TelegramInboundIdentityEnvelope {
  event_id: string;
  claim_token: string;
  organization_id: string;
  archive_id: string;
  channel_session_id: string;
  message_id: string;
  contact_id: string;
  conversation_id: string;
}

export type TelegramTerminalInboundGate =
  | "opt_out"
  | "prospecting_defer"
  | "prospecting_refusal"
  | "captured_satisfaction"
  | "personal_contact"
  | "module_diversion"
  | "internal_contact";

export type TelegramResponseOwner =
  | { kind: "none"; reason: string }
  | { kind: "human"; reason: string }
  | { kind: "followup_batch"; enrollment_ids: string[] }
  | { kind: "followup_clarification"; candidate_enrollment_ids: string[] }
  | { kind: "menu"; step: Exclude<PassoDoMenu["kind"], "fora_do_menu" | "reentrega"> }
  | { kind: "agent_engine" };

export interface TelegramResponseOwnerPlan {
  scope: TelegramInboundIdentityEnvelope;
  owner: TelegramResponseOwner;
  /** Preferência versionada capturada junto com a decisão candidata. */
  followup_reply: VersionedTelegramFollowupResponsePolicy;
  /** Snapshot separado e congelado para o aplicador fenced em lote. */
  followups: MatchReplyTelegramEvaluatedBatch;
  /** Só preenchido quando o owner seleciona um `followup_batch`. */
  followup_continuations: TelegramFollowupContinuationEvaluation[];
  /** Plano de resposta calculado exatamente sobre as continuações selecionadas. */
  followup_batch_response: TelegramBatchResponsePlan | null;
}

export interface TelegramPreparedFollowupStep {
  enrollment_id: string;
  organization_id: string;
  contact_id: string;
  revision: number;
  materialization: MaterializacaoDoFollowup;
}

export interface TelegramPreparedFollowupSequenceStep {
  patch: MaterializacaoDoFollowup["patch"];
  step: MaterializacaoDoFollowup["step"];
  saved_reply?: NonNullable<MaterializacaoDoFollowup["savedReply"]>;
}

export interface TelegramPreparedFollowupSequence {
  enrollment_id: string;
  revision: number;
  steps: TelegramPreparedFollowupSequenceStep[];
}

export interface TelegramPreparedClarificationCandidate {
  enrollment_id: string;
  label: string | null;
}

export interface TelegramResponseOwnerInput {
  scope: TelegramInboundIdentityEnvelope;
  /** Replay/reclaim deve devolver o receipt persistido, nunca recalcular o owner. */
  is_replay: boolean;
  terminal_gate: TelegramTerminalInboundGate | null;
  /** Preparação legítima criada pelas leituras/gates read-only do menu. */
  menu_preparation: Extract<PreparacaoDoMenu, { ok: true }> | null;
  /** Decisão canônica ligada ao mesmo tenant, contato, conversa e sessão. */
  ai_eligibility: {
    organization_id: string;
    contact_id: string;
    conversation_id: string;
    channel_session_id: string;
    decision: DecisaoDaConversa;
  };
  followups: MatchReplyTelegramEvaluatedBatch;
  /** Preferência lida para a mesma organização, antes da composição read-only. */
  followup_reply?: VersionedTelegramFollowupResponsePolicy;
  /** Um único instante estável compartilhado com a avaliação do inbound. */
  followup_clock?: () => Date;
}

function validarEscopo(input: TelegramResponseOwnerInput): void {
  const { scope, followups } = input;
  if (
    followups.inbound.organization_id !== scope.organization_id ||
    followups.inbound.contact_id !== scope.contact_id ||
    followups.inbound.conversation_id !== scope.conversation_id ||
    followups.inbound.channel_session_id !== scope.channel_session_id ||
    followups.inbound.message_id !== scope.message_id ||
    input.ai_eligibility.organization_id !== scope.organization_id ||
    input.ai_eligibility.contact_id !== scope.contact_id ||
    input.ai_eligibility.conversation_id !== scope.conversation_id ||
    input.ai_eligibility.channel_session_id !== scope.channel_session_id ||
    !followups.allowed_contact_ids.includes(scope.contact_id)
  ) {
    throw new Error("telegram_response_owner_inbound_scope_invalid");
  }

  const enrollmentById = new Map<string, MatchReplyTelegramEvaluatedBatch["enrollments"][number]>();
  for (const enrollment of followups.enrollments) {
    if (
      !enrollment.id ||
      enrollment.organization_id !== scope.organization_id ||
      enrollment.status !== "waiting_reply" ||
      !followups.allowed_contact_ids.includes(enrollment.contact_id) ||
      enrollmentById.has(enrollment.id)
    ) {
      throw new Error("telegram_response_owner_enrollment_scope_invalid");
    }
    enrollmentById.set(enrollment.id, enrollment);
  }

  const candidateById = new Map<string, MatchReplyTelegramEvaluatedBatch["candidates"][number]>();
  for (const candidate of followups.candidates) {
    const { enrollment, node } = candidate;
    const listedEnrollment = enrollmentById.get(enrollment.id);
    if (
      !listedEnrollment ||
      enrollment.organization_id !== scope.organization_id ||
      enrollment.status !== "waiting_reply" ||
      !followups.allowed_contact_ids.includes(enrollment.contact_id) ||
      enrollment.organization_id !== listedEnrollment.organization_id ||
      enrollment.contact_id !== listedEnrollment.contact_id ||
      enrollment.status !== listedEnrollment.status ||
      enrollment.current_node_id !== listedEnrollment.current_node_id ||
      enrollment.pointer_id !== listedEnrollment.pointer_id ||
      enrollment.version_id !== listedEnrollment.version_id ||
      enrollment.updated_at !== listedEnrollment.updated_at ||
      node.type !== "match_reply" ||
      node.id !== enrollment.current_node_id ||
      candidateById.has(enrollment.id)
    ) {
      throw new Error("telegram_response_owner_candidate_scope_invalid");
    }
    candidateById.set(enrollment.id, candidate);
  }

  const classifiedIds = new Set(candidateById.keys());
  for (const id of followups.non_match_reply_enrollment_ids) {
    const enrollment = enrollmentById.get(id);
    if (!enrollment || classifiedIds.has(id)) {
      throw new Error("telegram_response_owner_candidate_classification_invalid");
    }
    classifiedIds.add(id);
  }
  if (classifiedIds.size !== enrollmentById.size) {
    throw new Error("telegram_response_owner_candidate_classification_incomplete");
  }

  const evaluatedIds = new Set<string>();
  for (const item of followups.evaluations) {
    const candidate = candidateById.get(item.enrollment_id);
    if (
      !candidate ||
      evaluatedIds.has(item.enrollment_id) ||
      item.contact_id !== candidate.enrollment.contact_id
    ) {
      throw new Error("telegram_response_owner_evaluation_scope_invalid");
    }
    evaluatedIds.add(item.enrollment_id);
    const evaluation = item.evaluation;
    if (
      evaluation.eligible &&
      (evaluation.message_id !== scope.message_id ||
        evaluation.sent_at !== followups.inbound.sent_at)
    ) {
      throw new Error("telegram_response_owner_evaluation_inbound_invalid");
    }
    if (
      evaluation.match_reply === "turn" &&
      (!evaluation.eligible || evaluation.result.kind !== "advance")
    ) {
      throw new Error("telegram_response_owner_turn_result_invalid");
    }
  }
  if (evaluatedIds.size !== candidateById.size) {
    throw new Error("telegram_response_owner_evaluation_incomplete");
  }
}

function validarIdentidadeDaEntrada(scope: TelegramInboundIdentityEnvelope): void {
  if (
    !UUID.test(scope.event_id) ||
    !UUID.test(scope.claim_token) ||
    !UUID.test(scope.organization_id) ||
    !UUID.test(scope.archive_id) ||
    !UUID.test(scope.channel_session_id) ||
    !UUID.test(scope.message_id) ||
    !UUID.test(scope.contact_id) ||
    !UUID.test(scope.conversation_id)
  ) {
    throw new Error("telegram_response_owner_inbound_identity_invalid");
  }
}

function clonarEcongelarProfundamente<T>(value: T): T {
  const clone = structuredClone(value);
  const congelar = (item: unknown): void => {
    if (!item || typeof item !== "object" || Object.isFrozen(item)) return;
    for (const child of Object.values(item)) congelar(child);
    Object.freeze(item);
  };
  congelar(clone);
  return clone;
}

function passoDaPreparacaoDoMenu(input: TelegramResponseOwnerInput): PassoDoMenu | null {
  if (!input.menu_preparation) return null;
  const result = lerPassoPreparadoDoMenu(
    {
      organizationId: input.scope.organization_id,
      contactId: input.scope.contact_id,
      conversationId: input.scope.conversation_id,
      messageId: input.scope.message_id,
      texto: input.followups.inbound.text,
    },
    input.menu_preparation,
  );
  if (!result.ok) throw new Error(`telegram_response_owner_menu_${result.motivo}`);
  return result.passo;
}

function idsDeFollowupQuePodeFalar(
  followups: MatchReplyTelegramEvaluatedBatch["evaluations"],
): string[] {
  return followups
    .filter((item) => item.evaluation.eligible && item.evaluation.match_reply === "turn")
    .map((item) => item.enrollment_id)
    .sort();
}

function selecionarFollowupsPorPolitica(input: {
  policy: VersionedTelegramFollowupResponsePolicy;
  eligibleIds: string[];
  followups: MatchReplyTelegramEvaluatedBatch;
}): TelegramResponseOwner {
  const ids = [...input.eligibleIds].sort();
  if (ids.length === 0) return { kind: "none", reason: "no_matching_followup" };
  if (input.policy.policy === "all_recognized") {
    return { kind: "followup_batch", enrollment_ids: ids };
  }
  if (input.policy.policy === "clarify_ambiguous") {
    return ids.length === 1
      ? { kind: "followup_batch", enrollment_ids: ids }
      : { kind: "followup_clarification", candidate_enrollment_ids: ids };
  }

  // A política ordena apenas inscrições que esta mensagem efetivamente fez
  // avançar. Outras inscrições em espera, mas não correspondidas, continuam
  // intactas para mensagens futuras; não podem capturar uma resposta alheia.
  const enrollmentById = new Map(input.followups.enrollments.map((row) => [row.id, row]));
  const ordered = ids
    .map((id) => ({ id, startedAt: enrollmentById.get(id)?.started_at }))
    .sort((a, b) => {
      const aTime = Date.parse(a.startedAt ?? "");
      const bTime = Date.parse(b.startedAt ?? "");
      if (!Number.isFinite(aTime) || !Number.isFinite(bTime)) {
        throw new Error("telegram_response_owner_followup_order_invalid");
      }
      return aTime - bTime || a.id.localeCompare(b.id);
    });
  return { kind: "followup_batch", enrollment_ids: [ordered[0]!.id] };
}

function passoDoMenuEProprietario(
  passo: PassoDoMenu,
): passo is Extract<
  PassoDoMenu,
  { kind: "enviar_menu" | "escolher" | "repetir" | "cair_para_humano" }
> {
  return passo.kind !== "fora_do_menu" && passo.kind !== "reentrega";
}

/** Compõe os gates já avaliados sem banco, gravação, enqueue, envio ou chamada de IA. */
export function comporOwnerDaEntradaTelegram(
  input: TelegramResponseOwnerInput,
): TelegramResponseOwnerPlan {
  validarIdentidadeDaEntrada(input.scope);
  if (input.is_replay) {
    // Este helper não lê a RPC de recibo. Recusar explicitamente impede que um
    // chamador trate um owner vazio como replay concluído.
    throw new Error("telegram_response_owner_replay_requires_persisted_receipt");
  }
  validarEscopo(input);

  const menuStep = passoDaPreparacaoDoMenu(input);
  const aiDecision = input.ai_eligibility.decision;
  const followupReply = input.followup_reply ?? DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY;
  let owner: TelegramResponseOwner;
  // Mantém os terminais comuns antes dos efeitos da conversa e segue a ordem
  // de pos-entrada: follow-up antes de menu/IA; o gate humano só veta menu/IA.
  if (input.terminal_gate) {
    owner = { kind: "none", reason: input.terminal_gate };
  } else if (aiDecision.motivo === "canal_desativado" || aiDecision.motivo === "org_nao_operante") {
    // O contrato do canal desligado também suprime o follow-up; não basta calar IA/menu.
    owner = { kind: "none", reason: aiDecision.motivo };
  } else {
    const followupEnrollmentIds = idsDeFollowupQuePodeFalar(input.followups.evaluations);
    const followupOwner = selecionarFollowupsPorPolitica({
      policy: followupReply,
      eligibleIds: followupEnrollmentIds,
      followups: input.followups,
    });
    if (
      followupOwner.kind === "followup_batch" ||
      followupOwner.kind === "followup_clarification"
    ) {
      owner = followupOwner;
    } else if (aiDecision.motivo === "conversa_de_humano") {
      owner = { kind: "human", reason: "conversation_has_human_owner" };
    } else if (menuStep && passoDoMenuEProprietario(menuStep)) {
      owner = { kind: "menu", step: menuStep.kind };
    } else if (menuStep?.kind === "reentrega") {
      // O receipt 9748 precisa devolver o owner persistido; uma preparação nova
      // não pode reinterpretar a mesma mensagem durante retry/reclaim.
      owner = { kind: "none", reason: "menu_replay_requires_persisted_owner" };
    } else if (aiDecision.permite) {
      owner = { kind: "agent_engine" };
    } else {
      owner = { kind: "none", reason: `ai_ineligible:${aiDecision.motivo}` };
    }
  }

  const followupContinuations: TelegramFollowupContinuationEvaluation[] = [];
  let followupBatchResponse: TelegramBatchResponsePlan | null = null;
  if (owner.kind === "followup_batch") {
    const candidateById = new Map(
      input.followups.candidates.map((candidate) => [candidate.enrollment.id, candidate]),
    );
    if (candidateById.size !== input.followups.candidates.length) {
      throw new Error("telegram_response_owner_continuation_candidate_duplicate");
    }
    const selectedCandidates = owner.enrollment_ids.map((id) => {
      const candidate = candidateById.get(id);
      if (!candidate) {
        throw new Error("telegram_response_owner_continuation_candidate_missing");
      }
      return candidate;
    });
    const evaluationById = new Map(
      input.followups.evaluations.map((item) => [item.enrollment_id, item]),
    );
    if (evaluationById.size !== input.followups.evaluations.length) {
      throw new Error("telegram_response_owner_continuation_evaluation_duplicate");
    }
    const deterministicTime = Date.parse(input.followups.inbound.sent_at);
    if (!Number.isFinite(deterministicTime)) {
      throw new Error("telegram_response_owner_continuation_clock_invalid");
    }
    const clock = input.followup_clock ?? (() => new Date(deterministicTime));
    const evaluationTime = clock();
    if (!Number.isFinite(evaluationTime.getTime())) {
      throw new Error("telegram_response_owner_continuation_clock_invalid");
    }
    const stableClock = () => new Date(evaluationTime.getTime());
    for (const candidate of selectedCandidates) {
      const id = candidate.enrollment.id;
      const inboundEvaluation = evaluationById.get(id);
      if (
        !inboundEvaluation ||
        inboundEvaluation.contact_id !== candidate.enrollment.contact_id ||
        !inboundEvaluation.evaluation.eligible ||
        inboundEvaluation.evaluation.message_id !== input.scope.message_id ||
        inboundEvaluation.evaluation.sent_at !== input.followups.inbound.sent_at ||
        inboundEvaluation.evaluation.match_reply !== "turn" ||
        inboundEvaluation.evaluation.result.kind !== "advance"
      ) {
        throw new Error("telegram_response_owner_continuation_identity_invalid");
      }
      const evaluation = avaliarContinuacaoFollowupTelegram({
        candidate,
        allowed_contact_ids: input.followups.allowed_contact_ids,
        inbound: input.followups.inbound,
        clock: stableClock,
      });
      if (
        !evaluation.eligible ||
        evaluation.inbound_message_id !== input.scope.message_id ||
        evaluation.action.enrollment_id !== id
      ) {
        throw new Error("telegram_response_owner_continuation_snapshot_invalid");
      }
      followupContinuations.push(evaluation);
    }
    const responsePlan = planejarRespostaBatchTelegram({
      selected_enrollment_ids: owner.enrollment_ids,
      actions: followupContinuations.map((evaluation) => evaluation.action),
    });
    if (
      responsePlan.enrollment_ids.length !== owner.enrollment_ids.length ||
      responsePlan.enrollment_ids.some((id, index) => id !== owner.enrollment_ids[index])
    ) {
      throw new Error("telegram_response_owner_continuation_coverage_invalid");
    }
    followupBatchResponse = responsePlan;
  }

  const snapshot = {
    scope: input.scope,
    owner,
    followup_reply: followupReply,
    followups: input.followups,
    followup_continuations: followupContinuations,
    followup_batch_response: followupBatchResponse,
  } as TelegramResponseOwnerPlan;
  const plan = clonarEcongelarProfundamente(snapshot);
  snapshotsPrivadosDosPlanos.set(plan, clonarEcongelarProfundamente(snapshot));
  return plan;
}

/**
 * Prepara os passos canônicos do lote escolhido, sem gravar estado, criar job,
 * despachar resposta ou enviar mensagem. A gravação futura precisa CAS por
 * revision dentro da RPC que valida o claim; este snapshot não concede posse.
 * O resultado é materialização de domínio, não o DTO aceito pela RPC de escrita.
 */
export function prepararPassosFollowupDaEntradaTelegram(
  plan: TelegramResponseOwnerPlan,
  updatedAt: string,
): TelegramPreparedFollowupStep[] {
  const trustedPlan = snapshotsPrivadosDosPlanos.get(plan);
  if (!trustedPlan) {
    throw new Error("telegram_response_owner_plan_not_composed");
  }
  if (trustedPlan.owner.kind !== "followup_batch") return [];
  if (!Number.isFinite(Date.parse(updatedAt))) {
    throw new Error("telegram_response_owner_materialization_time_invalid");
  }

  const ids = [...trustedPlan.owner.enrollment_ids].sort();
  if (ids.length === 0 || new Set(ids).size !== ids.length) {
    throw new Error("telegram_response_owner_followup_batch_invalid");
  }
  const eligibleIds = trustedPlan.followups.evaluations
    .filter(
      (item) =>
        item.evaluation.eligible &&
        item.evaluation.match_reply === "turn" &&
        item.evaluation.result.kind === "advance",
    )
    .map((item) => item.enrollment_id)
    .sort();
  const exactExpectedIds = selecionarFollowupsPorPolitica({
    policy: trustedPlan.followup_reply,
    eligibleIds,
    followups: trustedPlan.followups,
  });
  if (
    exactExpectedIds.kind !== "followup_batch" ||
    ids.length !== exactExpectedIds.enrollment_ids.length ||
    ids.some((id, index) => id !== exactExpectedIds.enrollment_ids[index])
  ) {
    throw new Error("telegram_response_owner_followup_batch_incomplete");
  }
  const candidateById = new Map(
    trustedPlan.followups.candidates.map((candidate) => [candidate.enrollment.id, candidate]),
  );
  const evaluationById = new Map(
    trustedPlan.followups.evaluations.map((item) => [item.enrollment_id, item]),
  );
  if (
    candidateById.size !== trustedPlan.followups.candidates.length ||
    evaluationById.size !== trustedPlan.followups.evaluations.length
  ) {
    throw new Error("telegram_response_owner_followup_batch_duplicate");
  }

  return ids.map((enrollmentId) => {
    const candidate = candidateById.get(enrollmentId);
    const evaluated = evaluationById.get(enrollmentId);
    if (
      !candidate ||
      !evaluated ||
      candidate.enrollment.organization_id !== trustedPlan.scope.organization_id ||
      candidate.enrollment.status !== "waiting_reply" ||
      candidate.node.type !== "match_reply" ||
      candidate.node.id !== candidate.enrollment.current_node_id ||
      !trustedPlan.followups.allowed_contact_ids.includes(candidate.enrollment.contact_id) ||
      trustedPlan.followups.inbound.organization_id !== trustedPlan.scope.organization_id ||
      trustedPlan.followups.inbound.message_id !== trustedPlan.scope.message_id ||
      !Array.isArray(candidate.events) ||
      evaluated.contact_id !== candidate.enrollment.contact_id ||
      !evaluated.evaluation.eligible ||
      evaluated.evaluation.match_reply !== "turn" ||
      evaluated.evaluation.result.kind !== "advance" ||
      evaluated.evaluation.message_id !== trustedPlan.scope.message_id ||
      evaluated.evaluation.sent_at !== trustedPlan.followups.inbound.sent_at
    ) {
      throw new Error("telegram_response_owner_followup_candidate_invalid");
    }

    const revision = candidate.enrollment.revision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      throw new Error("telegram_response_owner_followup_revision_invalid");
    }

    return {
      enrollment_id: enrollmentId,
      organization_id: candidate.enrollment.organization_id,
      contact_id: candidate.enrollment.contact_id,
      revision,
      materialization: prepararMaterializacaoDoFollowup({
        enrollment: candidate.enrollment,
        node: candidate.node,
        result: evaluated.evaluation.result,
        times: { updated_at: updatedAt },
        inboundReply: trustedPlan.followups.inbound.text.trim() || null,
        events: candidate.events,
      }),
    };
  });
}

/**
 * Prepara a sequência canônica completa de cada enrollment selecionada.
 * Não materializa M1 quando o lote ainda precisa de esclarecimento: o M1 só
 * pode ser persistido junto com uma resposta única já representável.
 */
export function prepararSequenciasFollowupDaEntradaTelegram(
  plan: TelegramResponseOwnerPlan,
): TelegramPreparedFollowupSequence[] {
  const trustedPlan = snapshotsPrivadosDosPlanos.get(plan);
  if (!trustedPlan) throw new Error("telegram_response_owner_plan_not_composed");
  if (trustedPlan.owner.kind !== "followup_batch") {
    throw new Error("telegram_response_owner_followup_batch_required");
  }
  const responsePlan = trustedPlan.followup_batch_response;
  if (!responsePlan || responsePlan.kind === "needs_clarification") {
    throw new Error("telegram_response_owner_followup_batch_needs_clarification");
  }

  const enrollmentIds = trustedPlan.owner.enrollment_ids;
  if (
    enrollmentIds.length === 0 ||
    new Set(enrollmentIds).size !== enrollmentIds.length ||
    responsePlan.enrollment_ids.length !== enrollmentIds.length ||
    responsePlan.enrollment_ids.some((id, index) => id !== enrollmentIds[index])
  ) {
    throw new Error("telegram_response_owner_followup_sequence_coverage_invalid");
  }

  const continuations = new Map(
    trustedPlan.followup_continuations.map((evaluation) => [
      evaluation.action.enrollment_id,
      evaluation,
    ]),
  );
  const candidates = new Map(
    trustedPlan.followups.candidates.map((candidate) => [candidate.enrollment.id, candidate]),
  );
  if (
    continuations.size !== trustedPlan.followup_continuations.length ||
    candidates.size !== trustedPlan.followups.candidates.length ||
    continuations.size !== enrollmentIds.length
  ) {
    throw new Error("telegram_response_owner_followup_sequence_duplicate_or_incomplete");
  }

  return enrollmentIds.map((enrollmentId) => {
    const evaluation = continuations.get(enrollmentId);
    const candidate = candidates.get(enrollmentId);
    const revision = candidate?.enrollment.revision;
    if (
      !evaluation ||
      !candidate ||
      !evaluation.eligible ||
      evaluation.action.kind === "incompatible" ||
      !Number.isSafeInteger(revision) ||
      (revision ?? -1) < 0 ||
      evaluation.steps.length === 0 ||
      evaluation.steps[0]?.node.type !== "match_reply" ||
      evaluation.steps[0].node.id !== candidate.node.id ||
      evaluation.steps[0].node.id !== candidate.enrollment.current_node_id
    ) {
      throw new Error("telegram_response_owner_followup_sequence_invalid");
    }

    const seenStepIds = new Set<string>();
    const steps = evaluation.steps.map((continuationStep) => {
      const materialization = continuationStep.materialization;
      const stepId = materialization?.step.idempotency_key;
      if (
        !materialization ||
        materialization.step.node_id !== continuationStep.node.id ||
        !stepId ||
        seenStepIds.has(stepId)
      ) {
        throw new Error("telegram_response_owner_followup_sequence_step_invalid");
      }
      seenStepIds.add(stepId);
      return {
        patch: structuredClone(materialization.patch),
        step: structuredClone(materialization.step),
        ...(materialization.savedReply
          ? { saved_reply: structuredClone(materialization.savedReply) }
          : {}),
      };
    });

    return { enrollment_id: enrollmentId, revision: revision!, steps };
  });
}

/**
 * Prepara o snapshot M2 somente a partir do plano confiável produzido pelo
 * compositor. A abertura da clarificação não avança nenhuma enrollment; o
 * caller ainda precisa gravar o snapshot por RPC sob a claim Telegram.
 */
export function prepararCandidatosClarificacaoDaEntradaTelegram(
  plan: TelegramResponseOwnerPlan,
): TelegramPreparedClarificationCandidate[] {
  const trustedPlan = snapshotsPrivadosDosPlanos.get(plan);
  if (!trustedPlan) throw new Error("telegram_response_owner_plan_not_composed");
  if (
    trustedPlan.owner.kind !== "followup_clarification" ||
    trustedPlan.followup_reply.policy !== "clarify_ambiguous"
  ) {
    throw new Error("telegram_response_owner_clarification_required");
  }

  const eligibleIds = trustedPlan.followups.evaluations
    .filter(
      (item) =>
        item.evaluation.eligible &&
        item.evaluation.match_reply === "turn" &&
        item.evaluation.result.kind === "advance",
    )
    .map((item) => item.enrollment_id)
    .sort();
  const expected = selecionarFollowupsPorPolitica({
    policy: trustedPlan.followup_reply,
    eligibleIds,
    followups: trustedPlan.followups,
  });
  if (
    expected.kind !== "followup_clarification" ||
    trustedPlan.owner.candidate_enrollment_ids.length !==
      expected.candidate_enrollment_ids.length ||
    trustedPlan.owner.candidate_enrollment_ids.some(
      (id, index) => id !== expected.candidate_enrollment_ids[index],
    )
  ) {
    throw new Error("telegram_response_owner_clarification_snapshot_mismatch");
  }

  const candidateById = new Map(
    trustedPlan.followups.candidates.map((candidate) => [candidate.enrollment.id, candidate]),
  );
  return expected.candidate_enrollment_ids.map((enrollmentId) => {
    const candidate = candidateById.get(enrollmentId);
    if (!candidate || typeof candidate.node.label !== "string") {
      throw new Error("telegram_response_owner_clarification_candidate_invalid");
    }
    return { enrollment_id: enrollmentId, label: candidate.node.label };
  });
}
