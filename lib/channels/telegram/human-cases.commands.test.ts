import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  audit: vi.fn(),
  send: vi.fn(),
  poolQuery: vi.fn(),
  connect: vi.fn(),
  resolveCase: vi.fn(),
  markAwaitingLead: vi.fn(),
  enqueue: vi.fn(),
}));

vi.mock("./session", () => ({
  resolverSessaoTelegram: (...args: unknown[]) => h.resolveSession(...args),
  telegramSessionReferenceKeys: (session: {
    id: string;
    telegram_bot_connection_id?: string | null;
  }) => [session.id, session.telegram_bot_connection_id].filter(Boolean),
}));
vi.mock("./bot-api", () => ({ sendTelegramText: (...args: unknown[]) => h.send(...args) }));
vi.mock("@/lib/webhooks/secrets", () => ({
  decryptWebhookSecret: vi.fn(async () => "synthetic-bot-token"),
}));
vi.mock("@/lib/audit", () => ({ audit: (...args: unknown[]) => h.audit(...args) }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({
  getRequestPool: () => ({ query: h.poolQuery, connect: h.connect }),
}));
vi.mock("@/lib/agent-engine/agent/human-cases", () => ({
  resolveCaseFromHuman: (...args: unknown[]) => h.resolveCase(...args),
  markAwaitingLead: (...args: unknown[]) => h.markAwaitingLead(...args),
}));
vi.mock("@/lib/agent-engine/queue/queue", () => ({
  enqueueJob: (...args: unknown[]) => h.enqueue(...args),
}));

import { handleTelegramHumanCaseUpdate } from "./human-cases";

const organizationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const connectionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const operatorId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const caseId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

function query(result: unknown, calls: Array<[string, unknown[]?]>, table: string) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "is", "or", "limit", "in"]) {
    builder[method] = (...args: unknown[]) => {
      calls.push([`${table}.${method}`, args]);
      return builder;
    };
  }
  builder.maybeSingle = vi.fn(async () => result);
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return builder;
}

function admin(overrides: Record<string, unknown> = {}) {
  const calls: Array<[string, unknown[]?]> = [];
  const results: Record<string, unknown> = {
    telegram_bot_surface_capabilities: {
      data: [{ capability: "read_cases" }, { capability: "reply_to_cases" }],
      error: null,
    },
    channel_sessions: { data: { telegram_token_encrypted: "synthetic-ciphertext" }, error: null },
    telegram_case_operators: { data: { id: "operator-link", user_id: operatorId }, error: null },
    user_organizations: { data: { role: "agent" }, error: null },
    ...overrides,
  };
  return {
    calls,
    client: {
      from: (tableName: string) => query(results[tableName], calls, tableName),
    } as never,
  };
}

function update(text: string) {
  return {
    message: {
      text,
      chat: { id: "90071992547409931234", type: "private" },
      from: { id: "90071992547409939876", is_bot: false },
    },
  };
}

describe("Telegram private human-case commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.resolveSession.mockResolvedValue({
      session: { id: connectionId, telegram_bot_connection_id: null },
      error: null,
      schemaOutdated: false,
    });
    h.send.mockResolvedValue(undefined);
    h.audit.mockResolvedValue(undefined);
    h.connect.mockResolvedValue({
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }),
      release: vi.fn(),
    });
    h.resolveCase.mockResolvedValue(true);
    h.markAwaitingLead.mockResolvedValue(true);
  });

  it("lists only open human cases for the organization and requires an active operator", async () => {
    h.poolQuery.mockResolvedValue({
      rows: [
        { id: caseId, title: "Synthetic school order", status: "awaiting_human" },
        {
          id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
          title: "Synthetic follow-up",
          status: "awaiting_lead",
        },
      ],
    });
    const { client, calls } = admin();

    const handled = await handleTelegramHumanCaseUpdate(client, {
      organizationId,
      connectionId,
      update: update("/casos"),
    });

    expect(handled).toBe(true);
    expect(h.poolQuery).toHaveBeenCalledWith(expect.stringContaining("status=any($2::text[])"), [
      organizationId,
      ["awaiting_human", "awaiting_lead"],
    ]);
    expect(calls).toContainEqual(["telegram_case_operators.is", ["revoked_at", null]]);
    expect(calls).toContainEqual([
      "user_organizations.in",
      ["role", ["agent", "manager", "admin"]],
    ]);
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("Synthetic school order · awaiting_human"),
      }),
    );
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "telegram.case_operator_used", actorUserId: operatorId }),
    );
  });

  it.each([
    ["unpaired Telegram identity", { telegram_case_operators: { data: null, error: null } }],
    ["revoked CRM membership", { user_organizations: { data: null, error: null } }],
  ])("does not list cases for an %s", async (_label, overrides) => {
    const handled = await handleTelegramHumanCaseUpdate(admin(overrides).client, {
      organizationId,
      connectionId,
      update: update("/casos"),
    });

    expect(handled).toBe(true);
    expect(h.poolQuery).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("não está pareado a um atendente autorizado"),
      }),
    );
    expect(h.audit).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "telegram.case_operator_used" }),
    );
  });

  it("returns open case details for an unambiguous short ID", async () => {
    h.poolQuery.mockResolvedValue({
      rows: [
        {
          id: caseId,
          status: "awaiting_human",
          title: "Synthetic school order",
          summary: "Synthetic summary",
          blocker: "Waiting on a size chart",
        },
      ],
    });
    const handled = await handleTelegramHumanCaseUpdate(admin().client, {
      organizationId,
      connectionId,
      update: update(`/caso ${caseId.slice(0, 8)}`),
    });

    expect(handled).toBe(true);
    expect(h.poolQuery).toHaveBeenCalledWith(
      expect.stringContaining("id::text like $2 and status=any($3::text[])"),
      [organizationId, `${caseId.slice(0, 8)}%`, ["awaiting_human", "awaiting_lead"]],
    );
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("Synthetic summary"),
      }),
    );
  });

  it("records a human resolution through the core transition and event queue", async () => {
    h.poolQuery.mockResolvedValue({
      rows: [{ id: caseId, status: "awaiting_human", contact_id: "contact-1" }],
    });
    const transactionQuery = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    const release = vi.fn();
    h.connect.mockResolvedValue({ query: transactionQuery, release });

    const handled = await handleTelegramHumanCaseUpdate(admin().client, {
      organizationId,
      connectionId,
      update: update(`/responder ${caseId.slice(0, 8)} resolvido Resposta sintética`),
    });

    expect(handled).toBe(true);
    expect(h.resolveCase).toHaveBeenCalledWith(
      expect.anything(),
      organizationId,
      caseId,
      operatorId,
      "Resposta sintética",
    );
    expect(h.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      organizationId,
      expect.objectContaining({ kind: "case_reply_turn", leadId: "contact-1" }),
    );
    expect(transactionQuery).toHaveBeenCalledWith("begin");
    expect(transactionQuery).toHaveBeenCalledWith("commit");
    expect(release).toHaveBeenCalledOnce();
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "telegram.case_replied",
        actorUserId: operatorId,
        resourceId: caseId,
      }),
    );
  });
});
