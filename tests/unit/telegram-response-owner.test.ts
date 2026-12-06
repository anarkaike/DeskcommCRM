import { describe, expect, it, vi } from "vitest";

import type { DecisaoDaConversa } from "@/lib/ai/elegibilidade/gate";
import { prepararAtendimentoDoMenu, type PreparacaoDoMenu } from "@/lib/atendimento/menu/atender";
import { CHAVE_NO_SETTINGS } from "@/lib/atendimento/menu/modelo";
import type { MatchReplyTelegramEvaluatedBatch } from "@/lib/followup/telegram-match-reply-loader";
import { DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY } from "@/lib/followup/telegram-response-policy";
import {
  prepararComandoAberturaClarificacaoTelegram,
  prepararComandoMatchReplyBatch,
} from "@/lib/channels/bot/telegram-match-reply-command";
import {
  comporOwnerDaEntradaTelegram,
  prepararPassosFollowupDaEntradaTelegram,
  prepararSequenciasFollowupDaEntradaTelegram,
} from "@/lib/channels/bot/telegram-response-owner";
import { makeDb } from "@/tests/helpers/stages-db-double";

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/instalacao/modulos", () => ({
  moduloLigadoComMemo: vi.fn(async () => true),
}));

const IDS = {
  event: "c096aee3-fd3b-42f8-9899-5dd0e12630df",
  token: "1f6b54fd-9d50-49db-89c6-1377b797a317",
  organization: "22222222-2222-4222-8222-222222222222",
  archive: "92dded33-8518-447a-8d59-2c0a8881bbd7",
  session: "4c6fc9a0-5081-4a86-a420-00ca6cae23f9",
  contact: "99999999-9999-4999-8999-999999999999",
  twin: "8d6b777d-8e2c-4c73-af51-2b0cf388d824",
  conversation: "88888888-8888-4888-8888-888888888888",
  message: "50e4220e-7c68-4270-a780-80b4e7222486",
} as const;

const inbound = {
  organization_id: IDS.organization,
  contact_id: IDS.contact,
  conversation_id: IDS.conversation,
  channel_session_id: IDS.session,
  message_id: IDS.message,
  sent_at: "2026-12-05T12:00:01.000Z",
  text: "Sim",
};

const aiPermitida: DecisaoDaConversa = {
  permite: true,
  motivo: "gate_aberto",
  bloqueioPorAllowlist: false,
  contatoDaEquipe: false,
};

function decisao(overrides: Partial<DecisaoDaConversa> = {}): DecisaoDaConversa {
  return { ...aiPermitida, ...overrides };
}

function batch(
  rows: Array<{ id: string; contactId: string; evaluation: Record<string, unknown> }>,
): MatchReplyTelegramEvaluatedBatch {
  const enrollments = rows.map(({ id, contactId }, index) => ({
    id,
    organization_id: IDS.organization,
    contact_id: contactId,
    status: "waiting_reply",
    started_at: new Date(Date.parse("2026-12-05T12:00:00.000Z") + index * 1000).toISOString(),
    current_node_id: "node-1",
    updated_at: "2026-12-05T12:00:00.000Z",
    pointer_id: "pointer-1",
    version_id: "version-1",
    conversation_id: IDS.conversation,
    next_eval_at: null,
    claimed_until: null,
    attempts: 0,
    max_attempts: 3,
    last_error: null,
    steps_taken: 0,
    outcome: null,
    cancel_reason: null,
    completed_at: null,
  }));
  const nodes = enrollments.map(() => ({
    id: "node-1",
    type: "match_reply",
    label: "Resposta",
    position: { x: 0, y: 0 },
    config: {
      branches: [{ id: "yes", label: "Sim", pattern: "sim", op: "eq" }],
      grace_timeout_ms: 900_000,
    },
  }));
  return {
    allowed_contact_ids: [IDS.contact, IDS.twin],
    enrollments: enrollments as never,
    non_match_reply_enrollment_ids: [],
    candidates: enrollments.map((enrollment, index) => ({
      enrollment,
      node: nodes[index],
      nodes: [
        nodes[index],
        {
          id: "action-1",
          type: "action",
          label: "Mensagem",
          position: { x: 0, y: 0 },
          config: { mode: "text", body: "Recebi sua resposta." },
        },
      ],
      edges: [
        {
          id: "reply-action",
          source: "node-1",
          target: "action-1",
          condition: { type: "branch", branch_id: "yes" },
          priority: 0,
        },
      ],
      lead: {
        lead_stage: "new",
        tags: [],
        steps_taken: 0,
        last_outcome: null,
        custom_fields: {},
      },
      events: [],
    })) as never,
    inbound,
    evaluations: rows.map(({ id, contactId, evaluation }) => ({
      enrollment_id: id,
      contact_id: contactId,
      evaluation,
    })) as never,
  };
}

