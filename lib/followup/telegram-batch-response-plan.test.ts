import { describe, expect, it } from "vitest";
import {
  planejarRespostaBatchTelegram,
  type TelegramBatchResponseAction,
} from "./telegram-batch-response-plan";

const selected = ["enrollment-a", "enrollment-b"];

describe("planejarRespostaBatchTelegram", () => {
  it("prepara uma única resposta com todos os textos e orientações em ordem estável", () => {
    const actions: TelegramBatchResponseAction[] = [
      {
        enrollment_id: "enrollment-b",
        step_index: 0,
        label: "Prazo",
        kind: "ai_guidance",
        instruction: "Explique o prazo informado no histórico.",
      },
      {
        enrollment_id: "enrollment-a",
        step_index: 1,
        label: "Orçamento",
        kind: "fixed_text",
        text: "O orçamento vence na sexta-feira.",
      },
    ];

    const plan = planejarRespostaBatchTelegram({
      selected_enrollment_ids: selected,
      actions,
    });

    expect(plan).toEqual({
      kind: "single_response",
      enrollment_ids: selected,
      prompt_hints: [
        "Follow-up “Orçamento”: preserve este conteúdo configurado na resposta única, sem omiti-lo: O orçamento vence na sexta-feira.",
        "Follow-up “Prazo”: incorpore esta orientação à resposta única: Explique o prazo informado no histórico.",
      ],
      source_actions: [
        {
          enrollment_id: "enrollment-a",
          step_index: 1,
          label: "Orçamento",
          kind: "fixed_text",
          content: "O orçamento vence na sexta-feira.",
        },
        {
          enrollment_id: "enrollment-b",
          step_index: 0,
          label: "Prazo",
          kind: "ai_guidance",
          content: "Explique o prazo informado no histórico.",
        },
      ],
    });
  });

  it("retém todas as inscrições quando saídas incompatíveis exigem esclarecimento", () => {
    const plan = planejarRespostaBatchTelegram({
      selected_enrollment_ids: selected,
      actions: [
        {
          enrollment_id: selected[0]!,
          step_index: 0,
          label: "Entrega",
          kind: "fixed_text",
          text: "A entrega sai amanhã.",
        },
        {
          enrollment_id: selected[1]!,
          step_index: 0,
          label: "Catálogo",
          kind: "incompatible",
          reason: "media_requires_separate_telegram_delivery",
        },
      ],
    });

    expect(plan).toEqual({
      kind: "needs_clarification",
      enrollment_ids: selected,
      candidate_labels: ["Entrega", "Catálogo"],
      reasons: ["media_requires_separate_telegram_delivery"],
      source_actions: [
        {
          enrollment_id: "enrollment-a",
          step_index: 0,
          label: "Entrega",
          kind: "fixed_text",
          content: "A entrega sai amanhã.",
        },
        {
          enrollment_id: "enrollment-b",
          step_index: 0,
          label: "Catálogo",
          kind: "incompatible",
          reason: "media_requires_separate_telegram_delivery",
        },
      ],
    });
  });

  it("não cria resposta quando todos os passos são sem envio", () => {
    expect(
      planejarRespostaBatchTelegram({
        selected_enrollment_ids: selected,
        actions: selected.map((enrollment_id, index) => ({
          enrollment_id,
          step_index: index,
          label: `Etapa ${index + 1}`,
          kind: "no_outbound" as const,
        })),
      }),
    ).toEqual({
      kind: "no_outbound",
      enrollment_ids: selected,
      source_actions: [
        {
          enrollment_id: "enrollment-a",
          step_index: 0,
          label: "Etapa 1",
          kind: "no_outbound",
        },
        {
          enrollment_id: "enrollment-b",
          step_index: 1,
          label: "Etapa 2",
          kind: "no_outbound",
        },
      ],
    });
  });

  it("recusa inscrição sem plano, duplicata e ação fora do lote", () => {
    const oneAction: TelegramBatchResponseAction = {
      enrollment_id: selected[0]!,
      step_index: 0,
      label: "Etapa",
      kind: "no_outbound",
    };

    expect(() =>
      planejarRespostaBatchTelegram({ selected_enrollment_ids: selected, actions: [oneAction] }),
    ).toThrow("telegram_batch_response_action_coverage_incomplete");
    expect(() =>
      planejarRespostaBatchTelegram({
        selected_enrollment_ids: selected,
        actions: [oneAction, oneAction, { ...oneAction, enrollment_id: selected[1]! }],
      }),
    ).toThrow("telegram_batch_response_action_duplicate");
    expect(() =>
      planejarRespostaBatchTelegram({
        selected_enrollment_ids: selected,
        actions: [oneAction, { ...oneAction, enrollment_id: "outside-batch" }],
      }),
    ).toThrow("telegram_batch_response_action_scope_invalid");
    expect(() =>
      planejarRespostaBatchTelegram({
        selected_enrollment_ids: [selected[0]!],
        actions: [{ ...oneAction, kind: "unknown" } as unknown as TelegramBatchResponseAction],
      }),
    ).toThrow("telegram_batch_response_action_kind_invalid");
  });

  it("mantém candidatos distintos mesmo quando os rótulos se repetem", () => {
    const plan = planejarRespostaBatchTelegram({
      selected_enrollment_ids: selected,
      actions: selected.map((enrollment_id, step_index) => ({
        enrollment_id,
        step_index,
        label: "Retorno",
        kind: "incompatible" as const,
        reason: "template_requires_individual_delivery",
      })),
    });

    expect(plan).toEqual({
      kind: "needs_clarification",
      enrollment_ids: selected,
      candidate_labels: ["Retorno (1)", "Retorno (2)"],
      reasons: ["template_requires_individual_delivery"],
      source_actions: selected.map((enrollment_id, step_index) => ({
        enrollment_id,
        step_index,
        label: "Retorno",
        kind: "incompatible" as const,
        reason: "template_requires_individual_delivery",
      })),
    });
  });

  it("preserva passos sem envio sem bloquear outra saída da inscrição", () => {
    const plan = planejarRespostaBatchTelegram({
      selected_enrollment_ids: [selected[0]!],
      actions: [
        {
          enrollment_id: selected[0]!,
          step_index: 0,
          label: "Registrar atividade",
          kind: "no_outbound",
        },
        {
          enrollment_id: selected[0]!,
          step_index: 1,
          label: "Confirmação",
          kind: "fixed_text",
          text: "Recebi sua confirmação.",
        },
      ],
    });

    expect(plan.kind).toBe("single_response");
    expect(plan.source_actions).toEqual([
      {
        enrollment_id: selected[0],
        step_index: 0,
        label: "Registrar atividade",
        kind: "no_outbound",
      },
      {
        enrollment_id: selected[0],
        step_index: 1,
        label: "Confirmação",
        kind: "fixed_text",
        content: "Recebi sua confirmação.",
      },
    ]);
  });
});
