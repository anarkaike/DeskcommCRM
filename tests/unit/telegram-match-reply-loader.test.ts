import { describe, expect, it, vi } from "vitest";

import type { EnrollmentRow } from "@/lib/followup/node-handlers";
import {
  carregarSnapshotsMatchReplyTelegram,
  createSupabaseMatchReplyTelegramSnapshotSource,
  carregarEAvaliarLoteMatchReplyTelegram,
  type MatchReplyTelegramSnapshotSource,
} from "@/lib/followup/telegram-match-reply-loader";
import type { AdminClient } from "@/lib/followup/engine";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { FlowEdge, FlowGraph, FlowNode } from "@/lib/followup/graph-schema";

const ORG = "org-1";
const CONTACT = "contact-1";

function enrollment(id: string, contactId = CONTACT): EnrollmentRow {
  return {
    id,
    organization_id: ORG,
    pointer_id: "pointer-1",
    version_id: "version-1",
    contact_id: contactId,
    conversation_id: null,
    current_node_id: "node-1",
    status: "waiting_reply",
    next_eval_at: null,
    claimed_until: null,
    attempts: 0,
    max_attempts: 3,
    last_error: null,
    steps_taken: 1,
    outcome: null,
    cancel_reason: null,
    started_at: "2026-12-01T00:00:00Z",
    completed_at: null,
    updated_at: "2026-12-01T00:00:00Z",
  };
}

function fonte(rows: EnrollmentRow[], pageSize: number): MatchReplyTelegramSnapshotSource {
  return {
    async loadInboundEvidence(reference) {
      return { ...reference, sent_at: "2026-12-05T12:00:01.000Z", text: "Sim" };
    },
    async resolveContactIds() {
      return [CONTACT, "contact-twin"];
    },
    async listWaitingReplyPage(_org, contactIds, afterId, limit) {
      expect(contactIds).toEqual([CONTACT, "contact-twin"]);
      expect(limit).toBe(pageSize);
      return rows.filter((row) => !afterId || row.id > afterId).slice(0, limit);
    },
    async loadSnapshot(row) {
      return {
        enrollment: row,
        node: {} as never,
        nodes: [],
        edges: [],
        lead: {},
        events: [],
      } as never;
    },
  };
}

