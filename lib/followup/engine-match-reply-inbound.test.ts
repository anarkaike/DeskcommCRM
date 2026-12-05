/**
 * Produção: o follow-up mandou o menu, o lead respondeu "1", e a mensagem
 * seguinte ficou presa. O `wait_started` ocupou `${nó}:${passo}` e o update
 * que incrementa `steps_taken` não pegou; o tick da resposta tenta
 * `node_advanced` com a mesma chave e era descartado. O `inbound_woke` ainda
 * regrava `updated_at`, então o piso do inbound escondia o "1".
 */
import { describe, expect, it, vi } from "vitest";

import {
  avancarEnrollmentAtivo,
  prepararMaterializacaoDoFollowup,
  type AdminClient,
  type TickDeps,
} from "./engine";
import {
  avaliarLoteMatchReplyInboundExato,
  avaliarMatchReplyInboundExato,
  avaliarNoComPropriedadeInbound,
  type EnrollmentEventRef,
  type EnrollmentRow,
} from "./node-handlers";
import type { FlowGraph, FlowNode } from "./graph-schema";

const NOW = new Date("2026-09-20T17:03:00.000Z");
const PARK = "2026-09-20T17:02:31.053Z";
const WAKE_AT = "2026-09-20T17:02:48.380Z";
const REPLY_AT = "2026-09-20T17:02:45.000Z";

const GRAFO = {
  nodes: [
    {
      id: "match_reply-1",
      type: "match_reply",
      config: {
        branches: [
          { id: "br_sim", op: "eq", label: "1", pattern: "1" },
          { id: "br_1", op: "eq", label: "2", pattern: "2" },
        ],
        grace_timeout_ms: 7_200_000,
      },
    },
    { id: "action-6", type: "action", config: { mode: "text", body: "menu" } },
    { id: "action-7", type: "action", config: { mode: "text", body: "agendar" } },
  ],
  edges: [
    {
      id: "e-sim",
      source: "match_reply-1",
      target: "action-7",
      priority: 0,
      condition: { type: "branch", branch_id: "br_sim" },
    },
    {
      id: "e-always",
      source: "match_reply-1",
      target: "action-6",
      priority: 0,
      condition: { type: "always" },
    },
  ],
} as unknown as FlowGraph;

function enrollment(): EnrollmentRow {
  return {
    id: "enr-1",
    organization_id: "org-1",
    pointer_id: "ptr-1",
    version_id: "ver-1",
    contact_id: "contact-1",
    conversation_id: null,
    current_node_id: "match_reply-1",
    status: "active",
    next_eval_at: WAKE_AT,
    claimed_until: null,
    attempts: 0,
    max_attempts: 5,
    last_error: null,
    steps_taken: 3,
    outcome: null,
    cancel_reason: null,
    started_at: PARK,
    completed_at: null,
    updated_at: NOW.toISOString(),
  };
}

const EVENTOS: EnrollmentEventRef[] = [
  {
    node_id: "match_reply-1",
    idempotency_key: "match_reply-1:3",
    event_type: "wait_started",
    payload: { wake_status: "waiting_reply", next_eval_at: "2026-09-20T19:02:31.053Z" },
  },
  {
    node_id: "match_reply-1",
    idempotency_key: "match_reply-1:3:wake",
    event_type: "inbound_woke",
    payload: {},
  },
];

