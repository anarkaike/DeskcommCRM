import { describe, expect, it } from "vitest";

import {
  REPEAT_BODY_BRANCH_ID,
  REPEAT_DONE_BRANCH_ID,
  type FlowEdge,
  type FlowNode,
} from "@/lib/followup/graph-schema";
import type { EnrollmentRow, LeadFacts } from "@/lib/followup/node-handlers";
import type { TelegramInboundReplyEvidence } from "@/lib/followup/telegram-match-reply-loader";
import {
  avaliarContinuacaoFollowupTelegram,
  type TelegramContinuationCandidate,
} from "@/lib/followup/telegram-followup-continuation";

const now = new Date("2026-12-06T12:00:00.000Z");
const matchNode = {
  id: "reply",
  type: "match_reply",
  label: "Resposta",
  position: { x: 0, y: 0 },
  config: {
    branches: [{ id: "yes", label: "Sim", pattern: "sim", op: "eq" }],
    grace_timeout_ms: 900_000,
  },
} as FlowNode;

function node(
  type: string,
  id: string,
  label: string,
  config: Record<string, unknown> = {},
): FlowNode {
  return { id, type, label, position: { x: 0, y: 0 }, config } as FlowNode;
}

function edge(
  source: string,
  target: string,
  condition: FlowEdge["condition"] = { type: "always" },
): FlowEdge {
  return { id: `${source}-${target}`, source, target, condition, priority: 0 } as FlowEdge;
}

function fixture(
  nodes: FlowNode[],
  edges: FlowEdge[],
  entryNode: FlowNode = matchNode,
): TelegramContinuationCandidate {
  const enrollment = {
    id: "enrollment-1",
    organization_id: "org-1",
    pointer_id: "pointer-1",
    version_id: "version-1",
    contact_id: "contact-1",
    conversation_id: "conversation-1",
    current_node_id: "reply",
    status: "waiting_reply",
    next_eval_at: null,
    claimed_until: null,
    attempts: 0,
    max_attempts: 3,
    last_error: null,
    steps_taken: 2,
    outcome: null,
    cancel_reason: null,
    started_at: now.toISOString(),
    completed_at: null,
    updated_at: now.toISOString(),
  } as EnrollmentRow;
  const lead = {
    lead_stage: "new",
    tags: [],
    steps_taken: enrollment.steps_taken,
    last_outcome: null,
    custom_fields: {},
  } as LeadFacts;
  return {
    enrollment,
    node: entryNode as Extract<FlowNode, { type: "match_reply" }>,
    nodes,
    edges,
    lead,
    events: [],
  };
}

const inbound: TelegramInboundReplyEvidence = {
  organization_id: "org-1",
  contact_id: "contact-1",
  conversation_id: "conversation-1",
  channel_session_id: "session-1",
  message_id: "message-1",
  sent_at: "2026-12-06T12:00:01.000Z",
  text: "Sim",
};

function evaluate(nodes: FlowNode[], edges: FlowEdge[]) {
  const allEdges = nodes.length > 0 ? [edge("reply", nodes[0]!.id), ...edges] : edges;
  const candidate = fixture([matchNode, ...nodes], allEdges);
  return avaliarContinuacaoFollowupTelegram({
    candidate,
    allowed_contact_ids: ["contact-1"],
    inbound,
    clock: () => now,
  });
}

function evaluateWithAllowedContacts(
  nodes: FlowNode[],
  edges: FlowEdge[],
  allowed_contact_ids: string[],
) {
  const allEdges = nodes.length > 0 ? [edge("reply", nodes[0]!.id), ...edges] : edges;
  const candidate = fixture([matchNode, ...nodes], allEdges);
  return avaliarContinuacaoFollowupTelegram({
    candidate,
    allowed_contact_ids,
    inbound: { ...inbound, contact_id: "contact-merged" },
    clock: () => now,
  });
}

