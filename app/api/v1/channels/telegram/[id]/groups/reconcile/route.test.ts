import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  role: vi.fn(),
  support: vi.fn(),
  moduleDisabled: vi.fn(),
  audit: vi.fn(),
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
  getRequestPool: () => ({ connect: h.connect }),
}));
vi.mock("@/lib/logger", () => ({ logger: { error: h.loggerError } }));

import { POST } from "./route";

const botId = "11111111-1111-4111-8111-111111111111";
const params = { params: Promise.resolve({ id: botId }) };

describe("Telegram group membership reconciliation route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.role.mockResolvedValue({ ok: true, org: { orgId: "org-1" }, user: { id: "admin-1" } });
    h.support.mockResolvedValue(null);
    h.moduleDisabled.mockResolvedValue(null);
  });

  function request(body: unknown) {
    return new NextRequest(
      `https://crm.example/api/v1/channels/telegram/${botId}/groups/reconcile`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  }

  it("attests a reviewed observed roster while explicitly reporting that it is incomplete", async () => {
    const clientQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            telegram_bot_connection_id: botId,
            status: "WORKING",
            metadata: {},
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{ setting_id: "group-setting-1", membership_state: "stale" }],
      })
      .mockResolvedValueOnce({ rows: [{ n: "2" }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          { surface: "human_cases", capability: "read_cases" },
          { surface: "human_cases", capability: "reply_to_cases" },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    h.connect.mockResolvedValue({ query: clientQuery, release: vi.fn() });

    const response = await POST(
      request({
        group_chat_id: "-100123456789",
        confirm_observed_members_reviewed: true,
      }),
      params,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({ membership_state: "healthy", inventory_complete: false });
    expect(clientQuery.mock.calls[2]?.[0]).toContain(
      "membership_state from telegram_team_group_settings",
    );
    expect(clientQuery.mock.calls[2]?.[0]).toContain("connection_id=any($2::uuid[])");
    expect(clientQuery.mock.calls[6]?.[0]).toContain("membership_attested_at=now()");
    expect(clientQuery).toHaveBeenCalledWith("commit");
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "telegram.team_group_settings_updated",
        metadata: expect.objectContaining({
          group_membership_attested: true,
          observed_participant_count: 2,
        }),
      }),
    );
  });

  it("refuses attestation if the observed roster contains any unreviewed or unauthorized participant", async () => {
    const clientQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            telegram_bot_connection_id: botId,
            status: "WORKING",
            metadata: {},
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [{ setting_id: "group-setting-1", membership_state: "suspended" }],
      })
      .mockResolvedValueOnce({ rows: [{ n: "1" }] })
      .mockResolvedValueOnce({ rows: [{ telegram_user_id: "987654321" }] });
    h.connect.mockResolvedValue({ query: clientQuery, release: vi.fn() });

    const response = await POST(
      request({
        group_chat_id: "-100123456789",
        confirm_observed_members_reviewed: true,
      }),
      params,
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error.message).toContain("Review every observed active participant");
    expect(clientQuery).toHaveBeenCalledWith("rollback");
    expect(clientQuery).not.toHaveBeenCalledWith(
      expect.stringContaining("membership_state='healthy'"),
      expect.anything(),
    );
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("returns a stable diagnostic code without exposing database error text", async () => {
    const clientQuery = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(Object.assign(new Error("sensitive query detail"), { code: "23503" }))
      .mockResolvedValueOnce({ rows: [] });
    h.connect.mockResolvedValue({ query: clientQuery, release: vi.fn() });

    const response = await POST(
      request({
        group_chat_id: "-100123456789",
        confirm_observed_members_reviewed: true,
      }),
      params,
    );

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.details).toMatchObject({
      code: "telegram_group_attestation_failed",
      cause_code: "23503",
    });
    expect(JSON.stringify(body)).not.toContain("sensitive query detail");
  });
});
