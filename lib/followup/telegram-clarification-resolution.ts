import type { TelegramFollowupResponsePolicy } from "./telegram-response-policy";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type ClarificationInterpretation =
  | { kind: "explicit_selection"; enrollment_ids: string[] }
  | { kind: "ambiguous"; reason: string }
  | { kind: "cancel" };

export type TelegramFollowupClarificationResolution =
  | {
      kind: "resolved";
      enrollment_ids: string[];
      response_resolution: "clarification_answer";
      policy_version: number;
    }
  | {
      kind: "needs_clarification";
      reason:
        | "ambiguous"
        | "invalid_interpretation"
        | "selection_empty"
        | "selection_not_unique"
        | "selection_outside_snapshot";
    }
  | { kind: "cancelled"; policy_version: number }
  | { kind: "stale"; reason: "not_pending" | "expired" };

export interface PendingTelegramFollowupClarification {
  status: string;
  response_policy: TelegramFollowupResponsePolicy;
  policy_version: number;
  candidate_enrollment_ids: readonly string[];
  expires_at: string;
}

function parseInterpretation(value: unknown): ClarificationInterpretation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.kind === "cancel" && Object.keys(record).length === 1) {
    return { kind: "cancel" };
  }
  if (
    record.kind === "ambiguous" &&
    Object.keys(record).length === 2 &&
    typeof record.reason === "string" &&
    record.reason.trim().length > 0
  ) {
    return { kind: "ambiguous", reason: record.reason };
  }
  if (
    record.kind === "explicit_selection" &&
    Object.keys(record).length === 2 &&
    Array.isArray(record.enrollment_ids) &&
    record.enrollment_ids.every((id) => typeof id === "string")
  ) {
    return { kind: "explicit_selection", enrollment_ids: record.enrollment_ids as string[] };
  }
  return null;
}

function validarClarificacaoPendente(
  pending: PendingTelegramFollowupClarification,
  now: Date,
): "not_pending" | "expired" | null {
  if (
    pending.status !== "pending" ||
    pending.response_policy !== "clarify_ambiguous" ||
    !Number.isSafeInteger(pending.policy_version) ||
    pending.policy_version < 1 ||
    !Array.isArray(pending.candidate_enrollment_ids) ||
    pending.candidate_enrollment_ids.length < 2 ||
    pending.candidate_enrollment_ids.length > 30 ||
    pending.candidate_enrollment_ids.some((id) => !UUID.test(id)) ||
    new Set(pending.candidate_enrollment_ids).size !== pending.candidate_enrollment_ids.length
  ) {
    return "not_pending";
  }
  const expiresAt = Date.parse(pending.expires_at);
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(expiresAt)) return "not_pending";
  if (expiresAt <= now.getTime()) return "expired";
  return null;
}

/**
 * Valida uma interpretação estruturada contra o snapshot durável da pergunta.
 * Não interpreta linguagem natural, lê o banco, grava decisão nem envia resposta.
 */
export function resolverClarificacaoTelegram(input: {
  pending: PendingTelegramFollowupClarification;
  interpretation: unknown;
  now: Date;
}): TelegramFollowupClarificationResolution {
  const staleReason = validarClarificacaoPendente(input.pending, input.now);
  if (staleReason) return { kind: "stale", reason: staleReason };

  const interpretation = parseInterpretation(input.interpretation);
  if (!interpretation) return { kind: "needs_clarification", reason: "invalid_interpretation" };
  if (interpretation.kind === "cancel") {
    return { kind: "cancelled", policy_version: input.pending.policy_version };
  }
  if (interpretation.kind === "ambiguous") {
    return { kind: "needs_clarification", reason: "ambiguous" };
  }

  const selected = interpretation.enrollment_ids;
  if (selected.length === 0) return { kind: "needs_clarification", reason: "selection_empty" };
  if (new Set(selected).size !== selected.length) {
    return { kind: "needs_clarification", reason: "selection_not_unique" };
  }
  const candidates = new Set(input.pending.candidate_enrollment_ids);
  if (selected.some((id) => !UUID.test(id) || !candidates.has(id))) {
    return { kind: "needs_clarification", reason: "selection_outside_snapshot" };
  }

  return {
    kind: "resolved",
    enrollment_ids: [...selected].sort(),
    response_resolution: "clarification_answer",
    policy_version: input.pending.policy_version,
  };
}