describe("match_reply — resposta do lead após wait_started na mesma chave", () => {
  it("avança para o ramo do '1' mesmo com steps_taken desalinhado e updated_at depois da mensagem", async () => {
    const passos: Array<Record<string, unknown>> = [];
    const chaves = new Set(EVENTOS.map((e) => e.idempotency_key).filter((k): k is string => !!k));
    const inboundPorPiso: string[] = [];

    const db = {
      loadFlowGraph: vi.fn(async () => GRAFO),
      loadLeadFacts: vi.fn(async () => ({ lead_stage: null, tags: [] })),
      loadEnrollmentEvents: vi.fn(async () => EVENTOS),
      loadLastInboundBody: vi.fn(
        async (_org: string, _c: string, _conv: string | null, naoAntesDe?: string | null) => {
          inboundPorPiso.push(naoAntesDe ?? "");
          if (!naoAntesDe || REPLY_AT >= naoAntesDe) return "1";
          return null;
        },
      ),
      loadFlowPointerName: vi.fn(async () => null),
      insertEnrollmentEvent: vi.fn(async (event: { idempotency_key: string }) => {
        if (chaves.has(event.idempotency_key)) return { inserted: false };
        chaves.add(event.idempotency_key);
        return { inserted: true };
      }),
      updateEnrollment: vi.fn(async (_id: string, _org: string, patch: Record<string, unknown>) => {
        passos.push(patch);
      }),
    } as unknown as AdminClient;

    const deps: TickDeps = { db, clock: () => NOW, enqueueJob: async () => {} };
    await avancarEnrollmentAtivo(deps, enrollment());

    expect(inboundPorPiso[0]).toBe(PARK);
    expect(passos.some((p) => p.current_node_id === "action-7")).toBe(true);
    expect(passos.some((p) => p.current_node_id === "action-6")).toBe(false);
  });

  it("espera recém-estacionada + inbound_woke sem texto desta pergunta não dispara ALWAYS nem no_reply", async () => {
    // Produção: o "." não casou 1/2/3, o ALWAYS reenviou o menu, o kick
    // acordou a espera nova com a mesma mensagem, e occupancy+ALWAYS
    // despejou três menus + o timeout no mesmo request.
    const passos: Array<Record<string, unknown>> = [];
    const chaves = new Set(["match_reply-1:6", "match_reply-1:6:wake"]);
    const eventos: EnrollmentEventRef[] = [
      {
        node_id: "match_reply-1",
        idempotency_key: "match_reply-1:6",
        event_type: "wait_started",
        payload: { wake_status: "waiting_reply", next_eval_at: "2026-09-20T21:35:47.000Z" },
      },
      {
        node_id: "match_reply-1",
        idempotency_key: "match_reply-1:6:wake",
        event_type: "inbound_woke",
        payload: {},
      },
    ];

    const db = {
      loadFlowGraph: vi.fn(async () => GRAFO),
      loadLeadFacts: vi.fn(async () => ({ lead_stage: null, tags: [] })),
      loadEnrollmentEvents: vi.fn(async () => eventos),
      loadLastInboundBody: vi.fn(async () => null),
      loadFlowPointerName: vi.fn(async () => null),
      insertEnrollmentEvent: vi.fn(async (event: { idempotency_key: string }) => {
        if (chaves.has(event.idempotency_key)) return { inserted: false };
        chaves.add(event.idempotency_key);
        return { inserted: true };
      }),
      updateEnrollment: vi.fn(async (_id: string, _org: string, patch: Record<string, unknown>) => {
        passos.push(patch);
      }),
    } as unknown as AdminClient;

    const deps: TickDeps = { db, clock: () => NOW, enqueueJob: async () => {} };
    await avancarEnrollmentAtivo(deps, {
      ...enrollment(),
      steps_taken: 6,
      next_eval_at: NOW.toISOString(),
    });

    expect(passos.some((p) => p.current_node_id === "action-6")).toBe(false);
    expect(passos.some((p) => p.current_node_id === "action-7")).toBe(false);
    expect(passos.some((p) => p.status === "waiting_reply")).toBe(true);
  });

  it("occupancy sem inbound e sem timeout não cai em no_reply", async () => {
    const passos: Array<Record<string, unknown>> = [];
    const chaves = new Set(["match_reply-1:3"]);
    const eventos: EnrollmentEventRef[] = [
      {
        node_id: "match_reply-1",
        idempotency_key: "match_reply-1:3",
        event_type: "wait_started",
        payload: { wake_status: "waiting_reply", next_eval_at: "2026-09-20T21:35:47.000Z" },
      },
    ];

    const db = {
      loadFlowGraph: vi.fn(async () => GRAFO),
      loadLeadFacts: vi.fn(async () => ({ lead_stage: null, tags: [] })),
      loadEnrollmentEvents: vi.fn(async () => eventos),
      loadLastInboundBody: vi.fn(async () => null),
      loadFlowPointerName: vi.fn(async () => null),
      insertEnrollmentEvent: vi.fn(async (event: { idempotency_key: string }) => {
        if (chaves.has(event.idempotency_key)) return { inserted: false };
        chaves.add(event.idempotency_key);
        return { inserted: true };
      }),
      updateEnrollment: vi.fn(async (_id: string, _org: string, patch: Record<string, unknown>) => {
        passos.push(patch);
      }),
    } as unknown as AdminClient;

    const deps: TickDeps = { db, clock: () => NOW, enqueueJob: async () => {} };
    await avancarEnrollmentAtivo(deps, { ...enrollment(), steps_taken: 8 });

    expect(passos.some((p) => p.current_node_id === "action-6")).toBe(false);
    expect(passos.some((p) => p.status === "waiting_reply")).toBe(true);
  });
});

