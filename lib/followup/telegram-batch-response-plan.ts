/**
 * Planeja a saída visível de um lote de follow-ups depois de avaliar cada fluxo.
 *
 * O plano é puro: não avança enrollments, não cria jobs, não chama IA e não envia
 * mensagens. O executor claim-fenced deve persistir a decisão e a outbox antes
 * de consumir este plano. Nunca descarte uma ação para fazer um lote parecer
 * compatível; ações que não possam virar a mesma resposta resultam em
 * `needs_clarification`, mantendo todos os candidatos reservados.
 */

export type TelegramBatchResponseAction =
  | {
      enrollment_id: string;
      step_index: number;
      label: string;
      kind: "fixed_text";
      text: string;
    }
  | {
      enrollment_id: string;
      step_index: number;
      label: string;
      kind: "ai_guidance";
      instruction: string;
    }
  | {
      enrollment_id: string;
      step_index: number;
      label: string;
      kind: "no_outbound";
    }
  | {
      enrollment_id: string;
      step_index: number;
      label: string;
      kind: "incompatible";
      reason: string;
    };

export type TelegramBatchResponsePlan =
  | {
      kind: "single_response";
      enrollment_ids: string[];
      response: TelegramBatchSingleResponse;
      source_actions: TelegramBatchResponseSourceAction[];
    }
  | {
      kind: "no_outbound";
      enrollment_ids: string[];
      source_actions: TelegramBatchResponseSourceAction[];
    }
  | {
      kind: "needs_clarification";
      enrollment_ids: string[];
      candidate_labels: string[];
      reasons: string[];
      source_actions: TelegramBatchResponseSourceAction[];
    };

export type TelegramBatchSingleResponse =
  { kind: "fixed_text"; text: string } | { kind: "ai_guidance"; prompt_hints: string[] };

export type TelegramBatchResponseSourceAction =
  | {
      enrollment_id: string;
      step_index: number;
      label: string;
      kind: "fixed_text";
      content: string;
    }
  | {
      enrollment_id: string;
      step_index: number;
      label: string;
      kind: "ai_guidance";
      content: string;
    }
  | { enrollment_id: string; step_index: number; label: string; kind: "no_outbound" }
  | {
      enrollment_id: string;
      step_index: number;
      label: string;
      kind: "incompatible";
      reason: string;
    };

function validarIdsSelecionados(ids: readonly string[]): string[] {
  if (
    ids.length === 0 ||
    ids.some((id) => typeof id !== "string" || id.trim().length === 0) ||
    new Set(ids).size !== ids.length
  ) {
    throw new Error("telegram_batch_response_selected_enrollments_invalid");
  }
  return [...ids];
}

function validarAcoes(
  selectedIds: readonly string[],
  actions: readonly TelegramBatchResponseAction[],
): void {
  const selected = new Set(selectedIds);
  const seen = new Set<string>();
  const hasActionByEnrollment = new Set<string>();

  for (const action of actions) {
    if (
      !selected.has(action.enrollment_id) ||
      !Number.isSafeInteger(action.step_index) ||
      action.step_index < 0 ||
      typeof action.label !== "string" ||
      action.label.trim().length === 0
    ) {
      throw new Error("telegram_batch_response_action_scope_invalid");
    }
    const key = JSON.stringify([action.enrollment_id, action.step_index]);
    if (seen.has(key)) throw new Error("telegram_batch_response_action_duplicate");
    seen.add(key);

    if (action.kind === "fixed_text") {
      if (typeof action.text !== "string" || action.text.trim().length === 0) {
        throw new Error("telegram_batch_response_fixed_text_invalid");
      }
    } else if (action.kind === "ai_guidance") {
      if (typeof action.instruction !== "string" || action.instruction.trim().length === 0) {
        throw new Error("telegram_batch_response_ai_guidance_invalid");
      }
    } else if (action.kind === "incompatible") {
      if (typeof action.reason !== "string" || action.reason.trim().length === 0) {
        throw new Error("telegram_batch_response_incompatibility_reason_invalid");
      }
    } else if (action.kind !== "no_outbound") {
      throw new Error("telegram_batch_response_action_kind_invalid");
    }

    hasActionByEnrollment.add(action.enrollment_id);
  }

  for (const id of selectedIds) {
    if (!hasActionByEnrollment.has(id)) {
      throw new Error("telegram_batch_response_action_coverage_incomplete");
    }
  }
}

