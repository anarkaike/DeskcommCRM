import { describe, expect, it } from "vitest";

import {
  criarPlanoResolucaoClarificacaoTelegram,
  formatarPerguntaClarificacaoTelegram,
  interpretarRespostaNumericaClarificacaoTelegram,
  resolverClarificacaoTelegram,
} from "@/lib/followup/telegram-clarification-resolution";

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
const sourceMessageId = "10a136c8-70e7-4649-b1e5-4497a9b4ab3a";
const resolutionMessageId = "20a136c8-70e7-4649-b1e5-4497a9b4ab3a";

describe("formatarPerguntaClarificacaoTelegram", () => {
  it("apresenta opções numeradas na mesma ordem que M2 interpreta", () => {
    expect(
      formatarPerguntaClarificacaoTelegram([
        { enrollment_id: candidates[0], label: "Endereço" },
        { enrollment_id: candidates[1], label: "Prazo de entrega" },
        { enrollment_id: candidates[2], label: null },
      ]),
    ).toBe(
      [
        "Para eu responder corretamente, quais destes assuntos você quer confirmar agora?",
        "1. Endereço",
        "2. Prazo de entrega",
        "3. Assunto 3",
        'Responda com os números (por exemplo, "1 e 2"), "todas" ou "cancelar".',
      ].join("\n"),
    );
  });

  it("recusa snapshots duplicados e limpa controles de texto dos rótulos", () => {
    const question = formatarPerguntaClarificacaoTelegram([
      { enrollment_id: candidates[0], label: "Endereço\n2. outro assunto" },
      { enrollment_id: candidates[1], label: "Prazo" },
    ]);
    expect(question).toContain("1. Endereço 2. outro assunto");
    expect(() =>
      formatarPerguntaClarificacaoTelegram([
        { enrollment_id: candidates[0], label: "A" },
        { enrollment_id: candidates[0], label: "B" },
      ]),
    ).toThrow("telegram_clarification_candidate_snapshot_invalid");
    expect(() =>
      formatarPerguntaClarificacaoTelegram([
        { enrollment_id: candidates[1], label: "B" },
        { enrollment_id: candidates[0], label: "A" },
      ]),
    ).toThrow("telegram_clarification_candidate_snapshot_invalid");
    expect(() =>
      formatarPerguntaClarificacaoTelegram([
        { enrollment_id: candidates[0], label: 42 as unknown as string },
        { enrollment_id: candidates[1], label: "B" },
      ]),
    ).toThrow("telegram_clarification_candidate_snapshot_invalid");
  });

  it("mantém a pergunta dentro do limite da RPC mesmo com 30 rótulos longos", () => {
    const question = formatarPerguntaClarificacaoTelegram(
      Array.from({ length: 30 }, (_, index) => ({
        enrollment_id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        label: `Assunto ${index + 1} com descrição longa `.repeat(5),
      })),
    );
    expect(question.length).toBeLessThanOrEqual(1600);
    expect(question).toContain("1. Assunto 1 com descrição longa");
    expect(question).toContain("30. Assunto 30 com descrição longa");
  });

  it("trunca rótulos por codepoint sem cortar emoji ao meio", () => {
    const question = formatarPerguntaClarificacaoTelegram([
      {
        enrollment_id: "00000000-0000-4000-8000-000000000001",
        label: "🧭".repeat(40),
      },
      {
        enrollment_id: "00000000-0000-4000-8000-000000000002",
        label: "Prazo",
      },
    ]);
    const label = question.split("\n")[1]?.slice(3) ?? "";
    expect(Array.from(label)).toHaveLength(36);
    expect(label).toBe("🧭".repeat(36));
  });
});