describe("decisão de inbound do match_reply", () => {
  const no = GRAFO.nodes[0]!;
  const entrada = (opts: { body: string; wokeEarly: boolean; saveTo?: boolean }) => {
    const node = opts.saveTo
      ? ({
          ...no,
          config: { ...no.config, save_to: { kind: "contact_name" } },
        } as typeof no)
      : no;
    return avaliarNoComPropriedadeInbound({
      node: node as never,
      edges: GRAFO.edges as never,
      enrollment: enrollment(),
      lead: { lead_stage: null, tags: [], contact_name: null, custom_fields: {} } as never,
      clock: () => NOW,
      waitElapsed: true,
      wokeEarly: opts.wokeEarly,
      lastInboundBody: opts.body,
    });
  };

  it("classifica texto que casa e texto que cai no fallback como turn do follow-up", () => {
    const match = entrada({ body: "1", wokeEarly: true });
    const fallback = entrada({ body: "talvez depois", wokeEarly: true });

    expect(match).toMatchObject({
      match_reply: "turn",
      result: { kind: "advance", next_node_id: "action-7" },
    });
    expect(fallback).toMatchObject({
      match_reply: "turn",
      result: { kind: "advance", next_node_id: "action-6" },
    });
  });

  it("mídia que acorda uma espera segue o caminho de resposta, mas captação sem texto continua esperando", () => {
    const media = entrada({ body: "", wokeEarly: true });
    const capture = entrada({ body: "", wokeEarly: true, saveTo: true });

    expect(media).toMatchObject({
      match_reply: "turn",
      result: { kind: "advance", next_node_id: "action-6" },
    });
    expect(capture).toMatchObject({
      match_reply: "no_turn",
      result: { kind: "wait", wake_status: "waiting_reply" },
    });
  });

  it("timeout sem inbound não escolhe o follow-up e nós diferentes não se aplicam", () => {
    const timeout = entrada({ body: "", wokeEarly: false });
    const wait = avaliarNoComPropriedadeInbound({
      node: { id: "wait-1", type: "wait", config: { mode: "fixed", duration_ms: 1000 } } as never,
      edges: [
        {
          id: "always",
          source: "wait-1",
          target: "action-6",
          priority: 0,
          condition: { type: "always" },
        },
      ] as never,
      enrollment: enrollment(),
      lead: { lead_stage: null, tags: [] } as never,
      clock: () => NOW,
      waitElapsed: true,
      wokeEarly: false,
    });

    expect(timeout.match_reply).toBe("no_turn");
    expect(wait.match_reply).toBe("not_applicable");
  });

  it("usa somente a evidência da mensagem recebida e respeita o limite sent_at >= updated_at", () => {
    const enrollmentWaiting = {
      ...enrollment(),
      status: "waiting_reply",
      updated_at: PARK,
    } as EnrollmentRow;
    const exact = (sent_at: string) =>
      avaliarMatchReplyInboundExato({
        node: no as never,
        edges: GRAFO.edges as never,
        enrollment: enrollmentWaiting,
        lead: { lead_stage: null, tags: [], contact_name: null, custom_fields: {} } as never,
        clock: () => NOW,
        inbound: { message_id: "message-1", sent_at, text: "1" },
      });

    expect(exact(PARK)).toMatchObject({
      eligible: true,
      message_id: "message-1",
      match_reply: "turn",
      result: { kind: "advance", next_node_id: "action-7" },
    });
    expect(exact("2026-09-20T17:02:30.000Z")).toMatchObject({
      eligible: false,
      match_reply: "no_turn",
      reason: "message_before_wait",
    });

    const enrollmentWithMicros = {
      ...enrollmentWaiting,
      updated_at: "2026-09-20T17:02:31.123456Z",
    };
    const oneMicrosecondOlder = avaliarMatchReplyInboundExato({
      node: no as never,
      edges: GRAFO.edges as never,
      enrollment: enrollmentWithMicros,
      lead: { lead_stage: null, tags: [], contact_name: null, custom_fields: {} } as never,
      clock: () => NOW,
      inbound: { message_id: "message-old", sent_at: "2026-09-20T17:02:31.123455Z", text: "1" },
    });
    expect(oneMicrosecondOlder).toMatchObject({ eligible: false, reason: "message_before_wait" });
  });
});

