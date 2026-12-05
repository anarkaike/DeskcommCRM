import type { ReplySaveTo, FlowNode } from "./graph-schema";
import {
  ACTION_RECHECK_MS,
  ehConfirmacao,
  type EnrollmentEventRef,
  type EnrollmentOutcome,
  type EnrollmentRow,
  type EnrollmentStatus,
  type NodeResult,
} from "./node-handlers";
import { interpolarDestino } from "./persistir-resposta";
import type { TimingPlan } from "./timing-plan";

export interface EnrollmentPatch {
  status?: EnrollmentStatus;
  current_node_id?: string;
  next_eval_at?: string | null;
  claimed_until?: string | null;
  attempts?: number;
  last_error?: string | null;
  steps_taken?: number;
  outcome?: EnrollmentOutcome | null;
  cancel_reason?: string | null;
  completed_at?: string | null;
  updated_at?: string;
  /** Plano de tempo decidido no acionamento (migration 0144) — escrito uma vez, pela ponte. */
  timing_plan?: TimingPlan;
}

export type ResultadoAplicavel = Extract<
  NodeResult,
  { kind: "advance" | "wait" | "enqueue_turn" | "recheck" | "complete" }
>;

export interface StepDoFollowup {
  node_id: string;
  idempotency_key: string;
  event_type: string;
  payload: Record<string, unknown>;
}

export interface MaterializacaoDoFollowup {
  step: StepDoFollowup;
  patch: EnrollmentPatch;
  savedReply: { save_to: ReplySaveTo; value: string } | null;
}

export interface TemposDaMaterializacaoDoFollowup {
  updated_at: string;
  completed_at?: string;
  enqueue_at?: string;
}

function eventTypeFor(result: NodeResult): string {
  switch (result.kind) {
    case "advance":
      return result.reason === "plan_timeout" ? "timing_plan_desistido" : "node_advanced";
    case "wait":
      return "wait_started";
    case "recheck":
      return "action_recheck";
    case "enqueue_turn":
      return result.purpose === "classify" ? "classify_enqueued" : "turn_enqueued";
    case "complete":
      return "flow_completed";
    case "dead":
      return "flow_dead";
    case "fail":
      return "node_failed";
  }
}

function eventPayload(result: NodeResult): Record<string, unknown> {
  switch (result.kind) {
    case "advance":
      return {
        next_node_id: result.next_node_id,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(result.repeat !== undefined
          ? { repeat_index: result.repeat.index, repeat_total: result.repeat.total }
          : {}),
        ...(result.class !== undefined ? { class: result.class } : {}),
      };
    case "wait":
      return {
        next_eval_at: result.next_eval_at.toISOString(),
        ...(result.wake_status !== undefined ? { wake_status: result.wake_status } : {}),
      };
    case "recheck":
      return { next_eval_at: result.next_eval_at.toISOString() };
    case "enqueue_turn":
      return { purpose: result.purpose, wake_status: result.wake_status };
    case "complete":
      return { outcome: result.outcome, cancel_reason: result.cancel_reason ?? null };
    case "dead":
      return { reason: result.reason };
    case "fail":
      return { error: result.error };
  }
}

export function prepararStepDoFollowup(
  enrollment: EnrollmentRow,
  node: FlowNode,
  result: ResultadoAplicavel,
): StepDoFollowup {
  return {
    node_id: node.id,
    idempotency_key: `${node.id}:${enrollment.steps_taken}`,
    event_type: eventTypeFor(result),
    payload: eventPayload(result),
  };
}

export function prepararPatchDoFollowup(input: {
  enrollment: EnrollmentRow;
  node: FlowNode;
  result: ResultadoAplicavel;
  times: TemposDaMaterializacaoDoFollowup;
}): EnrollmentPatch {
  const { enrollment, node, result, times } = input;
  const patch: EnrollmentPatch = {
    steps_taken: enrollment.steps_taken + 1,
    claimed_until: null,
    updated_at: times.updated_at,
  };

  switch (result.kind) {
    case "advance":
      patch.current_node_id = result.next_node_id;
      patch.status = "active";
      patch.next_eval_at = result.next_eval_at.toISOString();
      break;
    case "wait":
      patch.current_node_id = enrollment.current_node_id;
      patch.status = result.wake_status ?? "active";
      patch.next_eval_at = result.next_eval_at.toISOString();
      break;
    case "recheck":
      patch.current_node_id = enrollment.current_node_id;
      patch.status = "active";
      patch.next_eval_at = result.next_eval_at.toISOString();
      break;
    case "enqueue_turn": {
      patch.current_node_id = enrollment.current_node_id;
      patch.status = result.wake_status;
      const graceMs =
        node.type === "ai_classify" || node.type === "match_reply"
          ? node.config.grace_timeout_ms
          : ACTION_RECHECK_MS;
      const enqueueAt = times.enqueue_at ?? times.updated_at;
      patch.next_eval_at = new Date(new Date(enqueueAt).getTime() + graceMs).toISOString();
      break;
    }
    case "complete":
      patch.current_node_id = enrollment.current_node_id;
      patch.status = "completed";
      patch.next_eval_at = null;
      patch.completed_at = times.completed_at ?? times.updated_at;
      patch.outcome = result.outcome;
      if (result.cancel_reason) patch.cancel_reason = result.cancel_reason;
      break;
  }
  return patch;
}

export function prepararRespostaSalvaDoFollowup(input: {
  node: FlowNode;
  result: ResultadoAplicavel;
  inboundReply?: string | null;
  events?: EnrollmentEventRef[];
}): { save_to: ReplySaveTo; value: string } | null {
  const { node, result } = input;
  const reply = input.inboundReply;
  if (
    result.kind !== "advance" ||
    !reply ||
    node.type !== "match_reply" ||
    !node.config.save_to ||
    (node.config.if_exists ?? "overwrite") === "skip" ||
    ((node.config.if_exists ?? "overwrite") === "confirm" && ehConfirmacao(reply))
  ) {
    return null;
  }

  return { save_to: interpolarDestino(node.config.save_to, input.events ?? []), value: reply };
}

export function prepararMaterializacaoDoFollowup(input: {
  enrollment: EnrollmentRow;
  node: FlowNode;
  result: ResultadoAplicavel;
  times: TemposDaMaterializacaoDoFollowup;
  inboundReply?: string | null;
  events?: EnrollmentEventRef[];
}): MaterializacaoDoFollowup {
  return {
    step: prepararStepDoFollowup(input.enrollment, input.node, input.result),
    patch: prepararPatchDoFollowup(input),
    savedReply: prepararRespostaSalvaDoFollowup(input),
  };
}