describe("avaliarContinuacaoFollowupTelegram", () => {
  it("usa a condição canônica e chega à ação de texto representável", () => {
    const condition = node("condition", "condition-1", "É novo?", {
      combinator: "and",
      checks: [{ field: "lead_stage", op: "eq", value: "new" }],
    });
    const action = node("action", "action-1", "Mensagem", {
      mode: "text",
      body: "Recebi sua resposta.",
    });
    const result = evaluate(
      [condition, action],
      [edge("condition-1", "action-1", { type: "cond_result", value: true })],
    );

    expect(result.action).toEqual({
      enrollment_id: "enrollment-1",
      step_index: 2,
      label: "Mensagem",
      kind: "fixed_text",
      text: "Recebi sua resposta.",
    });
    expect(result.metadata.path.map((item) => item.id)).toEqual(["condition-1", "action-1"]);
  });

  it("conta o match_reply antes de avaliar condições baseadas em steps_taken", () => {
    const condition = node("condition", "condition-steps", "Passos?", {
      combinator: "and",
      checks: [{ field: "steps_taken", op: "eq", value: 3 }],
    });
    const action = node("action", "action-steps", "Mensagem", { mode: "text", body: "Continuou" });
    const result = evaluate(
      [condition, action],
      [edge("condition-steps", "action-steps", { type: "cond_result", value: true })],
    );

    expect(result.action.kind).toBe("fixed_text");
  });

  it("aplica save_to ao snapshot antes de avaliar os nós seguintes", () => {
    const entry = {
      ...matchNode,
      config: { ...matchNode.config, save_to: { kind: "lead_custom", key: "answer" } },
    } as FlowNode;
    const nextReply = node("match_reply", "reply-confirm", "Confirmar valor?", {
      branches: [{ id: "yes", label: "Sim", pattern: "sim", op: "eq" }],
      grace_timeout_ms: 900_000,
      save_to: { kind: "lead_custom", key: "answer" },
      if_exists: "confirm",
    });
    const candidate = fixture([entry, nextReply], [edge("reply", "reply-confirm")], entry);
    const result = avaliarContinuacaoFollowupTelegram({
      candidate,
      allowed_contact_ids: ["contact-1"],
      inbound,
      clock: () => now,
    });

    expect(result.steps[0]?.materialization?.savedReply).toEqual({
      save_to: { kind: "lead_custom", key: "answer" },
      value: "Sim",
    });
    expect(result.steps.at(-1)?.result).toMatchObject({
      kind: "enqueue_turn",
      purpose: "send_message",
      fixed_body: expect.stringContaining("Sim"),
    });
  });

  it("simula eventos de repeat e permite voltar ao mesmo nó até a saída canônica", () => {
    const repeat = node("repeat", "repeat-1", "Repetir", { max_count: 5 });
    const condition = node("condition", "condition-1", "Continuar?", {
      combinator: "and",
      checks: [{ field: "lead_stage", op: "eq", value: "new" }],
    });
    const action = node("action", "action-1", "Pronto", { mode: "text", body: "Concluído" });
    const nodes = [matchNode, repeat, condition, action];
    const edges = [
      edge("reply", "repeat-1"),
      edge("repeat-1", "condition-1", { type: "branch", branch_id: REPEAT_BODY_BRANCH_ID }),
      edge("repeat-1", "action-1", { type: "branch", branch_id: REPEAT_DONE_BRANCH_ID }),
      edge("condition-1", "repeat-1", { type: "cond_result", value: true }),
    ];
    const candidate = fixture(nodes, edges);
    candidate.events = [
      { node_id: "repeat-1", idempotency_key: "seed", payload: { repeat_total: 2 } },
    ];
    const result = avaliarContinuacaoFollowupTelegram({
      candidate,
      allowed_contact_ids: ["contact-1"],
      inbound,
      clock: () => now,
    });

    expect(result.action.kind).toBe("fixed_text");
    expect(result.metadata.path.filter((item) => item.id === "repeat-1")).toHaveLength(3);
    expect(result.steps.filter((step) => step.node.id === "repeat-1")).toHaveLength(3);
  });

  it("materializa uma espera nova como no_outbound e preserva o próximo horário", () => {
    const wait = node("wait", "wait-1", "Aguardar", {
      mode: "fixed",
      duration_ms: 60_000,
    });
    const result = evaluate([wait], []);

    expect(result.action.kind).toBe("no_outbound");
    expect(result.steps.at(-1)?.result.kind).toBe("wait");
    expect(result.steps.at(-1)?.materialization?.patch.next_eval_at).toBe(
      "2026-12-06T12:01:00.000Z",
    );
  });

  it("preserva um efeito e não adivinha o estado para condição posterior", () => {
    const move = node("move_lead", "move-1", "Mover", { stage_id: "stage-won" });
    const condition = node("condition", "condition-1", "Está ganho?", {
      combinator: "and",
      checks: [{ field: "lead_stage", op: "eq", value: "won" }],
    });
    const action = node("action", "action-1", "Mensagem", { mode: "text", body: "Fechado." });
    const result = evaluate(
      [move, condition, action],
      [
        edge("move-1", "condition-1"),
        edge("condition-1", "action-1", { type: "cond_result", value: true }),
      ],
    );

    expect(result.action.kind).toBe("incompatible");
    expect(result.action.kind === "incompatible" && result.action.reason).toBe(
      "condition_reads_state_changed_by_prior_effect",
    );
    expect(result.metadata.effects).toEqual([move]);
    expect(result.metadata.stopping_node).toBe(condition);
  });

  it("aceita contatos mesclados somente quando pertencem à coorte autorizada", () => {
    const action = node("action", "action-1", "Mensagem", { mode: "text", body: "Olá" });
    const allowed = evaluateWithAllowedContacts([action], [], ["contact-1", "contact-merged"]);
    expect(allowed.action.kind).toBe("fixed_text");

    const denied = evaluateWithAllowedContacts([action], [], ["contact-1"]);
    expect(denied.action.kind).toBe("incompatible");
    expect(denied.action.kind === "incompatible" && denied.action.reason).toBe(
      "inbound_scope_mismatch",
    );
  });

  it.each([
    [
      "rotação",
      { mode: "text", body: "Olá", variacoes: ["Oi"] },
      "text_rotation_not_representable",
    ],
    [
      "mídia e legenda",
      { mode: "text", body: "Veja", media_url: "https://example.com/image.jpg" },
      "text_media_or_caption_not_representable",
    ],
    [
      "interpolação",
      { mode: "text", body: "Olá {{contact.name}}" },
      "text_interpolation_not_representable",
    ],
    [
      "template com variáveis",
      {
        mode: "template",
        template_id: "template-1",
        template_values: { "1": { kind: "contact_name" } },
      },
      "template_action_not_representable",
    ],
    [
      "fallback de IA",
      { mode: "ai_message", prompt_hint: "Agradeça", fallback_template_id: "template-1" },
      "ai_fallback_template_not_representable",
    ],
    [
      "interpolação de instrução IA",
      { mode: "ai_message", prompt_hint: "Use {{volta}}" },
      "ai_prompt_interpolation_not_representable",
    ],
  ])("retém os dados originais quando %s não cabe no planner", (_name, config, reason) => {
    const action = node("action", "action-1", "Mensagem", config as Record<string, unknown>);
    const result = evaluate([action], []);

    expect(result.action.kind).toBe("incompatible");
    expect(result.action.kind === "incompatible" && result.action.reason).toBe(reason);
    expect(result.metadata.stopping_node).toBe(action);
    expect(result.metadata.path).toEqual([action]);
  });

  it("retorna no_outbound em fim simples e preserva efeitos em vez de apagá-los", () => {
    const end = node("end", "end-1", "Fim", { outcome: "exhausted" });
    expect(evaluate([end], []).action.kind).toBe("no_outbound");

    const tag = node("edit_lead_tag", "tag-1", "Marcar", { operation: "add", tags: ["vip"] });
    const after = evaluate([tag, end], [edge("tag-1", "end-1")]);
    expect(after.action.kind).toBe("incompatible");
    expect(after.metadata.effects).toEqual([tag]);
    expect(after.metadata.stopping_node).toBe(end);
  });
});