describe("materialização canônica de resultado do follow-up", () => {
  it("produz o evento e patch de avanço compartilháveis com o adapter claim-aware", () => {
    const waiting = {
      ...enrollment(),
      status: "waiting_reply",
      current_node_id: "match_reply-1",
      updated_at: PARK,
    } as EnrollmentRow;
    const node = GRAFO.nodes[0] as unknown as FlowNode;
    const result = {
      kind: "advance",
      next_node_id: "action-7",
      next_eval_at: new Date("2026-09-20T17:04:00.000Z"),
    } as const;

    const prepared = prepararMaterializacaoDoFollowup({
      enrollment: waiting,
      node,
      result,
      times: { updated_at: "2026-09-20T17:03:00.000Z" },
      inboundReply: "1",
      events: [],
    });

    expect(prepared.step).toEqual({
      node_id: "match_reply-1",
      idempotency_key: "match_reply-1:3",
      event_type: "node_advanced",
      payload: { next_node_id: "action-7" },
    });
    expect(prepared.patch).toEqual({
      steps_taken: 4,
      claimed_until: null,
      updated_at: "2026-09-20T17:03:00.000Z",
      current_node_id: "action-7",
      status: "active",
      next_eval_at: "2026-09-20T17:04:00.000Z",
    });
    expect(prepared.savedReply).toBeNull();
  });

  it("prepara save_to usando a mesma regra do applyResult", () => {
    const waiting = {
      ...enrollment(),
      status: "waiting_reply",
      current_node_id: "match_reply-1",
      updated_at: PARK,
    } as EnrollmentRow;
    const original = GRAFO.nodes[0] as unknown as FlowNode;
    const node = {
      ...original,
      config: { ...original.config, save_to: { kind: "contact_name" } },
    } as FlowNode;

    const prepared = prepararMaterializacaoDoFollowup({
      enrollment: waiting,
      node,
      result: {
        kind: "advance",
        next_node_id: "action-7",
        next_eval_at: new Date("2026-09-20T17:04:00.000Z"),
      },
      times: { updated_at: "2026-09-20T17:03:00.000Z" },
      inboundReply: "Ana",
      events: [],
    });

    expect(prepared.savedReply).toEqual({
      save_to: { kind: "contact_name" },
      value: "Ana",
    });
  });
});

