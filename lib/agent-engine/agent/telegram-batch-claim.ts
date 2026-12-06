import { z } from "zod";

const uuidSchema = z.string().uuid();
const sourceActionBase = {
  enrollment_id: uuidSchema,
  step_index: z.number().int().nonnegative(),
  label: z.string().min(1),
};
const sourceActionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...sourceActionBase,
      kind: z.literal("fixed_text"),
      content: z.string().min(1).max(4096),
    })
    .strict(),
  z
    .object({
      ...sourceActionBase,
      kind: z.literal("ai_guidance"),
      content: z.string().min(1).max(4096),
    })
    .strict(),
  z
    .object({
      ...sourceActionBase,
      kind: z.literal("no_outbound"),
    })
    .strict(),
]);
const responseSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fixed_text"), text: z.string().min(1).max(4096) }).strict(),
  z
    .object({
      kind: z.literal("ai_guidance"),
      prompt_hints: z.array(z.string().min(1).max(1000)).min(1).max(100),
    })
    .strict(),
]);
const responsePlanSchema = z
  .object({
    kind: z.literal("single_response"),
    enrollment_ids: z.array(uuidSchema).min(1).max(100),
    response: responseSchema,
    source_actions: z.array(sourceActionSchema).min(1).max(500),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const sorted = [...plan.enrollment_ids].sort();
    if (
      new Set(plan.enrollment_ids).size !== plan.enrollment_ids.length ||
      plan.enrollment_ids.some((id, i) => id !== sorted[i])
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_enrollment_ids_not_canonical",
      });
    }
    const selected = new Set(plan.enrollment_ids);
    if (plan.source_actions.some((action) => !selected.has(action.enrollment_id))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_action_outside_enrollment_set",
      });
    }
    const actionKeys = new Set<string>();
    const actionEnrollments = new Set<string>();
    for (const action of plan.source_actions) {
      const key = `${action.enrollment_id}:${action.step_index}`;
      if (actionKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "telegram_batch_action_key_duplicated",
        });
      }
      actionKeys.add(key);
      actionEnrollments.add(action.enrollment_id);
    }
    if (
      actionEnrollments.size !== plan.enrollment_ids.length ||
      plan.enrollment_ids.some((id) => !actionEnrollments.has(id))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_source_action_enrollment_coverage_mismatch",
      });
    }
    const enrollmentOrder = new Map(plan.enrollment_ids.map((id, index) => [id, index]));
    const orderedActions = [...plan.source_actions].sort((a, b) => {
      const byEnrollment =
        enrollmentOrder.get(a.enrollment_id)! - enrollmentOrder.get(b.enrollment_id)!;
      return byEnrollment || a.step_index - b.step_index;
    });
    if (orderedActions.some((action, index) => action !== plan.source_actions[index])) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_actions_not_canonical",
      });
    }
    const fixed = plan.source_actions.filter((action) => action.kind === "fixed_text");
    const guided = plan.source_actions.filter((action) => action.kind === "ai_guidance");
    if (
      plan.response.kind === "fixed_text" &&
      plan.response.text !== fixed.map((action) => action.content).join("\n\n")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_fixed_response_source_mismatch",
      });
    }
    if (
      plan.response.kind === "ai_guidance" &&
      JSON.stringify(plan.response.prompt_hints) !==
        JSON.stringify(
          guided.map(
            (action) =>
              `Follow-up “${action.label}”: incorpore esta orientação à resposta única: ${action.content}`,
          ),
        )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_ai_hints_source_mismatch",
      });
    }
  });
