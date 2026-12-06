import type { FlowEdge, FlowNode } from "./graph-schema";
import {
  avaliarMatchReplyInboundExato,
  actionTurnCompleted,
  processNode,
  repeatTakenFromEvents,
  repeatTotalFromEvents,
  rechecksOciososDaAcao,
  resolveWaitPhase,
  turnoDaAcaoDescartado,
  type EnrollmentEventRef,
  type EnrollmentRow,
  type LeadFacts,
  type NodeResult,
} from "./node-handlers";
import { prepararMaterializacaoDoFollowup, type MaterializacaoDoFollowup } from "./materializacao";
import type { TelegramBatchResponseAction } from "./telegram-batch-response-plan";
import type { TelegramInboundReplyEvidence } from "./telegram-match-reply-loader";

export interface TelegramContinuationCandidate {
  enrollment: EnrollmentRow;
  node: Extract<FlowNode, { type: "match_reply" }>;
  nodes: FlowNode[];
  edges: FlowEdge[];
  lead: LeadFacts;
  events: EnrollmentEventRef[];
}

export interface TelegramContinuationMetadata {
  path: FlowNode[];
  effects: FlowNode[];
  effect_descriptors: TelegramContinuationEffectDescriptor[];
  stopping_node: FlowNode | null;
  reason: string | null;
  blocked_descriptor: {
    node_id: string;
    node_type: string;
    config: unknown;
    capability: string;
  } | null;
}

export interface TelegramContinuationEffectDescriptor {
  enrollment_id: string;
  step_index: number;
  node_id: string;
  node_type: string;
  config: unknown;
  idempotency_key: string | null;
  event_type: string | null;
  payload: Record<string, unknown> | null;
}

export interface TelegramContinuationStep {
  node: FlowNode;
  result: NodeResult;
  /** null somente quando o resultado canônico não é aplicável pelo contrato de materialização. */
  materialization: MaterializacaoDoFollowup | null;
}

export interface TelegramFollowupContinuationEvaluation {
  action: TelegramBatchResponseAction;
  metadata: TelegramContinuationMetadata;
  /** Todos os passos em ordem, inclusive o `match_reply` que o inbound acordou. */
  steps: TelegramContinuationStep[];
  inbound_message_id: string;
  /** O resultado inclui a checagem canônica do texto e do estado atual da espera. */
  eligible: boolean;
}

const LIMITE_DE_PASSOS = 500;

function actionIncompativel(
  enrollmentId: string,
  stepIndex: number,
  label: string,
  reason: string,
  path: FlowNode[],
  effects: FlowNode[],
  stoppingNode: FlowNode | null,
  steps: TelegramContinuationStep[] = [],
  inboundMessageId = "",
  eligible = true,
): TelegramFollowupContinuationEvaluation {
  const blockedDescriptor = stoppingNode
    ? {
        node_id: stoppingNode.id,
        node_type: stoppingNode.type,
        config: stoppingNode.config,
        capability: reason,
      }
    : null;
  return {
    action: {
      enrollment_id: enrollmentId,
      step_index: stepIndex,
      label,
      kind: "incompatible",
      reason,
    },
    metadata: {
      path,
      effects,
      effect_descriptors: descreverEfeitos(enrollmentId, steps, effects),
      stopping_node: stoppingNode,
      reason,
      blocked_descriptor: blockedDescriptor,
    },
    steps,
    inbound_message_id: inboundMessageId,
    eligible,
  };
}

function descreverEfeitos(
  enrollmentId: string,
  steps: readonly TelegramContinuationStep[],
  effects: readonly FlowNode[],
): TelegramContinuationEffectDescriptor[] {
  const effectIds = new Set(effects.map((node) => node.id));
  return steps.flatMap(({ node, materialization }, stepIndex) => {
    if (!effectIds.has(node.id)) return [];
    return [
      {
        enrollment_id: enrollmentId,
        step_index: stepIndex,
        node_id: node.id,
        node_type: node.type,
        config: node.config,
        idempotency_key: materialization?.step.idempotency_key ?? null,
        event_type: materialization?.step.event_type ?? null,
        payload: materialization?.step.payload ?? null,
      },
    ];
  });
}

function camposAlteradosPorEfeito(effects: readonly FlowNode[]): Set<string> {
  const fields = new Set<string>();
  for (const effect of effects) {
    if (effect.type === "move_lead") {
      fields.add("lead_stage");
      fields.add("lost_reason");
    }
    if (effect.type === "edit_lead_tag") fields.add("tag");
    if (effect.type === "internal_task") fields.add("task_status");
  }
  return fields;
}

function conditionDependsOnEffect(
  node: Extract<FlowNode, { type: "condition" }>,
  effects: readonly FlowNode[],
): boolean {
  const changed = camposAlteradosPorEfeito(effects);
  return node.config.checks.some((check) => changed.has(check.field));
}