describe("avaliação em lote de respostas Telegram para match_reply", () => {
  it("avalia todas as enrollments waiting_reply de contatos gêmeos, na mesma mensagem e em ordem estável", () => {
    const principal = {
      ...enrollment(),
      id: "enr-b",
      contact_id: "contact-principal",
      status: "waiting_reply",
      updated_at: PARK,
    } as EnrollmentRow;
    const gemea = {
      ...enrollment(),
      id: "enr-a",
      contact_id: "contact-gemea",
      status: "waiting_reply",
      updated_at: PARK,
    } as EnrollmentRow;
    const node = GRAFO.nodes[0] as unknown as FlowNode;
    const lead = {
      lead_stage: null,
      tags: [],
      steps_taken: 3,
      last_outcome: null,
      custom_fields: {},
    } as never;

    const result = avaliarLoteMatchReplyInboundExato({
      organization_id: "org-1",
      allowed_contact_ids: ["contact-principal", "contact-gemea"],
      inbound: { message_id: "telegram-message-1", sent_at: REPLY_AT, text: "1" },
      clock: () => NOW,
      candidates: [
        { enrollment: principal, node, edges: GRAFO.edges as never, lead },
        { enrollment: gemea, node, edges: GRAFO.edges as never, lead },
      ],
    });

    expect(
      result.map(({ enrollment_id, contact_id, evaluation }) => ({
        enrollment_id,
        contact_id,
        eligible: evaluation.eligible,
        match_reply: evaluation.match_reply,
        ...(evaluation.eligible
          ? {
              next_node_id:
                evaluation.result.kind === "advance" ? evaluation.result.next_node_id : null,
            }
          : {}),
      })),
    ).toEqual([
      {
        enrollment_id: "enr-a",
        contact_id: "contact-gemea",
        eligible: true,
        match_reply: "turn",
        next_node_id: "action-7",
      },
      {
        enrollment_id: "enr-b",
        contact_id: "contact-principal",
        eligible: true,
        match_reply: "turn",
        next_node_id: "action-7",
      },
    ]);
  });

  it("falha fechado para tenant ou contato fora do conjunto autorizado e mantém o piso temporal", () => {
    const valid = {
      ...enrollment(),
      status: "waiting_reply",
      updated_at: "2026-09-20T17:02:45.000001Z",
    } as EnrollmentRow;
    const wrongTenant = { ...valid, id: "enr-wrong-org", organization_id: "org-2" };
    const wrongContact = { ...valid, id: "enr-wrong-contact", contact_id: "contact-outsider" };
    const node = GRAFO.nodes[0] as unknown as FlowNode;
    const lead = {
      lead_stage: null,
      tags: [],
      steps_taken: 3,
      last_outcome: null,
      custom_fields: {},
    } as never;

    const result = avaliarLoteMatchReplyInboundExato({
      organization_id: "org-1",
      allowed_contact_ids: ["contact-1"],
      inbound: { message_id: "telegram-message-1", sent_at: REPLY_AT, text: "1" },
      clock: () => NOW,
      candidates: [
        { enrollment: wrongTenant, node, edges: GRAFO.edges as never, lead },
        { enrollment: wrongContact, node, edges: GRAFO.edges as never, lead },
        { enrollment: valid, node, edges: GRAFO.edges as never, lead },
      ],
    });

    expect(
      result.map(({ enrollment_id, evaluation }) => ({
        enrollment_id,
        eligible: evaluation.eligible,
        reason: evaluation.eligible ? null : evaluation.reason,
      })),
    ).toEqual([
      { enrollment_id: "enr-1", eligible: false, reason: "message_before_wait" },
      { enrollment_id: "enr-wrong-contact", eligible: false, reason: "candidate_scope_mismatch" },
      { enrollment_id: "enr-wrong-org", eligible: false, reason: "candidate_scope_mismatch" },
    ]);
  });
});
