import {
  prepararCandidatosClarificacaoDaEntradaTelegram,
  prepararPassosFollowupDaEntradaTelegram,
  type TelegramResponseOwnerPlan,
} from "./telegram-response-owner";
import { formatarPerguntaClarificacaoTelegram } from "@/lib/followup/telegram-clarification-resolution";

export interface TelegramClarificationDecisionContext {
  version: "1";
  match_reply: "turn";
  menu_gate: "not_handled";
  human_gate: "not_pending";
  response_eligible: "yes";
}

export interface TelegramOpenClarificationRpcCommand {
  p_event_id: string;
  p_claim_token: string;
  p_organization_id: string;
  p_archive_id: string;
  p_channel_session_id: string;
  p_message_id: string;
  p_contact_id: string;
  p_conversation_id: string;
  p_candidate_enrollment_ids: string[];
  p_question: string;
  p_policy_version: number;
  p_decision_context: TelegramClarificationDecisionContext;
}

export type TelegramMatchReplyResolution =
  "all_explicit" | "subset_explicit" | "clarification_answer";

export interface TelegramMatchReplyDecisionContext {
  version: "1";
  match_reply: "turn";
  menu_gate: "handled" | "not_handled";
  human_gate: "owns" | "not_pending";
  response_eligible: "yes";
}

export interface TelegramMatchReplyBatchRpcCommand {
  p_event_id: string;
  p_claim_token: string;
  p_organization_id: string;
  p_archive_id: string;
  p_channel_session_id: string;
  p_message_id: string;
  p_contact_id: string;
  p_conversation_id: string;
  p_steps: Array<Record<string, unknown>>;
  p_decision_context: TelegramMatchReplyDecisionContext;
  p_intent: {
    kind: "followup_turn";
    idempotency_key: string;
    payload: {
      followup_enrollment_ids: string[];
      inbound_message_id: string;
      response_policy: TelegramResponseOwnerPlan["followup_reply"]["policy"];
      response_resolution: TelegramMatchReplyResolution;
      policy_version: number;
    };
  };
}

/**
 * Adapta uma decisão já composta para o contrato RPC 9751.
 * Não consulta o banco nem valida ou estende a claim. O chamador deve fornecer
 * os gates efetivamente observados no pipeline comum e só chamar após decidir
 * que a mensagem pode avançar follow-ups.
 */
export function prepararComandoMatchReplyBatch(input: {
  plan: TelegramResponseOwnerPlan;
  updated_at: string;
  resolution: TelegramMatchReplyResolution;
  decision_context: TelegramMatchReplyDecisionContext;
}): TelegramMatchReplyBatchRpcCommand {
  const { plan } = input;
  if (plan.owner.kind !== "followup_batch") {
    throw new Error("telegram_match_reply_batch_owner_required");
  }
  if (
    (input.resolution === "subset_explicit" &&
      plan.followup_reply.policy !== "clarify_ambiguous") ||
    (input.resolution === "clarification_answer" &&
      !["clarify_ambiguous", "one_at_a_time"].includes(plan.followup_reply.policy))
  ) {
    throw new Error("telegram_match_reply_batch_resolution_policy_mismatch");
  }

  const steps = prepararPassosFollowupDaEntradaTelegram(plan, input.updated_at);
  if (steps.length === 0 || steps.length !== plan.owner.enrollment_ids.length) {
    throw new Error("telegram_match_reply_batch_steps_incomplete");
  }
  const enrollmentIds = steps.map((item) => item.enrollment_id);
  if (
    enrollmentIds.some((id, index) => id !== [...plan.owner.enrollment_ids].sort()[index]) ||
    new Set(enrollmentIds).size !== enrollmentIds.length
  ) {
    throw new Error("telegram_match_reply_batch_steps_mismatch");
  }

  return {
    p_event_id: plan.scope.event_id,
    p_claim_token: plan.scope.claim_token,
    p_organization_id: plan.scope.organization_id,
    p_archive_id: plan.scope.archive_id,
    p_channel_session_id: plan.scope.channel_session_id,
    p_message_id: plan.scope.message_id,
    p_contact_id: plan.scope.contact_id,
    p_conversation_id: plan.scope.conversation_id,
    p_steps: steps.map(({ enrollment_id, revision, materialization }) => ({
      enrollment_id,
      revision,
      patch: materialization.patch,
      step: {
        node_id: materialization.step.node_id,
        event_type: "inbound_woke",
        payload: {
          inbound_message_id: plan.scope.message_id,
          applied_patch: materialization.patch,
        },
      },
      ...(materialization.savedReply ? { saved_reply: materialization.savedReply } : {}),
    })),
    p_decision_context: input.decision_context,
    p_intent: {
      kind: "followup_turn",
      idempotency_key: `telegram-response:${plan.scope.message_id}`,
      payload: {
        followup_enrollment_ids: enrollmentIds,
        inbound_message_id: plan.scope.message_id,
        response_policy: plan.followup_reply.policy,
        response_resolution: input.resolution,
        policy_version: plan.followup_reply.version,
      },
    },
  };
}

/**
 * Adapta o owner M2 para a RPC de abertura da clarificação. O snapshot contém
 * somente IDs/labels; nenhuma enrollment é avançada. O chamador precisa usar a
 * claim ativa e só enviar a pergunta depois do commit/receipt da RPC.
 */
export function prepararComandoAberturaClarificacaoTelegram(input: {
  plan: TelegramResponseOwnerPlan;
  decision_context: TelegramClarificationDecisionContext;
}): TelegramOpenClarificationRpcCommand {
  const { plan, decision_context } = input;
  if (plan.owner.kind !== "followup_clarification") {
    throw new Error("telegram_clarification_owner_required");
  }
  if (
    decision_context.version !== "1" ||
    decision_context.match_reply !== "turn" ||
    decision_context.menu_gate !== "not_handled" ||
    decision_context.human_gate !== "not_pending" ||
    decision_context.response_eligible !== "yes" ||
    Object.keys(decision_context).length !== 5
  ) {
    throw new Error("telegram_clarification_decision_context_invalid");
  }
  if (
    plan.followup_reply.policy !== "clarify_ambiguous" ||
    !Number.isSafeInteger(plan.followup_reply.version) ||
    plan.followup_reply.version < 1
  ) {
    throw new Error("telegram_clarification_policy_invalid");
  }

  const candidates = prepararCandidatosClarificacaoDaEntradaTelegram(plan);
  const question = formatarPerguntaClarificacaoTelegram(candidates);
  if (Array.from(question).length > 1600) {
    throw new Error("telegram_clarification_question_too_long");
  }

  return {
    p_event_id: plan.scope.event_id,
    p_claim_token: plan.scope.claim_token,
    p_organization_id: plan.scope.organization_id,
    p_archive_id: plan.scope.archive_id,
    p_channel_session_id: plan.scope.channel_session_id,
    p_message_id: plan.scope.message_id,
    p_contact_id: plan.scope.contact_id,
    p_conversation_id: plan.scope.conversation_id,
    p_candidate_enrollment_ids: candidates.map((candidate) => candidate.enrollment_id),
    p_question: question,
    p_policy_version: plan.followup_reply.version,
    p_decision_context: decision_context,
  };
}