function isPlaceholderText(value: string): boolean {
  return /\{\{[^{}]+\}\}/.test(value);
}

function actionDescriptor(
  node: Extract<FlowNode, { type: "action" }>,
  enrollmentId: string,
  stepIndex: number,
  path: FlowNode[],
  effects: FlowNode[],
  steps: TelegramContinuationStep[],
  inboundMessageId: string,
): TelegramFollowupContinuationEvaluation {
  const metadata: TelegramContinuationMetadata = {
    path,
    effects,
    effect_descriptors: descreverEfeitos(enrollmentId, steps, effects),
    stopping_node: node,
    reason: null,
    blocked_descriptor: null,
  };
  if (effects.length > 0) {
    return actionIncompativel(
      enrollmentId,
      stepIndex,
      node.label,
      "preceding_effects_not_representable",
      path,
      effects,
      node,
      steps,
      inboundMessageId,
    );
  }
  if (node.config.mode === "text") {
    if (
      node.config.media_url ||
      (node.config.variacoes?.length ?? 0) > 0 ||
      isPlaceholderText(node.config.body)
    ) {
      const reason = node.config.media_url
        ? "text_media_or_caption_not_representable"
        : (node.config.variacoes?.length ?? 0) > 0
          ? "text_rotation_not_representable"
          : "text_interpolation_not_representable";
      return actionIncompativel(
        enrollmentId,
        stepIndex,
        node.label,
        reason,
        path,
        effects,
        node,
        steps,
        inboundMessageId,
      );
    }
    return {
      action: {
        enrollment_id: enrollmentId,
        step_index: stepIndex,
        label: node.label,
        kind: "fixed_text",
        text: node.config.body,
      },
      metadata,
      steps,
      inbound_message_id: inboundMessageId,
      eligible: true,
    };
  }
  if (node.config.mode === "ai_message") {
    if (isPlaceholderText(node.config.prompt_hint)) {
      return actionIncompativel(
        enrollmentId,
        stepIndex,
        node.label,
        "ai_prompt_interpolation_not_representable",
        path,
        effects,
        node,
        steps,
        inboundMessageId,
      );
    }
    if (node.config.fallback_template_id) {
      return actionIncompativel(
        enrollmentId,
        stepIndex,
        node.label,
        "ai_fallback_template_not_representable",
        path,
        effects,
        node,
        steps,
        inboundMessageId,
      );
    }
    return {
      action: {
        enrollment_id: enrollmentId,
        step_index: stepIndex,
        label: node.label,
        kind: "ai_guidance",
        instruction: node.config.prompt_hint,
      },
      metadata,
      steps,
      inbound_message_id: inboundMessageId,
      eligible: true,
    };
  }
  return actionIncompativel(
    enrollmentId,
    stepIndex,
    node.label,
    "template_action_not_representable",
    path,
    effects,
    node,
    steps,
    inboundMessageId,
  );
}

/**
 * Percorre a continuação que o inbound de Telegram acordou, reutilizando
 * `processNode` para cada decisão imediata. Não executa nem materializa efeitos:
 * preserva nós e configurações no metadata para o chamador decidir o lote.
 */
