import { describe, expect, it } from "vitest";

import { decideTelegramBatchClaim } from "@/lib/agent-engine/agent/telegram-batch-claim";

const receiptId = "10101010-1010-4010-8010-101010101010";
const token = "20202020-2020-4020-8020-202020202020";
const enrollmentId = "30303030-3030-4030-8030-303030303030";
const now = new Date("2026-12-06T20:00:00.000Z");
const intentPayload = {
  inbound_message_id: "40404040-4040-4040-8040-404040404040",
  followup_enrollment_ids: [enrollmentId],
  response_policy: "all_recognized",
  response_resolution: "all_explicit",
  policy_version: 1,
  followup_batch_response: {
    kind: "single_response",
    enrollment_ids: [enrollmentId],
    response: { kind: "fixed_text", text: "Confirmar" },
    source_actions: [
      {
        enrollment_id: enrollmentId,
        step_index: 0,
        label: "Confirmação",
        kind: "fixed_text",
        content: "Confirmar",
      },
    ],
  },
};

describe("claim do consumer batch Telegram", () => {
  it("só libera entrega com claim token e intent persistida", () => {
    expect(
      decideTelegramBatchClaim(
        {
          status: "claimed",
          receipt_id: receiptId,
          delivery_claim_token: token,
          intent_payload: intentPayload,
        },
        now,
      ),
    ).toEqual({
      kind: "deliver",
      receiptId,
      deliveryClaimToken: token,
      intentPayload,
    });
  });

  it("devolve busy e parent_waiting à fila sem autorizar envio", () => {
    expect(
      decideTelegramBatchClaim(
        { status: "busy", receipt_id: receiptId, retry_at: "2026-12-06T20:01:30.000Z" },
        now,
      ),
    ).toMatchObject({
      kind: "defer",
      reason: "telegram_delivery_busy",
      runAfter: new Date("2026-12-06T20:01:30.000Z"),
    });
    expect(
      decideTelegramBatchClaim({ status: "parent_waiting", receipt_id: receiptId }, now),
    ).toEqual({
      kind: "defer",
      receiptId,
      reason: "telegram_parent_waiting",
      runAfter: new Date("2026-12-06T20:00:05.000Z"),
    });
  });

  it.each(["settled", "ambiguous", "cancelled", "failed", "no_outbound"] as const)(
    "nunca reenvia quando o receipt está %s",
    (status) => {
      expect(decideTelegramBatchClaim({ status, receipt_id: receiptId }, now)).toEqual({
        kind: "terminal",
        receiptId,
        status,
      });
    },
  );

  it("falha fechado para status, token, intent ou lease inválidos", () => {
    expect(() =>
      decideTelegramBatchClaim({ status: "unknown", receipt_id: receiptId }, now),
    ).toThrow();
    expect(() =>
      decideTelegramBatchClaim(
        {
          status: "claimed",
          receipt_id: receiptId,
          delivery_claim_token: null,
          intent_payload: {},
        },
        now,
      ),
    ).toThrow();
    expect(() =>
      decideTelegramBatchClaim({ status: "busy", receipt_id: receiptId, retry_at: "invalid" }, now),
    ).toThrow();
  });

  it("recusa plano persistido incompatível com os enrollments reservados", () => {
    expect(() =>
      decideTelegramBatchClaim(
        {
          status: "claimed",
          receipt_id: receiptId,
          delivery_claim_token: token,
          intent_payload: {
            ...intentPayload,
            followup_batch_response: {
              ...intentPayload.followup_batch_response,
              enrollment_ids: ["50505050-5050-4050-8050-505050505050"],
            },
          },
        },
        now,
      ),
    ).toThrow("telegram_batch_response_enrollment_ids_mismatch");
  });

  it("recusa resposta fixa que não corresponde às ações persistidas", () => {
    expect(() =>
      decideTelegramBatchClaim(
        {
          status: "claimed",
          receipt_id: receiptId,
          delivery_claim_token: token,
          intent_payload: {
            ...intentPayload,
            followup_batch_response: {
              ...intentPayload.followup_batch_response,
              source_actions: [
                {
                  ...intentPayload.followup_batch_response.source_actions[0],
                  content: "Conteúdo diferente",
                },
              ],
            },
          },
        },
        now,
      ),
    ).toThrow("telegram_batch_fixed_response_source_mismatch");
  });

  it("exige ao menos uma ação de origem para cada enrollment selecionado", () => {
    const secondEnrollment = "50505050-5050-4050-8050-505050505050";
    expect(() =>
      decideTelegramBatchClaim(
        {
          status: "claimed",
          receipt_id: receiptId,
          delivery_claim_token: token,
          intent_payload: {
            ...intentPayload,
            followup_enrollment_ids: [enrollmentId, secondEnrollment],
            followup_batch_response: {
              ...intentPayload.followup_batch_response,
              enrollment_ids: [enrollmentId, secondEnrollment],
            },
          },
        },
        now,
      ),
    ).toThrow("telegram_batch_source_action_enrollment_coverage_mismatch");
  });
});