function entrada(overrides: Record<string, unknown> = {}) {
  return {
    scope: {
      event_id: IDS.event,
      claim_token: IDS.token,
      organization_id: IDS.organization,
      archive_id: IDS.archive,
      channel_session_id: IDS.session,
      message_id: IDS.message,
      contact_id: IDS.contact,
      conversation_id: IDS.conversation,
    },
    terminal_gate: null,
    is_replay: false,
    menu_preparation: null as Extract<PreparacaoDoMenu, { ok: true }> | null,
    ai_eligibility: {
      organization_id: IDS.organization,
      contact_id: IDS.contact,
      conversation_id: IDS.conversation,
      channel_session_id: IDS.session,
      decision: aiPermitida,
    },
    followups: batch([]),
    followup_reply: DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY,
    ...overrides,
  } as never;
}

async function preparacaoDeMenu(): Promise<Extract<PreparacaoDoMenu, { ok: true }>> {
  const db = makeDb({
    organizationSettings: {
      [CHAVE_NO_SETTINGS]: {
        ativa: true,
        boas_vindas: "Olá, escolha uma opção:",
        opcoes: [{ tipo: "fila", rotulo: "Atendimento" }],
      },
    },
    contacts: [
      {
        id: IDS.contact,
        organization_id: IDS.organization,
        force_human: false,
        ai_opt_out: false,
        tags: [],
      },
    ],
    conversas: [
      {
        id: IDS.conversation,
        organization_id: IDS.organization,
        channel: "telegram",
        status: "open",
        assigned_to_user_id: null,
        bot_silenced_until: null,
        metadata: {},
      },
    ],
  });
  const preparation = await prepararAtendimentoDoMenu(
    db.client as never,
    {
      organizationId: IDS.organization,
      contactId: IDS.contact,
      conversationId: IDS.conversation,
      messageId: IDS.message,
      texto: inbound.text,
    },
    { agora: new Date("2026-12-05T12:00:02.000Z") },
  );
  if (!preparation.ok) throw new Error(`menu_fixture_${preparation.resultado.motivo}`);
  return preparation;
}

function avaliacaoTurn(id: string) {
  return {
    eligible: true,
    message_id: IDS.message,
    sent_at: inbound.sent_at,
    match_reply: "turn",
    result: {
      kind: "advance",
      next_node_id: `next-${id}`,
      next_eval_at: new Date("2026-12-05T12:00:02.000Z"),
    },
  };
}

function definirProximoNo(
  followups: MatchReplyTelegramEvaluatedBatch,
  node: Record<string, unknown>,
) {
  for (const candidate of followups.candidates as unknown as Array<{
    nodes: unknown[];
    edges: Array<{ target: string }>;
  }>) {
    candidate.nodes[1] = node;
    candidate.edges[0]!.target = String(node.id);
  }
}