export function avaliarContinuacaoFollowupTelegram(input: {
  candidate: TelegramContinuationCandidate;
  /** Coorte de contatos autorizada pelo loader, incluindo contatos mesclados. */
  allowed_contact_ids: readonly string[];
  inbound: TelegramInboundReplyEvidence;
  clock: () => Date;
}): TelegramFollowupContinuationEvaluation {
  const { candidate } = input;
  const nodes = candidate.nodes;
  const now = input.clock();
  const stableClock = () => now;
  const enrollmentId = candidate.enrollment.id;
  const emptyPath: FlowNode[] = [];
  if (
    candidate.node.id !== candidate.enrollment.current_node_id ||
    candidate.node.type !== "match_reply" ||
    nodes.find((node) => node.id === candidate.node.id) !== candidate.node
  ) {
    return actionIncompativel(
      enrollmentId,
      0,
      candidate.node.label,
      "candidate_snapshot_mismatch",
      emptyPath,
      [],
      candidate.node,
      [],
      input.inbound.message_id,
      false,
    );
  }
  if (
    input.inbound.organization_id !== candidate.enrollment.organization_id ||
    !input.allowed_contact_ids.includes(input.inbound.contact_id) ||
    !input.allowed_contact_ids.includes(candidate.enrollment.contact_id)
  ) {
    return actionIncompativel(
      enrollmentId,
      0,
      candidate.node.label,
      "inbound_scope_mismatch",
      emptyPath,
      [],
      candidate.node,
      [],
      input.inbound.message_id,
      false,
    );
  }
  const initial = avaliarMatchReplyInboundExato({
    node: candidate.node,
    edges: candidate.edges,
    enrollment: candidate.enrollment,
    lead: candidate.lead,
    clock: stableClock,
    inbound: input.inbound,
  });
  if (!initial.eligible || initial.match_reply !== "turn" || initial.result.kind !== "advance") {
    return actionIncompativel(
      enrollmentId,
      0,
      candidate.node.label,
      initial.eligible ? "inbound_did_not_route_to_turn" : initial.reason,
      [],
      [],
      candidate.node,
      [],
      input.inbound.message_id,
      false,
    );
  }

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const path: FlowNode[] = [];
  const effects: FlowNode[] = [];
  const steps: TelegramContinuationStep[] = [];
  const simulatedEvents = [...candidate.events];
  let lead = { ...candidate.lead, custom_fields: { ...candidate.lead.custom_fields } };
  const inboundMessageId = input.inbound.message_id;
  const materialize = (
    node: FlowNode,
    result: NodeResult,
    enrollmentForStep: EnrollmentRow,
  ): MaterializacaoDoFollowup | null => {
    const applicable = ["advance", "wait", "enqueue_turn", "recheck", "complete"].includes(
      result.kind,
    );
    const materialization = applicable
      ? prepararMaterializacaoDoFollowup({
          enrollment: enrollmentForStep,
          node,
          result: result as Extract<
            NodeResult,
            { kind: "advance" | "wait" | "enqueue_turn" | "recheck" | "complete" }
          >,
          times: { updated_at: now.toISOString() },
          inboundReply: node.type === "match_reply" ? input.inbound.text.trim() || null : null,
          events: candidate.events,
        })
      : null;
    steps.push({ node, result, materialization });
    if (materialization) {
      simulatedEvents.push({
        node_id: materialization.step.node_id,
        idempotency_key: materialization.step.idempotency_key,
        event_type: materialization.step.event_type,
        payload: materialization.step.payload,
      });
    }
    return materialization;
  };
  const initialMaterialization = materialize(candidate.node, initial.result, candidate.enrollment);
  if (initialMaterialization?.savedReply) {
    const { save_to: saveTo, value } = initialMaterialization.savedReply;
    if (saveTo.kind === "contact_name") lead = { ...lead, contact_name: value };
    else lead = { ...lead, custom_fields: { ...lead.custom_fields, [saveTo.key]: value } };
  }
  let nextId = initial.result.next_node_id;
  let enrollment = {
    ...candidate.enrollment,
    current_node_id: nextId,
    steps_taken: candidate.enrollment.steps_taken + 1,
  };
  lead = { ...lead, steps_taken: candidate.lead.steps_taken + 1 };

  for (let iteration = 0; iteration < LIMITE_DE_PASSOS; iteration++) {
    const node = byId.get(nextId);
    if (!node) {
      return actionIncompativel(
        enrollmentId,
        iteration,
        path.at(-1)?.label ?? candidate.node.label,
        "continuation_node_missing",
        path,
        effects,
        null,
        steps,
        inboundMessageId,
      );
    }
    path.push(node);

    if (node.type === "action") {
      const proximo = candidate.edges.find(
        (edge) => edge.source === node.id && edge.condition.type === "always",
      );
      const nextNode = proximo ? (byId.get(proximo.target) ?? null) : null;
      const result = processNode({
        node,
        edges: candidate.edges,
        enrollment,
        lead,
        clock: stableClock,
        actionEnqueued:
          resolveWaitPhase(simulatedEvents, node.id, enrollment.steps_taken) &&
          !turnoDaAcaoDescartado(simulatedEvents, node.id),
        actionRecheckCount: rechecksOciososDaAcao(simulatedEvents, node.id),
        actionCompleted: actionTurnCompleted(simulatedEvents, node.id),
        proximo: nextNode,
      });
      materialize(node, result, enrollment);
      if (result.kind === "advance") {
        nextId = result.next_node_id;
        enrollment = {
          ...enrollment,
          current_node_id: nextId,
          steps_taken: enrollment.steps_taken + 1,
        };
        lead = { ...lead, steps_taken: lead.steps_taken + 1 };
        continue;
      }
      if (result.kind !== "enqueue_turn") {
        return actionIncompativel(
          enrollmentId,
          iteration,
          node.label,
          `action_result_${result.kind}`,
          path,
          effects,
          node,
          steps,
          inboundMessageId,
        );
      }
      return actionDescriptor(
        node,
        enrollmentId,
        steps.length - 1,
        path,
        effects,
        steps,
        inboundMessageId,
      );
    }

    if (node.type === "wait" || node.type === "ai_classify" || node.type === "match_reply") {
      const wakeKey = `${node.id}:${enrollment.steps_taken}:wake`;
      const wokeEarly = simulatedEvents.some((event) => event.idempotency_key === wakeKey);
      const result = processNode({
        node,
        edges: candidate.edges,
        enrollment,
        lead,
        clock: stableClock,
        waitElapsed: resolveWaitPhase(simulatedEvents, node.id, enrollment.steps_taken),
        wokeEarly,
      });
      materialize(node, result, enrollment);
      if (node.type === "wait" && result.kind === "wait" && effects.length === 0) {
        return {
          action: {
            enrollment_id: enrollmentId,
            step_index: steps.length - 1,
            label: node.label,
            kind: "no_outbound",
          },
          metadata: {
            path,
            effects,
            effect_descriptors: descreverEfeitos(enrollmentId, steps, effects),
            stopping_node: node,
            reason: null,
            blocked_descriptor: null,
          },
          steps,
          inbound_message_id: inboundMessageId,
          eligible: true,
        };
      }
      if (node.type === "wait" && result.kind === "advance") {
        nextId = result.next_node_id;
        enrollment = {
          ...enrollment,
          current_node_id: nextId,
          steps_taken: enrollment.steps_taken + 1,
        };
        lead = { ...lead, steps_taken: lead.steps_taken + 1 };
        continue;
      }
      return actionIncompativel(
        enrollmentId,
        iteration,
        node.label,
        `continuation_requires_${node.type}`,
        path,
        effects,
        node,
        steps,
        inboundMessageId,
      );
    }
    if (node.type === "skill" || node.type === "collect") {
      const result = processNode({
        node,
        edges: candidate.edges,
        enrollment,
        lead,
        clock: stableClock,
      });
      materialize(node, result, enrollment);
      return actionIncompativel(
        enrollmentId,
        iteration,
        node.label,
        `continuation_context_${node.type}_not_representable`,
        path,
        effects,
        node,
        steps,
        inboundMessageId,
      );
    }
    if (node.type === "condition" && conditionDependsOnEffect(node, effects)) {
      return actionIncompativel(
        enrollmentId,
        iteration,
        node.label,
        "condition_reads_state_changed_by_prior_effect",
        path,
        effects,
        node,
        steps,
        inboundMessageId,
      );
    }
    if (node.type === "end") {
      const finish = node.config.ao_finalizar;
      if (finish && finish.tipo !== "nada") {
        return actionIncompativel(
          enrollmentId,
          iteration,
          node.label,
          "end_finish_not_representable",
          path,
          effects,
          node,
          steps,
          inboundMessageId,
        );
      }
      if (effects.length > 0) {
        const result = processNode({
          node,
          edges: candidate.edges,
          enrollment,
          lead,
          clock: stableClock,
        });
        materialize(node, result, enrollment);
        return actionIncompativel(
          enrollmentId,
          iteration,
          node.label,
          "preceding_effects_not_representable",
          path,
          effects,
          node,
          steps,
          inboundMessageId,
        );
      }
      const result = processNode({
        node,
        edges: candidate.edges,
        enrollment,
        lead,
        clock: stableClock,
      });
      materialize(node, result, enrollment);
      return {
        action: {
          enrollment_id: enrollmentId,
          step_index: steps.length - 1,
          label: node.label,
          kind: "no_outbound",
        },
        metadata: {
          path,
          effects,
          effect_descriptors: descreverEfeitos(enrollmentId, steps, effects),
          stopping_node: node,
          reason: null,
          blocked_descriptor: null,
        },
        steps,
        inbound_message_id: inboundMessageId,
        eligible: true,
      };
    }

    if (
      node.type === "internal_task" ||
      node.type === "move_lead" ||
      node.type === "edit_lead_tag"
    ) {
      effects.push(node);
    }

    const result = processNode({
      node,
      edges: candidate.edges,
      enrollment,
      lead,
      clock: stableClock,
      lastInboundBody: input.inbound.text,
      repeatTaken:
        node.type === "repeat" ? repeatTakenFromEvents(simulatedEvents, node.id) : undefined,
      repeatTotal:
        node.type === "repeat" ? repeatTotalFromEvents(simulatedEvents, node.id) : undefined,
    });
    materialize(node, result, enrollment);
    if (result.kind === "advance") {
      nextId = result.next_node_id;
      enrollment = {
        ...enrollment,
        current_node_id: nextId,
        steps_taken: enrollment.steps_taken + 1,
      };
      lead = { ...lead, steps_taken: lead.steps_taken + 1 };
      continue;
    }
    return actionIncompativel(
      enrollmentId,
      iteration,
      node.label,
      `continuation_result_${result.kind}`,
      path,
      effects,
      node,
      steps,
      inboundMessageId,
    );
  }

  return actionIncompativel(
    enrollmentId,
    LIMITE_DE_PASSOS,
    path.at(-1)?.label ?? candidate.node.label,
    "continuation_step_limit",
    path,
    effects,
    path.at(-1) ?? null,
    steps,
    inboundMessageId,
  );
}