describe("interpretarRespostaNumericaClarificacaoTelegram", () => {
  it("converte escolhas explícitas por número, todos ou cancelar usando a ordem do snapshot", () => {
    expect(
      interpretarRespostaNumericaClarificacaoTelegram({
        text: "1 e 3",
        candidate_enrollment_ids: candidates,
      }),
    ).toEqual({ kind: "explicit_selection", enrollment_ids: [candidates[0], candidates[2]] });
    expect(
      interpretarRespostaNumericaClarificacaoTelegram({
        text: "Opções 2, 1",
        candidate_enrollment_ids: candidates,
      }),
    ).toEqual({ kind: "explicit_selection", enrollment_ids: [candidates[1], candidates[0]] });
    expect(
      interpretarRespostaNumericaClarificacaoTelegram({
        text: "Todas as opções",
        candidate_enrollment_ids: candidates,
      }),
    ).toEqual({ kind: "explicit_selection", enrollment_ids: [...candidates] });
    expect(
      resolverClarificacaoTelegram({
        pending: pending(),
        interpretation: interpretarRespostaNumericaClarificacaoTelegram({
          text: "Opções 3 e 1",
          candidate_enrollment_ids: candidates,
        }),
        now,
      }),
    ).toEqual({
      kind: "resolved",
      enrollment_ids: [candidates[0], candidates[2]],
      response_resolution: "clarification_answer",
      policy_version: 7,
    });
    expect(
      interpretarRespostaNumericaClarificacaoTelegram({
        text: "cancelar",
        candidate_enrollment_ids: candidates,
      }),
    ).toEqual({ kind: "cancel" });
  });

  it("não adivinha escolha por texto livre, índices inválidos ou snapshot malformado", () => {
    for (const text of ["as duas", "a de endereço", "1 e 4", "0", "1 ou 2", ""]) {
      expect(
        interpretarRespostaNumericaClarificacaoTelegram({
          text,
          candidate_enrollment_ids: candidates,
        }),
      ).toMatchObject({ kind: "ambiguous" });
    }
    expect(
      interpretarRespostaNumericaClarificacaoTelegram({
        text: "1",
        candidate_enrollment_ids: [candidates[0], candidates[0]],
      }),
    ).toMatchObject({ kind: "ambiguous" });
    expect(
      interpretarRespostaNumericaClarificacaoTelegram({
        text: "1",
        candidate_enrollment_ids: [candidates[1], candidates[0]],
      }),
    ).toMatchObject({ kind: "ambiguous", reason: "invalid_candidate_snapshot" });
    expect(
      interpretarRespostaNumericaClarificacaoTelegram({
        text: "1".repeat(4097),
        candidate_enrollment_ids: candidates,
      }),
    ).toMatchObject({ kind: "ambiguous", reason: "selection_text_invalid" });
    expect(
      interpretarRespostaNumericaClarificacaoTelegram({
        text: null as unknown as string,
        candidate_enrollment_ids: candidates,
      }),
    ).toMatchObject({ kind: "ambiguous", reason: "selection_text_invalid" });
  });
});