function rotulosDosCandidatos(
  enrollmentIds: readonly string[],
  actions: readonly TelegramBatchResponseAction[],
): string[] {
  const labels = enrollmentIds.map((id) => {
    const first = actions.find((action) => action.enrollment_id === id);
    if (!first) throw new Error("telegram_batch_response_action_coverage_incomplete");
    return first.label.trim();
  });
  const totals = new Map<string, number>();
  for (const label of labels) totals.set(label, (totals.get(label) ?? 0) + 1);
  const occurrences = new Map<string, number>();
  return labels.map((label) => {
    if ((totals.get(label) ?? 0) < 2) return label;
    const occurrence = (occurrences.get(label) ?? 0) + 1;
    occurrences.set(label, occurrence);
    return `${label} (${occurrence})`;
  });
}

/**
 * Produz uma resposta fixa determinística ou um conjunto de orientações para IA.
 *
 * `fixed_text` e `ai_guidance` não se misturam: texto fixo precisa ser enviado
 * byte a byte e não pode depender de uma geração que o reescreva. Templates não
 * renderizados, mídia, envio externo ou qualquer saída que exija outra forma de
 * entrega devem chegar como `incompatible`; nenhum conteúdo desse lote é
 * avançado até haver esclarecimento explícito.
 */
export function planejarRespostaBatchTelegram(input: {
  selected_enrollment_ids: readonly string[];
  actions: readonly TelegramBatchResponseAction[];
}): TelegramBatchResponsePlan {
  const enrollmentIds = validarIdsSelecionados(input.selected_enrollment_ids);
  validarAcoes(enrollmentIds, input.actions);

  const order = new Map(enrollmentIds.map((id, index) => [id, index]));
  const actions = [...input.actions].sort((a, b) => {
    const byEnrollment = order.get(a.enrollment_id)! - order.get(b.enrollment_id)!;
    return byEnrollment || a.step_index - b.step_index;
  });
  const sourceActions: TelegramBatchResponseSourceAction[] = actions.map((action) => {
    const base = {
      enrollment_id: action.enrollment_id,
      step_index: action.step_index,
      label: action.label.trim(),
    };
    if (action.kind === "fixed_text") return { ...base, kind: action.kind, content: action.text };
    if (action.kind === "ai_guidance")
      return { ...base, kind: action.kind, content: action.instruction };
    if (action.kind === "incompatible")
      return { ...base, kind: action.kind, reason: action.reason.trim() };
    return { ...base, kind: action.kind };
  });

  const incompatibilities = actions.filter(
    (action): action is Extract<TelegramBatchResponseAction, { kind: "incompatible" }> =>
      action.kind === "incompatible",
  );
  if (incompatibilities.length > 0) {
    return {
      kind: "needs_clarification",
      enrollment_ids: enrollmentIds,
      candidate_labels: rotulosDosCandidatos(enrollmentIds, actions),
      reasons: [...new Set(incompatibilities.map((action) => action.reason.trim()))],
      source_actions: sourceActions,
    };
  }

  const outbound = actions.filter(
    (
      action,
    ): action is Extract<TelegramBatchResponseAction, { kind: "fixed_text" | "ai_guidance" }> =>
      action.kind === "fixed_text" || action.kind === "ai_guidance",
  );
  if (outbound.length === 0) {
    return { kind: "no_outbound", enrollment_ids: enrollmentIds, source_actions: sourceActions };
  }

  const fixedTextActions = outbound.filter(
    (action): action is Extract<TelegramBatchResponseAction, { kind: "fixed_text" }> =>
      action.kind === "fixed_text",
  );
  const aiGuidanceActions = outbound.filter(
    (action): action is Extract<TelegramBatchResponseAction, { kind: "ai_guidance" }> =>
      action.kind === "ai_guidance",
  );
  if (fixedTextActions.length > 0 && aiGuidanceActions.length > 0) {
    return {
      kind: "needs_clarification",
      enrollment_ids: enrollmentIds,
      candidate_labels: rotulosDosCandidatos(enrollmentIds, actions),
      reasons: ["fixed_text_and_ai_guidance_require_different_delivery_modes"],
      source_actions: sourceActions,
    };
  }

  const response: TelegramBatchSingleResponse =
    fixedTextActions.length > 0
      ? {
          kind: "fixed_text",
          text: fixedTextActions.map((action) => action.text).join("\n\n"),
        }
      : {
          kind: "ai_guidance",
          prompt_hints: aiGuidanceActions.map(
            (action) =>
              `Follow-up “${action.label}”: incorpore esta orientação à resposta única: ${action.instruction}`,
          ),
        };

  return {
    kind: "single_response",
    enrollment_ids: enrollmentIds,
    response,
    source_actions: sourceActions,
  };
}