describe("comporOwnerDaEntradaTelegram", () => {
  it("mantém todos os match_reply elegíveis quando a política pede todos", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
      { id: "enrollment-b", contactId: IDS.twin, evaluation: avaliacaoTurn("b") },
      {
        id: "enrollment-c",
        contactId: IDS.contact,
        evaluation: { eligible: false, match_reply: "no_turn", reason: "message_before_wait" },
      },
    ]);
    const result = comporOwnerDaEntradaTelegram(
      entrada({ followups, followup_reply: { policy: "all_recognized", version: 3 } }),
    );
    expect(result).toMatchObject({
      owner: { kind: "followup_batch", enrollment_ids: ["enrollment-a", "enrollment-b"] },
      followups,
    });
  });

  it("materializa o lote inteiro pela lógica canônica e usa os eventos preservados no save_to", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
      { id: "enrollment-b", contactId: IDS.twin, evaluation: avaliacaoTurn("b") },
    ]);
    const candidates = followups.candidates as unknown as Array<{
      enrollment: { revision?: number; steps_taken: number };
      node: { config: Record<string, unknown> };
      events: Array<Record<string, unknown>>;
    }>;
    for (const [index, candidate] of candidates.entries()) {
      candidate.enrollment.revision = index + 3;
      candidate.enrollment.steps_taken = index + 1;
      candidate.node.config = {
        ...candidate.node.config,
        save_to: { kind: "lead_custom", key: "resposta_{{volta}}" },
        if_exists: "overwrite",
      };
      candidate.events = [
        {
          node_id: "node-1",
          idempotency_key: "node-1:0",
          event_type: "repeat_started",
          payload: { repeat_index: 2, repeat_total: 3 },
        },
      ];
    }

    const plan = comporOwnerDaEntradaTelegram(
      entrada({ followups, followup_reply: { policy: "all_recognized", version: 3 } }),
    );
    expect(Object.isFrozen(plan.followups.evaluations)).toBe(true);
    expect(() => plan.followups.evaluations.pop()).toThrow();
    if (plan.owner.kind !== "followup_batch") throw new Error("expected_followup_batch");
    const selectedEnrollmentIds = plan.owner.enrollment_ids;
    expect(() => selectedEnrollmentIds.pop()).toThrow();
    const evaluation = plan.followups.evaluations[0]!.evaluation;
    if (!evaluation.eligible || evaluation.result.kind !== "advance") {
      throw new Error("expected_eligible_advance");
    }
    evaluation.result.next_eval_at.setTime(Date.parse("2030-01-01T00:00:00.000Z"));
    const steps = prepararPassosFollowupDaEntradaTelegram(plan, "2026-12-05T13:00:00.000Z");

    expect(steps.map((step) => step.enrollment_id)).toEqual(["enrollment-a", "enrollment-b"]);
    expect(steps[0]).toMatchObject({
      revision: 3,
      materialization: {
        step: { node_id: "node-1", idempotency_key: "node-1:1", event_type: "node_advanced" },
        patch: {
          current_node_id: "next-a",
          status: "active",
          steps_taken: 2,
          next_eval_at: "2026-12-05T12:00:02.000Z",
        },
        savedReply: { save_to: { kind: "lead_custom", key: "resposta_2" }, value: "Sim" },
      },
    });
    expect(steps[1]?.revision).toBe(4);
  });

  it("traduz o lote materializado para o contrato da RPC sem perder saved_reply", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
      { id: "enrollment-b", contactId: IDS.twin, evaluation: avaliacaoTurn("b") },
    ]);
    for (const candidate of followups.candidates as unknown as Array<{
      node: { config: Record<string, unknown> };
      enrollment: { revision: number; steps_taken: number };
      events: Array<Record<string, unknown>>;
    }>) {
      candidate.enrollment.revision = 1;
      candidate.enrollment.steps_taken = 0;
      candidate.node.config = {
        ...candidate.node.config,
        save_to: { kind: "contact_name" },
        if_exists: "overwrite",
      };
      candidate.events = [];
    }
    const plan = comporOwnerDaEntradaTelegram(
      entrada({ followups, followup_reply: { policy: "all_recognized", version: 3 } }),
    );
    const command = prepararComandoMatchReplyBatch({
      plan,
      resolution: "all_explicit",
      decision_context: {
        version: "1",
        match_reply: "turn",
        menu_gate: "handled",
        human_gate: "owns",
        response_eligible: "yes",
      },
    });

    expect(command).toMatchObject({
      p_event_id: IDS.event,
      p_claim_token: IDS.token,
      p_organization_id: IDS.organization,
      p_message_id: IDS.message,
      p_steps: [
        {
          enrollment_id: "enrollment-a",
          revision: 1,
          steps: [
            {
              patch: { current_node_id: "action-1", status: "active", steps_taken: 1 },
              step: {
                node_id: "node-1",
                idempotency_key: "node-1:0",
                event_type: "node_advanced",
                payload: { next_node_id: "action-1" },
              },
              saved_reply: { save_to: { kind: "contact_name" }, value: "Sim" },
            },
            {
              patch: { current_node_id: "action-1", status: "active", steps_taken: 2 },
              step: {
                node_id: "action-1",
                idempotency_key: "action-1:1",
                event_type: "turn_enqueued",
                payload: { purpose: "send_message", wake_status: "active" },
              },
            },
          ],
        },
        {
          enrollment_id: "enrollment-b",
          revision: 1,
          steps: [
            {
              patch: { current_node_id: "action-1", status: "active", steps_taken: 1 },
              step: {
                node_id: "node-1",
                idempotency_key: "node-1:0",
                event_type: "node_advanced",
                payload: { next_node_id: "action-1" },
              },
              saved_reply: { save_to: { kind: "contact_name" }, value: "Sim" },
            },
            {
              patch: { current_node_id: "action-1", status: "active", steps_taken: 2 },
              step: {
                node_id: "action-1",
                idempotency_key: "action-1:1",
                event_type: "turn_enqueued",
                payload: { purpose: "send_message", wake_status: "active" },
              },
            },
          ],
        },
      ],
      p_intent: {
        idempotency_key: `telegram-response:${IDS.message}`,
        payload: {
          followup_enrollment_ids: ["enrollment-a", "enrollment-b"],
          response_policy: "all_recognized",
          response_resolution: "all_explicit",
          policy_version: 3,
          followup_batch_response: {
            kind: "single_response",
            enrollment_ids: ["enrollment-a", "enrollment-b"],
            response: { kind: "fixed_text", text: "Recebi sua resposta.\n\nRecebi sua resposta." },
            source_actions: [
              {
                enrollment_id: "enrollment-a",
                step_index: 1,
                label: "Mensagem",
                kind: "fixed_text",
                content: "Recebi sua resposta.",
              },
              {
                enrollment_id: "enrollment-b",
                step_index: 1,
                label: "Mensagem",
                kind: "fixed_text",
                content: "Recebi sua resposta.",
              },
            ],
          },
        },
      },
      p_decision_context: {
        match_reply: "turn",
        menu_gate: "handled",
        human_gate: "owns",
      },
    });
    expect(plan.followup_continuations[0]?.steps.map((step) => step.node.type)).toEqual([
      "match_reply",
      "action",
    ]);
  });

  it("recusa resolução incompatível e não serializa owners diferentes de follow-up", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
      { id: "enrollment-b", contactId: IDS.twin, evaluation: avaliacaoTurn("b") },
    ]);
    const plan = comporOwnerDaEntradaTelegram(
      entrada({ followups, followup_reply: { policy: "one_at_a_time", version: 2 } }),
    );
    const args = {
      plan,
      resolution: "subset_explicit" as const,
      decision_context: {
        version: "1" as const,
        match_reply: "turn" as const,
        menu_gate: "not_handled" as const,
        human_gate: "not_pending" as const,
        response_eligible: "yes" as const,
      },
    };
    expect(() => prepararComandoMatchReplyBatch(args)).toThrow(
      "telegram_match_reply_batch_resolution_policy_mismatch",
    );

    const humanPlan = comporOwnerDaEntradaTelegram(
      entrada({
        followups: batch([]),
        ai_eligibility: {
          ...entrada({ followups: batch([]) }).ai_eligibility,
          decision: decisao({ motivo: "conversa_de_humano", permite: false }),
        },
      }),
    );
    expect(() =>
      prepararComandoMatchReplyBatch({ ...args, plan: humanPlan, resolution: "all_explicit" }),
    ).toThrow("telegram_match_reply_batch_owner_required");
  });

  it("recusa serializar M1 quando a sequência exige esclarecimento", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    definirProximoNo(followups, {
      id: "action-1",
      type: "action",
      label: "Enviar modelo",
      position: { x: 0, y: 0 },
      config: { mode: "template", template_id: "template-id" },
    });
    const plan = comporOwnerDaEntradaTelegram(entrada({ followups }));

    expect(plan.followup_batch_response?.kind).toBe("needs_clarification");
    expect(() => prepararSequenciasFollowupDaEntradaTelegram(plan)).toThrow(
      "telegram_response_owner_followup_batch_needs_clarification",
    );
    expect(() =>
      prepararComandoMatchReplyBatch({
        plan,
        resolution: "all_explicit",
        decision_context: {
          version: "1",
          match_reply: "turn",
          menu_gate: "not_handled",
          human_gate: "not_pending",
          response_eligible: "yes",
        },
      }),
    ).toThrow("telegram_response_owner_followup_batch_needs_clarification");
  });

  it("pede esclarecimento sem avançar quando a política padrão encontra várias candidatas", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
      { id: "enrollment-b", contactId: IDS.twin, evaluation: avaliacaoTurn("b") },
    ]);
    const plan = comporOwnerDaEntradaTelegram(entrada({ followups }));
    expect(plan.owner).toEqual({
      kind: "followup_clarification",
      candidate_enrollment_ids: ["enrollment-a", "enrollment-b"],
    });
    expect(plan.followup_continuations).toEqual([]);
    expect(plan.followup_batch_response).toBeNull();
    expect(prepararPassosFollowupDaEntradaTelegram(plan, "2026-12-05T13:00:00.000Z")).toEqual([]);
  });

  it("prepara abertura fenced de M2 com snapshot ordenado sem avançar enrollment", () => {
    const candidateA = "a3a136c8-70e7-4649-b1e5-4497a9b4ab3a";
    const candidateB = "b6ae78a9-b5f2-4ccf-a084-0cf78cb0a6d0";
    const followups = batch([
      { id: candidateB, contactId: IDS.twin, evaluation: avaliacaoTurn(candidateB) },
      { id: candidateA, contactId: IDS.contact, evaluation: avaliacaoTurn(candidateA) },
    ]);
    Object.assign(followups.candidates[0]!.node, { label: "Prazo de entrega" });
    Object.assign(followups.candidates[1]!.node, { label: "Endereço" });
    const plan = comporOwnerDaEntradaTelegram(entrada({ followups }));

    const command = prepararComandoAberturaClarificacaoTelegram({
      plan,
      decision_context: {
        version: "1",
        match_reply: "turn",
        menu_gate: "not_handled",
        human_gate: "not_pending",
        response_eligible: "yes",
      },
    });

    expect(command).toEqual({
      p_event_id: IDS.event,
      p_claim_token: IDS.token,
      p_organization_id: IDS.organization,
      p_archive_id: IDS.archive,
      p_channel_session_id: IDS.session,
      p_message_id: IDS.message,
      p_contact_id: IDS.contact,
      p_conversation_id: IDS.conversation,
      p_candidate_enrollment_ids: [candidateA, candidateB],
      p_question: [
        "Para eu responder corretamente, quais destes assuntos você quer confirmar agora?",
        "1. Endereço",
        "2. Prazo de entrega",
        'Responda com os números (por exemplo, "1 e 2"), "todas" ou "cancelar".',
      ].join("\n"),
      p_policy_version: 1,
      p_decision_context: {
        version: "1",
        match_reply: "turn",
        menu_gate: "not_handled",
        human_gate: "not_pending",
        response_eligible: "yes",
      },
    });
    expect(prepararPassosFollowupDaEntradaTelegram(plan, "2026-12-05T13:00:00.000Z")).toEqual([]);
  });

  it("recusa abrir M2 se a política, owner ou gates não corresponderem", () => {
    const followups = batch([
      {
        id: "a3a136c8-70e7-4649-b1e5-4497a9b4ab3a",
        contactId: IDS.contact,
        evaluation: avaliacaoTurn("a"),
      },
      {
        id: "b6ae78a9-b5f2-4ccf-a084-0cf78cb0a6d0",
        contactId: IDS.twin,
        evaluation: avaliacaoTurn("b"),
      },
    ]);
    const plan = comporOwnerDaEntradaTelegram(entrada({ followups }));
    const args = {
      plan,
      decision_context: {
        version: "1" as const,
        match_reply: "turn" as const,
        menu_gate: "not_handled" as const,
        human_gate: "not_pending" as const,
        response_eligible: "yes" as const,
      },
    };
    expect(() =>
      prepararComandoAberturaClarificacaoTelegram({
        ...args,
        decision_context: { ...args.decision_context, menu_gate: "handled" },
      }),
    ).toThrow("telegram_clarification_decision_context_invalid");

    const allPlan = comporOwnerDaEntradaTelegram(
      entrada({ followups, followup_reply: { policy: "all_recognized", version: 2 } }),
    );
    expect(() => prepararComandoAberturaClarificacaoTelegram({ ...args, plan: allPlan })).toThrow(
      "telegram_clarification_owner_required",
    );
  });

  it("na política de um por vez escolhe a inscrição mais antiga com desempate estável", () => {
    const followups = batch([
      { id: "enrollment-b", contactId: IDS.twin, evaluation: avaliacaoTurn("b") },
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    for (const [index, candidate] of followups.candidates.entries()) {
      Object.assign(candidate.enrollment, { revision: index + 1, steps_taken: 0 });
      Object.assign(candidate, { events: [] });
    }
    const plan = comporOwnerDaEntradaTelegram(
      entrada({ followups, followup_reply: { policy: "one_at_a_time", version: 2 } }),
    );
    expect(plan.owner).toEqual({ kind: "followup_batch", enrollment_ids: ["enrollment-b"] });
    expect(prepararPassosFollowupDaEntradaTelegram(plan, "2026-12-05T13:00:00.000Z")).toHaveLength(
      1,
    );
  });

  it("não exige esclarecimento quando só uma enrollment corresponde", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    const plan = comporOwnerDaEntradaTelegram(entrada({ followups }));
    expect(plan.owner).toEqual({ kind: "followup_batch", enrollment_ids: ["enrollment-a"] });
    expect(plan.followup_continuations).toHaveLength(1);
    expect(plan.followup_continuations[0]?.action).toMatchObject({
      enrollment_id: "enrollment-a",
      kind: "fixed_text",
      text: "Recebi sua resposta.",
    });
    expect(plan.followup_batch_response).toMatchObject({
      kind: "single_response",
      enrollment_ids: ["enrollment-a"],
      response: { kind: "fixed_text", text: "Recebi sua resposta." },
      source_actions: [{ kind: "fixed_text", content: "Recebi sua resposta." }],
    });
  });

  it("inclui orientação de IA no plano de resposta a partir do grafo selecionado", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    definirProximoNo(followups, {
      id: "action-1",
      type: "action",
      label: "Responder com contexto",
      position: { x: 0, y: 0 },
      config: { mode: "ai_message", prompt_hint: "Agradeça e confirme o recebimento." },
    });

    const plan = comporOwnerDaEntradaTelegram(entrada({ followups }));
    expect(plan.followup_continuations[0]?.action).toMatchObject({
      kind: "ai_guidance",
      instruction: "Agradeça e confirme o recebimento.",
    });
    expect(plan.followup_batch_response).toMatchObject({
      kind: "single_response",
      response: {
        kind: "ai_guidance",
        prompt_hints: [expect.stringContaining("Agradeça e confirme o recebimento.")],
      },
    });
  });

  it.each([
    [
      "espera",
      {
        id: "wait-1",
        type: "wait",
        label: "Aguardar",
        position: { x: 0, y: 0 },
        config: { mode: "fixed", duration_ms: 300_000 },
      },
    ],
    [
      "fim",
      {
        id: "end-1",
        type: "end",
        label: "Fim",
        position: { x: 0, y: 0 },
        config: { outcome: "exhausted" },
      },
    ],
  ])("planeja sem outbound quando a continuação termina em %s", (_label, node) => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    definirProximoNo(followups, node as Record<string, unknown>);

    const plan = comporOwnerDaEntradaTelegram(entrada({ followups }));
    expect(plan.followup_continuations[0]?.action.kind).toBe("no_outbound");
    expect(plan.followup_batch_response).toMatchObject({
      kind: "no_outbound",
      enrollment_ids: ["enrollment-a"],
    });
  });

  it("marca ação incompatível para esclarecimento sem reduzir o lote selecionado", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
      { id: "enrollment-b", contactId: IDS.twin, evaluation: avaliacaoTurn("b") },
    ]);
    definirProximoNo(followups, {
      id: "action-1",
      type: "action",
      label: "Enviar modelo",
      position: { x: 0, y: 0 },
      config: { mode: "template", template_id: "template-id" },
    });

    const plan = comporOwnerDaEntradaTelegram(
      entrada({ followups, followup_reply: { policy: "all_recognized", version: 3 } }),
    );
    expect(plan.followup_continuations).toHaveLength(2);
    expect(plan.followup_batch_response).toMatchObject({
      kind: "needs_clarification",
      enrollment_ids: ["enrollment-a", "enrollment-b"],
    });
  });

  it("falha fechado se faltar o candidate de uma enrollment selecionada", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    followups.candidates = [];

    expect(() => comporOwnerDaEntradaTelegram(entrada({ followups }))).toThrow(
      "telegram_response_owner_candidate_classification_incomplete",
    );
  });

  it("falha fechado se faltar revision para o CAS futuro", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    const candidates = followups.candidates as unknown as Array<{ events: unknown[] }>;
    candidates[0]!.events = [];
    const plan = comporOwnerDaEntradaTelegram(entrada({ followups }));
    expect(() => prepararPassosFollowupDaEntradaTelegram(plan, "2026-12-05T13:00:00.000Z")).toThrow(
      "telegram_response_owner_followup_revision_invalid",
    );
  });

  it("recusa plano copiado fora do compositor confiável", () => {
    const plan = comporOwnerDaEntradaTelegram(entrada());
    const copy = { ...plan };
    expect(() => prepararPassosFollowupDaEntradaTelegram(copy, "2026-12-05T13:00:00.000Z")).toThrow(
      "telegram_response_owner_plan_not_composed",
    );
  });

  it("aplica os gates terminais antes de qualquer owner automático", () => {
    const result = comporOwnerDaEntradaTelegram(
      entrada({ terminal_gate: "captured_satisfaction", followups: batch([]) }),
    );
    expect(result.owner).toEqual({ kind: "none", reason: "captured_satisfaction" });
  });

  it("preserva atendimento humano e não deixa menu ou IA disputar a conversa", () => {
    const result = comporOwnerDaEntradaTelegram(
      entrada({
        ai_eligibility: {
          organization_id: IDS.organization,
          contact_id: IDS.contact,
          conversation_id: IDS.conversation,
          channel_session_id: IDS.session,
          decision: decisao({ permite: false, motivo: "conversa_de_humano" }),
        },
      }),
    );
    expect(result.owner).toEqual({ kind: "human", reason: "conversation_has_human_owner" });
  });

  it("mantém a precedência do follow-up sobre humano e menu", async () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    const result = comporOwnerDaEntradaTelegram(
      entrada({
        ai_eligibility: {
          organization_id: IDS.organization,
          contact_id: IDS.contact,
          conversation_id: IDS.conversation,
          channel_session_id: IDS.session,
          decision: decisao({ permite: false, motivo: "conversa_de_humano" }),
        },
        menu_preparation: await preparacaoDeMenu(),
        followups,
      }),
    );
    expect(result.owner).toEqual({ kind: "followup_batch", enrollment_ids: ["enrollment-a"] });
  });

  it("usa o passo de uma preparação real do menu antes do agent-engine", async () => {
    const result = comporOwnerDaEntradaTelegram(
      entrada({ menu_preparation: await preparacaoDeMenu() }),
    );
    expect(result.owner).toEqual({ kind: "menu", step: "enviar_menu" });
  });

  it("recusa replay até o caller recuperar o receipt persistido do owner", () => {
    expect(() => comporOwnerDaEntradaTelegram(entrada({ is_replay: true }))).toThrow(
      "telegram_response_owner_replay_requires_persisted_receipt",
    );
  });

  it("só seleciona agent-engine quando o gate canônico permite", () => {
    const permitido = comporOwnerDaEntradaTelegram(entrada());
    const negado = comporOwnerDaEntradaTelegram(
      entrada({
        ai_eligibility: {
          organization_id: IDS.organization,
          contact_id: IDS.contact,
          conversation_id: IDS.conversation,
          channel_session_id: IDS.session,
          decision: decisao({ permite: false, motivo: "force_human" }),
        },
      }),
    );
    expect(permitido.owner).toEqual({ kind: "agent_engine" });
    expect(negado.owner).toEqual({ kind: "none", reason: "ai_ineligible:force_human" });
  });

  it("respeita o gate de canal desativado antes de follow-up, menu e dispatch", () => {
    const result = comporOwnerDaEntradaTelegram(
      entrada({
        ai_eligibility: {
          organization_id: IDS.organization,
          contact_id: IDS.contact,
          conversation_id: IDS.conversation,
          channel_session_id: IDS.session,
          decision: decisao({ permite: false, motivo: "canal_desativado" }),
        },
        followups: batch([
          { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
        ]),
      }),
    );
    expect(result.owner).toEqual({ kind: "none", reason: "canal_desativado" });
  });

  it("falha fechado se evidência ou decisão não corresponderem ao inbound e tenant", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    followups.inbound = { ...inbound, message_id: "another-message" };
    expect(() => comporOwnerDaEntradaTelegram(entrada({ followups }))).toThrow(
      "telegram_response_owner_inbound_scope_invalid",
    );
    expect(() =>
      comporOwnerDaEntradaTelegram(
        entrada({
          ai_eligibility: {
            organization_id: IDS.organization,
            contact_id: IDS.contact,
            conversation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            channel_session_id: IDS.session,
            decision: aiPermitida,
          },
        }),
      ),
    ).toThrow("telegram_response_owner_inbound_scope_invalid");
  });

  it("recusa snapshot de candidato que diverge da enrollment classificada", () => {
    const followups = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    followups.candidates[0]!.enrollment = {
      ...followups.candidates[0]!.enrollment,
      contact_id: IDS.twin,
    };
    expect(() => comporOwnerDaEntradaTelegram(entrada({ followups }))).toThrow(
      "telegram_response_owner_candidate_scope_invalid",
    );
  });

  it("falha fechado se faltar decisão ou classificação de qualquer enrollment", () => {
    const missingEvaluation = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    missingEvaluation.evaluations = [] as never;
    expect(() => comporOwnerDaEntradaTelegram(entrada({ followups: missingEvaluation }))).toThrow(
      "telegram_response_owner_evaluation_incomplete",
    );

    const missingClassification = batch([
      { id: "enrollment-a", contactId: IDS.contact, evaluation: avaliacaoTurn("a") },
    ]);
    missingClassification.candidates = [];
    missingClassification.evaluations = [];
    expect(() =>
      comporOwnerDaEntradaTelegram(entrada({ followups: missingClassification })),
    ).toThrow("telegram_response_owner_candidate_classification_incomplete");
  });
});
