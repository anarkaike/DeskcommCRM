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

import { PATCH } from "./route";

const botId = "11111111-1111-4111-8111-111111111111";
const memberId = "987654321";
const params = { params: Promise.resolve({ id: botId, telegramUserId: memberId }) };

describe("Telegram group member grant route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.role.mockResolvedValue({ ok: true, org: { orgId: "org-1" }, user: { id: "admin-1" } });
    h.support.mockResolvedValue(null);
    h.moduleDisabled.mockResolvedValue(null);
  });

  function request(body: unknown) {
    return new NextRequest(
      `https://crm.example/api/v1/channels/telegram/${botId}/groups/members/${memberId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  }

  it("saves separate least-privilege grants only for a present, paired, active member after attestation", async () => {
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
        rows: [
          {
            setting_id: "group-setting-1",
            member_id: "member-row-1",
            user_id: "agent-1",
            membership_status: "member",
            connection_status: "WORKING",
            team_assistant_enabled: false,
            membership_state: "healthy",
            membership_attested_at: "2026-11-29T10:00:00Z",
          },
        ],
      })
      .mockResolvedValueOnce({ rowCount: 1, rows: [{}] })
      .mockResolvedValueOnce({
        rows: [{ capability: "read_cases" }, { capability: "reply_to_cases" }],
      })
      .mockResolvedValueOnce({
        rows: [{ capability: "read_cases" }, { capability: "reply_to_cases" }],
      })
      .mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    h.connect.mockResolvedValue({ query: clientQuery, release: vi.fn() });

    const response = await PATCH(
      request({
        can_use_assistant: true,
        can_read_cases: true,
        can_act_on_cases: true,
        can_approve_members: false,
      }),
      params,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data).toEqual({ saved: true, membership_state: "requires_admin_attestation" });
    expect(clientQuery.mock.calls[2]?.[0]).toContain("s.id=$3");
    expect(clientQuery.mock.calls[2]?.[0]).toContain("for update of t,m");
    expect(clientQuery.mock.calls[6]?.[0]).toContain("approval_state='approved'");
    expect(clientQuery.mock.calls[6]?.[1]).toEqual([
      "org-1",
      "group-setting-1",
      "member-row-1",
      true,
      true,
      true,
      false,
      "admin-1",
    ]);
    expect(clientQuery).toHaveBeenCalledWith("commit");
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "telegram.team_group_settings_updated",
        metadata: expect.objectContaining({ member_review: true, can_act_on_cases: true }),
      }),
    );
  });

  it("refuses grants when the observed participant is no longer an active paired CRM member", async () => {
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
        rows: [
          {
            setting_id: "group-setting-1",
            member_id: "member-row-1",
            user_id: null,
            membership_status: "left",
            connection_status: "WORKING",
            team_assistant_enabled: false,
            membership_state: "healthy",
            membership_attested_at: "2026-11-29T10:00:00Z",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    h.connect.mockResolvedValue({ query: clientQuery, release: vi.fn() });

    const response = await PATCH(
      request({
        can_use_assistant: false,
        can_read_cases: false,
        can_act_on_cases: false,
        can_approve_members: false,
      }),
      params,
    );

    expect(response.status).toBe(409);
    expect(clientQuery).toHaveBeenCalledWith("rollback");
    expect(clientQuery).not.toHaveBeenCalledWith(
      expect.stringContaining("update telegram_team_group_members"),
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

    const response = await PATCH(
      request({
        can_use_assistant: false,
        can_read_cases: false,
        can_act_on_cases: false,
        can_approve_members: false,
      }),
      params,
    );

    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error.details).toMatchObject({
      code: "telegram_group_member_grant_failed",
      cause_code: "23503",
    });
    expect(JSON.stringify(body)).not.toContain("sensitive query detail");
  });
});
