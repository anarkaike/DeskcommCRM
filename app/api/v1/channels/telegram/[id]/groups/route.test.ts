import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  role: vi.fn(),
  requireSupportWrite: vi.fn(),
  connect: vi.fn(),
  query: vi.fn(),
}));

vi.mock("@/lib/auth/require-role", () => ({ requireRole: h.role }));
vi.mock("@/lib/channels/telegram/module-guard", () => ({
  telegramModuleDisabledResponse: vi.fn(async () => null),
}));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: h.requireSupportWrite }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({
  getRequestPool: () => ({ connect: h.connect, query: h.query }),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn() } }));

import { GET, PUT } from "./route";

const params = { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) };

describe("Telegram group settings API", () => {
  beforeEach(() => {
    h.role.mockReset().mockResolvedValue({
      ok: true,
      org: { orgId: "org-1" },
      user: { id: "user-1" },
    });
    h.requireSupportWrite.mockReset().mockResolvedValue(null);
    h.connect.mockReset();
    h.query.mockReset();
  });

  it("lists groups when requested with a managed canonical session ID", async () => {
    const canonicalId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    h.query
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: canonicalId,
            telegram_bot_connection_id: null,
            metadata: { telegram: { integration_mode: "managed" } },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ channel_session_group_id: "group-1" }] });

    const response = await GET(
      new NextRequest("https://crm.example/api/v1/channels/telegram/groups"),
      { params: Promise.resolve({ id: canonicalId }) },
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toEqual([{ channel_session_group_id: "group-1" }]);
    expect(h.query.mock.calls[1]?.[0]).toContain("s.id=$2");
    expect(h.query.mock.calls[1]?.[1]).toEqual(["org-1", canonicalId]);
  });

  it("returns a safe diagnostic when group listing fails", async () => {
    h.query.mockRejectedValueOnce(
      Object.assign(new Error("sensitive query detail"), { code: "42P01" }),
    );

    const response = await GET(
      new NextRequest("https://crm.example/api/v1/channels/telegram/groups"),
      params,
    );
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.error.details).toMatchObject({
      code: "telegram_group_list_failed",
      cause_code: "42P01",
    });
    expect(JSON.stringify(body)).not.toContain("sensitive query detail");
  });

  it("enables the read-only assistant only after group and operator safety checks", async () => {
    const queries = [
      { rows: [] }, // begin
      {
        rowCount: 1,
        rows: [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            telegram_bot_connection_id: "11111111-1111-4111-8111-111111111111",
            status: "WORKING",
            channel_session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            metadata: { telegram: { integration_mode: "managed" } },
          },
        ],
      },
      { rows: [{ id: "session-group-1" }] },
      { rows: [{ surface: "human_cases", capability: "read_cases" }] },
      {
        rows: [
          {
            id: "group-setting-1",
            membership_state: "healthy",
            membership_attested_at: "2026-10-26T12:00:00Z",
            case_actions_enabled: false,
            team_assistant_enabled: false,
          },
        ],
      },
      { rows: [{ id: 1 }], rowCount: 1 }, // reviewed active paired operator
      { rows: [], rowCount: 1 }, // update settings
      { rows: [] }, // commit
    ];
    const clientQuery = vi.fn(async () => queries.shift() ?? { rows: [], rowCount: 1 });
    h.connect.mockResolvedValue({ query: clientQuery, release: vi.fn() });
    const response = await PUT(
      new NextRequest("https://crm.example/api/v1/channels/telegram/bot-1/groups", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          group_chat_id: "-1001234567890",
          team_assistant_enabled: true,
        }),
      }),
      params,
    );
    expect(response.status).toBe(200);
    expect(clientQuery).toHaveBeenCalledWith(expect.stringContaining("m.can_use_assistant=true"), [
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "org-1",
      "group-setting-1",
    ]);
    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining("team_assistant_enabled=coalesce"),
      expect.any(Array),
    );
  });

  it("keeps the assistant disabled if no reviewed operator is eligible", async () => {
    const queries = [
      { rows: [] },
      {
        rowCount: 1,
        rows: [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            telegram_bot_connection_id: "11111111-1111-4111-8111-111111111111",
            status: "WORKING",
            channel_session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            metadata: { telegram: { integration_mode: "managed" } },
          },
        ],
      },
      { rows: [{ id: "session-group-1" }] },
      { rows: [{ surface: "human_cases", capability: "read_cases" }] },
      {
        rows: [
          {
            id: "group-setting-1",
            membership_state: "healthy",
            membership_attested_at: "2026-10-26T12:00:00Z",
            case_actions_enabled: false,
            team_assistant_enabled: false,
          },
        ],
      },
      { rows: [], rowCount: 0 },
    ];
    const clientQuery = vi.fn(async () => queries.shift() ?? { rows: [] });
    h.connect.mockResolvedValue({ query: clientQuery, release: vi.fn() });
    const response = await PUT(
      new NextRequest("https://crm.example/api/v1/channels/telegram/bot-1/groups", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ group_chat_id: "-1001234567890", team_assistant_enabled: true }),
      }),
      params,
    );
    expect(response.status).toBe(409);
    expect(clientQuery).toHaveBeenCalledWith("rollback");
    expect(clientQuery).not.toHaveBeenCalledWith(
      expect.stringContaining("team_assistant_enabled=coalesce"),
      expect.any(Array),
    );
  });
});