const payloadSchema = z
  .object({
    inbound_message_id: uuidSchema,
    followup_enrollment_ids: z.array(uuidSchema).min(1).max(100),
    response_policy: z.enum(["all_recognized", "clarify_ambiguous", "one_at_a_time"]),
    response_resolution: z.enum(["all_explicit", "subset_explicit", "clarification_answer"]),
    policy_version: z.number().int().positive(),
    followup_batch_response: responsePlanSchema,
  })
  .strict()
  .superRefine((payload, ctx) => {
    const ids = payload.followup_enrollment_ids;
    const sorted = [...ids].sort();
    if (new Set(ids).size !== ids.length || ids.some((id, i) => id !== sorted[i])) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_job_enrollment_ids_not_canonical",
      });
    }
    if (payload.followup_batch_response.enrollment_ids.join("\0") !== ids.join("\0")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_response_enrollment_ids_mismatch",
      });
    }
    if (
      payload.followup_batch_response.response.kind === "fixed_text" &&
      payload.followup_batch_response.source_actions.some((action) => action.kind === "ai_guidance")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_fixed_response_has_ai_action",
      });
    }
    if (
      payload.followup_batch_response.response.kind === "ai_guidance" &&
      payload.followup_batch_response.source_actions.some((action) => action.kind === "fixed_text")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_ai_response_has_fixed_action",
      });
    }
    if (
      (payload.response_policy === "one_at_a_time" && ids.length !== 1) ||
      (payload.response_resolution === "subset_explicit" &&
        payload.response_policy !== "clarify_ambiguous") ||
      (payload.response_resolution === "clarification_answer" &&
        payload.response_policy !== "clarify_ambiguous" &&
        payload.response_policy !== "one_at_a_time")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "telegram_batch_policy_resolution_mismatch",
      });
    }
  });

const claimSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("claimed"),
    receipt_id: uuidSchema,
    delivery_claim_token: uuidSchema,
    intent_payload: payloadSchema,
  }),
  z.object({
    status: z.literal("busy"),
    receipt_id: uuidSchema,
    retry_at: z.string().datetime({ offset: true }),
  }),
  z.object({ status: z.literal("parent_waiting"), receipt_id: uuidSchema }),
  z.object({ status: z.literal("settled"), receipt_id: uuidSchema }),
  z.object({ status: z.literal("ambiguous"), receipt_id: uuidSchema }),
  z.object({ status: z.literal("cancelled"), receipt_id: uuidSchema }),
  z.object({ status: z.literal("failed"), receipt_id: uuidSchema }),
  z.object({ status: z.literal("no_outbound"), receipt_id: uuidSchema }),
]);

export type TelegramBatchClaimDecision =
  | {
      kind: "deliver";
      receiptId: string;
      deliveryClaimToken: string;
      intentPayload: Record<string, unknown>;
    }
  | {
      kind: "defer";
      receiptId: string;
      reason: "telegram_parent_waiting" | "telegram_delivery_busy";
      runAfter: Date;
    }
  | {
      kind: "terminal";
      receiptId: string;
      status: "settled" | "ambiguous" | "cancelled" | "failed" | "no_outbound";
    };

/** Valida o retorno da RPC e impede que qualquer status não-claimed envie. */
export function decideTelegramBatchClaim(
  value: unknown,
  now: Date = new Date(),
): TelegramBatchClaimDecision {
  if (!Number.isFinite(now.getTime())) throw new Error("telegram_batch_claim_clock_invalid");
  const claim = claimSchema.parse(value);
  if (claim.status === "claimed") {
    return {
      kind: "deliver",
      receiptId: claim.receipt_id,
      deliveryClaimToken: claim.delivery_claim_token,
      intentPayload: claim.intent_payload,
    };
  }
  if (claim.status === "busy") {
    const runAfter = new Date(claim.retry_at);
    if (!Number.isFinite(runAfter.getTime()) || runAfter.getTime() <= now.getTime()) {
      throw new Error("telegram_batch_claim_retry_at_invalid");
    }
    return {
      kind: "defer",
      receiptId: claim.receipt_id,
      reason: "telegram_delivery_busy",
      runAfter,
    };
  }
  if (claim.status === "parent_waiting") {
    return {
      kind: "defer",
      receiptId: claim.receipt_id,
      reason: "telegram_parent_waiting",
      runAfter: new Date(now.getTime() + 5_000),
    };
  }
  return { kind: "terminal", receiptId: claim.receipt_id, status: claim.status };
}