function resolutionPending(overrides: Record<string, unknown> = {}) {
  return pending({
    id: "30a136c8-70e7-4649-b1e5-4497a9b4ab3a",
    organization_id: "40a136c8-70e7-4649-b1e5-4497a9b4ab3a",
    conversation_id: "50a136c8-70e7-4649-b1e5-4497a9b4ab3a",
    channel_session_id: "60a136c8-70e7-4649-b1e5-4497a9b4ab3a",
    contact_id: "70a136c8-70e7-4649-b1e5-4497a9b4ab3a",
    source_message_id: sourceMessageId,
    ...overrides,
  });
}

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
      { kind: "explicit_selection", enrollment_ids: [candidates[0].toUpperCase()] },
      { kind: "explicit_selection", enrollment_ids: [candidates[0]], unexpected: true },
      { kind: "ambiguous", reason: "x".repeat(241) },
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
    expect(
      resolverClarificacaoTelegram({
        pending: pending({
          candidate_enrollment_ids: [candidates[0].toUpperCase(), candidates[1]],
        }),
        interpretation: { kind: "explicit_selection", enrollment_ids: [candidates[0]] },
        now,
      }),
    ).toEqual({ kind: "stale", reason: "not_pending" });
  });

  it("mantém M1 como origem dos efeitos e M2 apenas como recibo da seleção", () => {
    expect(
      criarPlanoResolucaoClarificacaoTelegram({
        pending: resolutionPending(),
        current: {
          organization_id: "40a136c8-70e7-4649-b1e5-4497a9b4ab3a",
          conversation_id: "50a136c8-70e7-4649-b1e5-4497a9b4ab3a",
          channel_session_id: "60a136c8-70e7-4649-b1e5-4497a9b4ab3a",
          contact_id: "70a136c8-70e7-4649-b1e5-4497a9b4ab3a",
          resolution_message_id: resolutionMessageId,
        },
        interpretation: { kind: "explicit_selection", enrollment_ids: [candidates[1]] },
        now,
      }),
    ).toEqual({
      kind: "ready",
      clarification_id: "30a136c8-70e7-4649-b1e5-4497a9b4ab3a",
      organization_id: "40a136c8-70e7-4649-b1e5-4497a9b4ab3a",
      conversation_id: "50a136c8-70e7-4649-b1e5-4497a9b4ab3a",
      channel_session_id: "60a136c8-70e7-4649-b1e5-4497a9b4ab3a",
      contact_id: "70a136c8-70e7-4649-b1e5-4497a9b4ab3a",
      source_message_id: sourceMessageId,
      resolution_message_id: resolutionMessageId,
      enrollment_ids: [candidates[1]],
      response_resolution: "clarification_answer",
      policy_version: 7,
    });
  });

  it("recusa escopo cruzado e reuso de M1 como resposta da pergunta", () => {
    const base = {
      pending: resolutionPending(),
      current: {
        organization_id: "40a136c8-70e7-4649-b1e5-4497a9b4ab3a",
        conversation_id: "50a136c8-70e7-4649-b1e5-4497a9b4ab3a",
        channel_session_id: "60a136c8-70e7-4649-b1e5-4497a9b4ab3a",
        contact_id: "70a136c8-70e7-4649-b1e5-4497a9b4ab3a",
        resolution_message_id: resolutionMessageId,
      },
      interpretation: { kind: "explicit_selection", enrollment_ids: [candidates[0]] },
      now,
    };
    expect(
      criarPlanoResolucaoClarificacaoTelegram({
        ...base,
        current: { ...base.current, organization_id: "80a136c8-70e7-4649-b1e5-4497a9b4ab3a" },
      }),
    ).toEqual({ kind: "not_ready", reason: "scope_mismatch" });
    expect(
      criarPlanoResolucaoClarificacaoTelegram({
        ...base,
        current: { ...base.current, resolution_message_id: sourceMessageId },
      }),
    ).toEqual({ kind: "not_ready", reason: "same_message" });
    expect(
      criarPlanoResolucaoClarificacaoTelegram({
        ...base,
        current: { ...base.current, contact_id: "not-a-uuid" },
      }),
    ).toEqual({ kind: "not_ready", reason: "scope_mismatch" });
  });

  it("representa cancelamento como decisão explícita M2 sem avançar follow-ups", () => {
    const result = criarPlanoResolucaoClarificacaoTelegram({
      pending: resolutionPending(),
      current: {
        organization_id: "40a136c8-70e7-4649-b1e5-4497a9b4ab3a",
        conversation_id: "50a136c8-70e7-4649-b1e5-4497a9b4ab3a",
        channel_session_id: "60a136c8-70e7-4649-b1e5-4497a9b4ab3a",
        contact_id: "70a136c8-70e7-4649-b1e5-4497a9b4ab3a",
        resolution_message_id: resolutionMessageId,
      },
      interpretation: { kind: "cancel" },
      now,
    });

    expect(result).toEqual({
      kind: "cancelled",
      clarification_id: "30a136c8-70e7-4649-b1e5-4497a9b4ab3a",
      organization_id: "40a136c8-70e7-4649-b1e5-4497a9b4ab3a",
      conversation_id: "50a136c8-70e7-4649-b1e5-4497a9b4ab3a",
      channel_session_id: "60a136c8-70e7-4649-b1e5-4497a9b4ab3a",
      contact_id: "70a136c8-70e7-4649-b1e5-4497a9b4ab3a",
      source_message_id: sourceMessageId,
      resolution_message_id: resolutionMessageId,
      policy_version: 7,
    });
  });
});
