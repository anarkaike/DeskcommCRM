import { describe, expect, it } from "vitest";

import { resolverClarificacaoTelegram } from "@/lib/followup/telegram-clarification-resolution";

const candidates = [
  "a3a136c8-70e7-4649-b1e5-4497a9b4ab3a",
  "b6ae78a9-b5f2-4ccf-a084-0cf78cb0a6d0",
  "c77b5ad6-97be-4371-9c59-27a96519e286",
] as const;

function pending(overrides: Record<string, unknown> = {}) {
  return {
    status: "pending",
    response_policy: "clarify_ambiguous",
    policy_version: 7,
    candidate_enrollment_ids: candidates,
    expires_at: "2026-12-12T12:00:00.000Z",
    ...overrides,
  } as never;
}

const now = new Date("2026-12-05T12:00:00.000Z");

describe("resolverClarificacaoTelegram", () => {
  it("aceita seleção explícita de um, alguns ou todos apenas dentro do snapshot", () => {
    expect(
      resolverClarificacaoTelegram({
        pending: pending(),
        interpretation: { kind: "explicit_selection", enrollment_ids: [candidates[1]] },
        now,
      }),
    ).toEqual({
      kind: "resolved",
      enrollment_ids: [candidates[1]],
      response_resolution: "clarification_answer",
      policy_version: 7,
    });
    expect(
      resolverClarificacaoTelegram({
        pending: pending(),
        interpretation: {
          kind: "explicit_selection",
          enrollment_ids: [candidates[0], candidates[2]],
        },
        now,
      }),
    ).toEqual({
      kind: "resolved",
      enrollment_ids: [candidates[0], candidates[2]],
      response_resolution: "clarification_answer",
      policy_version: 7,
    });
    expect(
      resolverClarificacaoTelegram({
        pending: pending(),
        interpretation: { kind: "explicit_selection", enrollment_ids: [...candidates].reverse() },
        now,
      }),
    ).toEqual({
      kind: "resolved",
      enrollment_ids: [...candidates],
      response_resolution: "clarification_answer",
      policy_version: 7,
    });
  });

  it("mantém a pergunta aberta quando não há seleção explícita ou ela não é válida", () => {
    for (const interpretation of [
      { kind: "ambiguous", reason: "multiple_matches" },
      { kind: "explicit_selection", enrollment_ids: [] },
      { kind: "explicit_selection", enrollment_ids: [candidates[0], candidates[0]] },
      {
        kind: "explicit_selection",
        enrollment_ids: ["c4f84034-8ccd-42c3-a573-29799a3bbd44"],
      },
      { kind: "explicit_selection", enrollment_ids: [candidates[0]], unexpected: true },
    ]) {
      expect(resolverClarificacaoTelegram({ pending: pending(), interpretation, now }).kind).toBe(
        "needs_clarification",
      );
    }
  });

  it("preserva cancelamento e recusa estados pendentes inválidos ou expirados", () => {
    expect(
      resolverClarificacaoTelegram({ pending: pending(), interpretation: { kind: "cancel" }, now }),
    ).toEqual({ kind: "cancelled", policy_version: 7 });
    expect(
      resolverClarificacaoTelegram({
        pending: pending({ status: "resolved" }),
        interpretation: { kind: "explicit_selection", enrollment_ids: [candidates[0]] },
        now,
      }),
    ).toEqual({ kind: "stale", reason: "not_pending" });
    expect(
      resolverClarificacaoTelegram({
        pending: pending({ expires_at: "2026-12-05T11:59:59.000Z" }),
        interpretation: { kind: "explicit_selection", enrollment_ids: [candidates[0]] },
        now,
      }),
    ).toEqual({ kind: "stale", reason: "expired" });
  });
});