describe("carregarSnapshotsMatchReplyTelegram", () => {
  it("percorre todas as páginas e mantém ordem determinística sem truncar", async () => {
    const rows = [enrollment("a"), enrollment("b", "contact-twin"), enrollment("c")];
    const source = fonte(rows, 2);
    const list = vi.spyOn(source, "listWaitingReplyPage");

    const resultado = await carregarSnapshotsMatchReplyTelegram(source, {
      organization_id: ORG,
      contact_id: CONTACT,
      page_size: 2,
    });

    expect(resultado.allowed_contact_ids).toEqual([CONTACT, "contact-twin"]);
    expect(resultado.enrollments.map((row) => row.id)).toEqual(["a", "b", "c"]);
    expect(resultado.non_match_reply_enrollment_ids).toEqual([]);
    expect(resultado.candidates.map((candidate) => candidate.enrollment.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls.map((call) => call[2])).toEqual([null, "b"]);
  });

  it("classifica explicitamente cada waiting_reply fora de match_reply", async () => {
    const rows = [enrollment("a"), enrollment("b", "contact-twin")];
    const source = fonte(rows, 2);
    vi.spyOn(source, "loadSnapshot").mockImplementation(async (row) =>
      row.id === "b"
        ? null
        : ({
            enrollment: row,
            node: {} as never,
            nodes: [],
            edges: [],
            lead: {},
            events: [],
          } as never),
    );

    const resultado = await carregarSnapshotsMatchReplyTelegram(source, {
      organization_id: ORG,
      contact_id: CONTACT,
      page_size: 2,
    });

    expect(resultado.enrollments.map((row) => row.id)).toEqual(["a", "b"]);
    expect(resultado.candidates.map((candidate) => candidate.enrollment.id)).toEqual(["a"]);
    expect(resultado.non_match_reply_enrollment_ids).toEqual(["b"]);
  });

  it("falha fechado se a paginação devolver linha fora do tenant ou dos contatos gêmeos", async () => {
    const source = fonte([], 2);
    vi.spyOn(source, "listWaitingReplyPage").mockResolvedValueOnce([
      { ...enrollment("a"), organization_id: "other-org" },
    ]);

    await expect(
      carregarSnapshotsMatchReplyTelegram(source, {
        organization_id: ORG,
        contact_id: CONTACT,
        page_size: 2,
      }),
    ).rejects.toThrow("telegram_followup_candidate_scope_invalid");
  });

  it("falha fechado diante de página fora de ordem em vez de avançar cursor e omitir linhas", async () => {
    const source = fonte([], 2);
    vi.spyOn(source, "listWaitingReplyPage").mockResolvedValueOnce([
      enrollment("b"),
      enrollment("a"),
    ]);

    await expect(
      carregarSnapshotsMatchReplyTelegram(source, {
        organization_id: ORG,
        contact_id: CONTACT,
        page_size: 2,
      }),
    ).rejects.toThrow("telegram_followup_candidate_page_invalid");
  });

  it("propaga falha de leitura de qualquer página", async () => {
    const source = fonte([enrollment("a")], 1);
    vi.spyOn(source, "listWaitingReplyPage").mockRejectedValueOnce(
      new Error("database unavailable"),
    );

    await expect(
      carregarSnapshotsMatchReplyTelegram(source, {
        organization_id: ORG,
        contact_id: CONTACT,
        page_size: 1,
      }),
    ).rejects.toThrow("database unavailable");
  });

  it("adapter Supabase aplica tenant, status, contatos, cursor e limite por página", async () => {
    const trace: Array<[string, ...unknown[]]> = [];
    const builder = {
      select: (...args: unknown[]) => (trace.push(["select", ...args]), builder),
      eq: (...args: unknown[]) => (trace.push(["eq", ...args]), builder),
      in: (...args: unknown[]) => (trace.push(["in", ...args]), builder),
      order: (...args: unknown[]) => (trace.push(["order", ...args]), builder),
      limit: (...args: unknown[]) => (trace.push(["limit", ...args]), builder),
      gt: (...args: unknown[]) => (trace.push(["gt", ...args]), builder),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: [], error: null }).then(resolve, reject),
    };
    const admin = {
      from: (table: string) => (trace.push(["from", table]), builder),
    } as unknown as SupabaseClient;
    const source = createSupabaseMatchReplyTelegramSnapshotSource(admin, {} as AdminClient);

    await source.listWaitingReplyPage(ORG, [CONTACT, "contact-twin"], "cursor-id", 37);

    expect(trace).toEqual([
      ["from", "followup_enrollments"],
      ["select", "*"],
      ["eq", "organization_id", ORG],
      ["eq", "status", "waiting_reply"],
      ["in", "contact_id", [CONTACT, "contact-twin"]],
      ["order", "id", { ascending: true }],
      ["limit", 37],
      ["gt", "id", "cursor-id"],
    ]);
  });

  it("adapter Supabase lê a linha inbound pelo escopo completo da mensagem", async () => {
    const trace: Array<[string, ...unknown[]]> = [];
    const responses: Record<string, { data: unknown; error: null }> = {
      messages: {
        data: {
          id: "telegram-message-1",
          organization_id: ORG,
          contact_id: CONTACT,
          conversation_id: "conversation-1",
          channel_session_id: "session-1",
          direction: "inbound",
          sent_at: "2026-12-05T12:00:01.000Z",
          body: "Sim",
        },
        error: null,
      },
      channel_sessions: { data: { provider: "telegram" }, error: null },
      conversations: {
        data: { channel: "telegram", channel_session_id: "session-1" },
        error: null,
      },
    };
    const admin = {
      from: (table: string) => {
        trace.push(["from", table]);
        type Builder = {
          select(...args: unknown[]): Builder;
          eq(...args: unknown[]): Builder;
          maybeSingle(): Promise<{ data: unknown; error: null }>;
        };
        const builder: Builder = {
          select: (...args) => (trace.push([table, "select", ...args]), builder),
          eq: (...args) => (trace.push([table, "eq", ...args]), builder),
          maybeSingle: async () => responses[table]!,
        };
        return builder;
      },
    } as unknown as SupabaseClient;
    const source = createSupabaseMatchReplyTelegramSnapshotSource(admin, {} as AdminClient);
    const reference = {
      organization_id: ORG,
      contact_id: CONTACT,
      conversation_id: "conversation-1",
      channel_session_id: "session-1",
      message_id: "telegram-message-1",
    };

    await expect(source.loadInboundEvidence(reference)).resolves.toEqual({
      ...reference,
      sent_at: "2026-12-05T12:00:01.000Z",
      text: "Sim",
    });
    expect(trace).toEqual([
      ["from", "messages"],
      [
        "messages",
        "select",
        "id, organization_id, contact_id, conversation_id, channel_session_id, direction, sent_at, body",
      ],
      ["messages", "eq", "id", "telegram-message-1"],
      ["messages", "eq", "organization_id", ORG],
      ["messages", "eq", "contact_id", CONTACT],
      ["messages", "eq", "conversation_id", "conversation-1"],
      ["messages", "eq", "channel_session_id", "session-1"],
      ["messages", "eq", "direction", "inbound"],
      ["from", "channel_sessions"],
      ["channel_sessions", "select", "provider"],
      ["channel_sessions", "eq", "organization_id", ORG],
      ["channel_sessions", "eq", "id", "session-1"],
      ["from", "conversations"],
      ["conversations", "select", "channel, channel_session_id"],
      ["conversations", "eq", "organization_id", ORG],
      ["conversations", "eq", "id", "conversation-1"],
      ["conversations", "eq", "contact_id", CONTACT],
    ]);

    responses.channel_sessions = { data: { provider: "waha" }, error: null };
    await expect(source.loadInboundEvidence(reference)).rejects.toThrow(
      "telegram_inbound_channel_scope_invalid",
    );
  });

  it("adapter carrega grafo/fatos/eventos e não chama métodos de persistência", async () => {
    const efeitos = vi.fn();
    const enrollmentRow = enrollment("snapshot-row");
    const graph = {
      nodes: [
        {
          id: "node-1",
          type: "match_reply",
          config: { branches: [], grace_timeout_ms: 60_000 },
        },
      ],
      edges: [],
    } as unknown as FlowGraph;
    const followup = {
      loadFlowGraph: vi.fn(async () => graph),
      loadFunisDasEtapas: vi.fn(async () => []),
      loadLeadFacts: vi.fn(async () => ({
        lead_stage: null,
        tags: ["cliente"],
        contact_name: "Contato",
        custom_fields: { interesse: "produto" },
      })),
      loadEnrollmentEvents: vi.fn(async () => [
        {
          node_id: "node-1",
          idempotency_key: "node-1:1",
          event_type: "ai_classified",
          payload: { class: "interessado" },
        },
      ]),
      applyEnrollmentStep: efeitos,
      updateEnrollment: efeitos,
      insertEnrollmentEvent: efeitos,
      persistirRespostaFollowup: efeitos,
    } as unknown as AdminClient;
    const source = createSupabaseMatchReplyTelegramSnapshotSource({} as SupabaseClient, followup);

    const snapshot = await source.loadSnapshot(enrollmentRow);

    expect(snapshot).toMatchObject({
      enrollment: enrollmentRow,
      node: { id: "node-1", type: "match_reply" },
      events: [
        {
          node_id: "node-1",
          idempotency_key: "node-1:1",
          event_type: "ai_classified",
          payload: { class: "interessado" },
        },
      ],
      lead: {
        tags: ["cliente"],
        contact_name: "Contato",
        custom_fields: { interesse: "produto" },
        last_outcome: "interessado",
      },
    });
    expect(followup.loadFlowGraph).toHaveBeenCalledOnce();
    expect(followup.loadLeadFacts).toHaveBeenCalledOnce();
    expect(followup.loadEnrollmentEvents).toHaveBeenCalledOnce();
    expect(efeitos).not.toHaveBeenCalled();
  });

  it("leva a evidência exata da mensagem ao matcher canônico sem produzir efeitos", async () => {
    const row = enrollment("enrollment-match");
    const source = fonte([row], 1);
    const loadSnapshot = vi.fn(async (enrollmentRow: EnrollmentRow) => ({
      enrollment: enrollmentRow,
      node: {
        id: "node-1",
        type: "match_reply",
        config: {
          branches: [{ id: "branch-yes", op: "eq", label: "Sim", pattern: "sim" }],
          grace_timeout_ms: 60_000,
        },
      } as Extract<FlowNode, { type: "match_reply" }>,
      nodes: [
        {
          id: "node-1",
          type: "match_reply",
          config: {
            branches: [{ id: "branch-yes", op: "eq", label: "Sim", pattern: "sim" }],
            grace_timeout_ms: 60_000,
          },
        } as FlowNode,
        {
          id: "next-node",
          type: "end",
          label: "Fim",
          position: { x: 0, y: 0 },
          config: { outcome: "exhausted" },
        } as FlowNode,
      ],
      edges: [
        {
          id: "edge-yes",
          source: "node-1",
          target: "next-node",
          priority: 0,
          condition: { type: "branch", branch_id: "branch-yes" },
        },
      ] as FlowEdge[],
      lead: { lead_stage: null, tags: [], steps_taken: 1, last_outcome: null },
      events: [],
    }));
    source.loadSnapshot = loadSnapshot;
    const inbound = {
      organization_id: ORG,
      contact_id: CONTACT,
      conversation_id: "conversation-1",
      channel_session_id: "session-1",
      message_id: "telegram-message-1",
    };
    const clock = () => new Date("2026-12-05T12:00:02.000Z");

    const resultado = await carregarEAvaliarLoteMatchReplyTelegram(source, {
      organization_id: ORG,
      contact_id: CONTACT,
      inbound,
      clock,
      page_size: 1,
    });

    expect(resultado.evaluations).toHaveLength(1);
    expect(resultado.inbound).toEqual({
      ...inbound,
      sent_at: "2026-12-05T12:00:01.000Z",
      text: "Sim",
    });
    expect(resultado.evaluations[0]).toMatchObject({
      enrollment_id: "enrollment-match",
      evaluation: {
        eligible: true,
        message_id: inbound.message_id,
        sent_at: "2026-12-05T12:00:01.000Z",
        match_reply: "turn",
        result: { kind: "advance", next_node_id: "next-node" },
      },
    });
    expect(loadSnapshot).toHaveBeenCalledOnce();
  });

  it("recusa evidência carregada fora do escopo da referência", async () => {
    const source = fonte([], 1);
    const list = vi.spyOn(source, "listWaitingReplyPage");
    vi.spyOn(source, "loadInboundEvidence").mockImplementation(async (reference) => ({
      ...reference,
      contact_id: "different-contact",
      sent_at: "2026-12-05T12:00:01.000Z",
      text: "Sim",
    }));

    await expect(
      carregarEAvaliarLoteMatchReplyTelegram(source, {
        organization_id: ORG,
        contact_id: CONTACT,
        inbound: {
          organization_id: ORG,
          contact_id: CONTACT,
          conversation_id: "conversation-1",
          channel_session_id: "session-1",
          message_id: "telegram-message-1",
        },
        clock: () => new Date("2026-12-05T12:00:02.000Z"),
        page_size: 1,
      }),
    ).rejects.toThrow("telegram_inbound_scope_invalid");

    expect(list).not.toHaveBeenCalled();
  });
});
