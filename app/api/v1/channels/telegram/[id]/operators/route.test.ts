import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  role: vi.fn(),
  support: vi.fn(),
  moduleDisabled: vi.fn(),
  audit: vi.fn(),
  query: vi.fn(),
  connect: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock("@/lib/auth/require-role", () => ({ requireRole: h.role }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: h.support }));
vi.mock("@/lib/channels/telegram/module-guard", () => ({
  telegramModuleDisabledResponse: h.moduleDisabled,
}));
vi.mock("@/lib/audit", () => ({ audit: h.audit }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({
  getRequestPool: () => ({ query: h.query, connect: h.connect }),
}));
vi.mock("@/lib/logger", () => ({ logger: { error: h.loggerError } }));

import { DELETE, GET } from "./route";

const botId = "11111111-1111-4111-8111-111111111111";
const params = { params: Promise.resolve({ id: botId }) };

describe("Telegram operator links API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.role.mockResolvedValue({ ok: true, org: { orgId: "org-1" }, user: { id: "user-1" } });
    h.support.mockResolvedValue(null);
    h.moduleDisabled.mockResolvedValue(null);
  });

  it("scopes bot, challenge, operators and pending links to the authenticated tenant", async () => {
    h.query
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", telegram_bot_connection_id: botId }],
      }) // bot belongs to this tenant
      .mockResolvedValueOnce({ rows: [{ status: "pending" }] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: "operator-1",
            authorized: true,
            commands_30d: 7,
            last_used_at: "2026-11-30T12:30:00Z",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ id: "challenge-1" }] });
    const request = new NextRequest(`https://crm.example/api/operators?challenge_id=${botId}`);
    const response = await GET(request, params);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.pairing_status).toBe("pending");
    expect(body.data.operators[0]).toMatchObject({
      id: "operator-1",
      authorized: true,
      commands_30d: 7,
      last_used_at: "2026-11-30T12:30:00Z",
    });
    expect(h.query).toHaveBeenNthCalledWith(1, expect.stringContaining("organization_id=$1"), [
      "org-1",
      botId,
    ]);
    expect(h.query.mock.calls[0]?.[0]).toContain("provider='telegram'");
    expect(h.query.mock.calls[1]?.[0]).toContain("connection_id=any($2::uuid[])");
    expect(h.query.mock.calls[2]?.[0]).toContain("activity.commands_30d");
    expect(h.query.mock.calls[2]?.[0]).toContain("greatest(o.paired_at, now()-interval '30 days')");
    expect(h.query).toHaveBeenNthCalledWith(2, expect.stringContaining("ch.user_id=$3"), [
      "org-1",
      ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", botId],
      "user-1",
      botId,
    ]);
    expect(h.role).toHaveBeenCalledWith(
      "admin",
      expect.objectContaining({ resource: "telegram_case_operator" }),
    );
  });

  it("rejects a malformed challenge id without querying the database", async () => {
    const response = await GET(
      new NextRequest("https://crm.example/api/operators?challenge_id=bad"),
      params,
    );
    expect(response.status).toBe(422);
    expect(h.query).not.toHaveBeenCalled();
  });

  it("revokes operators and cancels pending challenges in one tenant-scoped transaction", async () => {
    const clientQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] }) // begin
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", telegram_bot_connection_id: botId }],
      })
      .mockResolvedValueOnce({ rows: [] }) // lock challenge rows
      .mockResolvedValueOnce({ rowCount: 2, rows: [] }) // cancel pending
      .mockResolvedValueOnce({ rowCount: 3, rows: [] }) // revoke operators
      .mockResolvedValueOnce({ rows: [] }); // commit
    h.connect.mockResolvedValue({ query: clientQuery, release: vi.fn() });
    const request = new NextRequest(`https://crm.example/api/operators/${botId}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target: "all" }),
    });
    const response = await DELETE(request, params);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toEqual({ revoked: 3, cancelled: 2 });
    expect(clientQuery).toHaveBeenNthCalledWith(2, expect.stringContaining("organization_id=$1"), [
      "org-1",
      botId,
    ]);
    expect(clientQuery.mock.calls[1]?.[0]).toContain("provider='telegram'");
    expect(clientQuery.mock.calls[1]?.[0]).toContain("(id=$2 or telegram_bot_connection_id=$2)");
    expect(clientQuery).toHaveBeenNthCalledWith(3, expect.stringContaining("for update"), [
      "org-1",
      ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", botId],
    ]);
    expect(clientQuery).toHaveBeenCalledWith("commit");
    expect(clientQuery).not.toHaveBeenCalledWith("rollback");
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "telegram.case_operator_unpaired",
        organizationId: "org-1",
        metadata: expect.objectContaining({ target: "all", revoked: 3, cancelled: 2 }),
      }),
    );
  });

  it("rejects an invalid revocation selector without opening a transaction", async () => {
    const response = await DELETE(
      new NextRequest(`https://crm.example/api/operators/${botId}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "operator", id: "bad" }),
      }),
      params,
    );
    expect(response.status).toBe(422);
    expect(h.connect).not.toHaveBeenCalled();
  });

  it("revokes one operator and cancels that user's pending challenges atomically", async () => {
    const operatorId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const userId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const clientQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", telegram_bot_connection_id: botId }],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ user_id: userId }] })
      .mockResolvedValueOnce({ rowCount: 2, rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    h.connect.mockResolvedValue({ query: clientQuery, release: vi.fn() });

    const response = await DELETE(
      new NextRequest(`https://crm.example/api/operators/${botId}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "operator", id: operatorId }),
      }),
      params,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { revoked: 1, cancelled: 2 } });
    expect(clientQuery.mock.calls[3]?.[0]).toContain("update telegram_case_operators");
    expect(clientQuery.mock.calls[3]?.[0]).toContain(
      "organization_id=$1 and connection_id=any($2::uuid[]) and id=$3",
    );
    expect(clientQuery.mock.calls[3]?.[1]).toEqual([
      "org-1",
      ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", botId],
      operatorId,
    ]);
    expect(clientQuery.mock.calls[4]?.[0]).toContain(
      "delete from telegram_case_pairing_challenges",
    );
    expect(clientQuery.mock.calls[4]?.[0]).toContain("user_id=$3 and consumed_at is null");
    expect(clientQuery.mock.calls[4]?.[1]).toEqual([
      "org-1",
      ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", botId],
      userId,
    ]);
    expect(clientQuery).toHaveBeenCalledWith("commit");
    expect(clientQuery).not.toHaveBeenCalledWith("rollback");
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "telegram.case_operator_unpaired",
        metadata: expect.objectContaining({
          target: "operator",
          target_id: operatorId,
          revoked: 1,
          cancelled: 2,
        }),
      }),
    );
  });

  it("cancels only the selected unconsumed challenge within the tenant and bot", async () => {
    const challengeId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const clientQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", telegram_bot_connection_id: botId }],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    h.connect.mockResolvedValue({ query: clientQuery, release: vi.fn() });

    const response = await DELETE(
      new NextRequest(`https://crm.example/api/operators/${botId}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target: "challenge", id: challengeId }),
      }),
      params,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { revoked: 0, cancelled: 1 } });
    expect(clientQuery.mock.calls[3]?.[0]).toContain(
      "delete from telegram_case_pairing_challenges",
    );
    expect(clientQuery.mock.calls[3]?.[0]).toContain("id=$3 and consumed_at is null");
    expect(clientQuery.mock.calls[3]?.[1]).toEqual([
      "org-1",
      ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", botId],
      challengeId,
    ]);
    expect(
      clientQuery.mock.calls.some(([sql]) =>
        String(sql).includes("update telegram_case_operators"),
      ),
    ).toBe(false);
    expect(clientQuery).toHaveBeenCalledWith("commit");
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "telegram.case_operator_unpaired",
        metadata: expect.objectContaining({
          target: "challenge",
          target_id: challengeId,
          revoked: 0,
          cancelled: 1,
        }),
      }),
    );
  });
});
