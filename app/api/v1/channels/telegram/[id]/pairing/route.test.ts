import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  role: vi.fn(),
  support: vi.fn(),
  moduleDisabled: vi.fn(),
  audit: vi.fn(),
  from: vi.fn(),
}));

vi.mock("@/lib/auth/require-role", () => ({ requireRole: h.role }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: h.support }));
vi.mock("@/lib/channels/telegram/module-guard", () => ({
  telegramModuleDisabledResponse: h.moduleDisabled,
}));
vi.mock("@/lib/audit", () => ({ audit: h.audit }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: h.from }) }));
vi.mock("@/lib/channels/telegram/connection-admin", () => ({
  legacyTelegramStatusFromSession: (session: { status: string }) =>
    session.status === "WORKING" ? "active" : "disconnected",
}));

import { POST } from "./route";

const botId = "11111111-1111-4111-8111-111111111111";
const params = { params: Promise.resolve({ id: botId }) };
const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function fluent(result: unknown) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "is", "in", "or", "limit", "delete", "insert"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.maybeSingle = vi.fn(async () => result);
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return builder;
}

describe("Telegram operator pairing endpoint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.role.mockResolvedValue({ ok: true, org: { orgId: "org-1" }, user: { id: "user-1" } });
    h.support.mockResolvedValue(null);
    h.moduleDisabled.mockResolvedValue(null);
  });

  it("returns a short-lived pairing code but persists only its hash", async () => {
    const session = {
      id: sessionId,
      telegram_bot_connection_id: botId,
      status: "WORKING",
      status_reason: null,
      archived_at: null,
      metadata: { telegram: { bot_username: "servinder_bot" } },
    };
    const sessionResolver = fluent({ data: [session], error: null });
    const sessionById = fluent({ data: session, error: null });
    const capabilitiesQuery = fluent({
      data: [{ capability: "read_cases" }],
      error: null,
    });
    const deleteQuery = fluent({ error: null });
    const insertQuery = fluent({ error: null });
    let sessionQueries = 0;
    h.from.mockImplementation((table: string) => {
      if (table === "channel_sessions")
        return sessionQueries++ === 0 ? sessionResolver : sessionById;
      if (table === "telegram_bot_surface_capabilities") return capabilitiesQuery;
      if (table === "telegram_case_pairing_challenges") {
        return h.from.mock.calls.filter(([name]) => name === table).length === 1
          ? deleteQuery
          : insertQuery;
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const started = Date.now();
    const response = await POST(
      new NextRequest("https://crm.example/api/pairing", { method: "POST" }),
      params,
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.command).toMatch(/^\/parear [A-Za-z0-9_-]{24}$/);
    expect(body.data.bot_username).toBe("servinder_bot");
    const saved = insertQuery.insert.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(saved.code_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.code_hash).not.toBe(body.data.code);
    expect(saved.organization_id).toBe("org-1");
    expect(saved.connection_id).toBe(sessionId);
    expect(saved.user_id).toBe("user-1");
    expect(new Date(String(saved.expires_at)).getTime()).toBeGreaterThanOrEqual(started + 299_000);
    expect(new Date(String(saved.expires_at)).getTime()).toBeLessThanOrEqual(Date.now() + 301_000);
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "telegram.case_operator_pairing_requested",
        organizationId: "org-1",
        actorUserId: "user-1",
        resourceId: botId,
      }),
    );
  });

  it("allows pairing by canonical session ID after the legacy alias is retired", async () => {
    const session = {
      id: sessionId,
      telegram_bot_connection_id: null,
      status: "WORKING",
      status_reason: null,
      archived_at: null,
      metadata: { telegram: { integration_mode: "managed", bot_username: "servinder_bot" } },
    };
    const sessionResolver = fluent({ data: [session], error: null });
    const sessionById = fluent({ data: session, error: null });
    const capabilitiesQuery = fluent({
      data: [{ capability: "read_cases" }],
      error: null,
    });
    const deleteQuery = fluent({ error: null });
    const insertQuery = fluent({ error: null });
    let sessionQueries = 0;
    h.from.mockImplementation((table: string) => {
      if (table === "channel_sessions")
        return sessionQueries++ === 0 ? sessionResolver : sessionById;
      if (table === "telegram_bot_surface_capabilities") return capabilitiesQuery;
      if (table === "telegram_case_pairing_challenges") {
        return h.from.mock.calls.filter(([name]) => name === table).length === 1
          ? deleteQuery
          : insertQuery;
      }
      throw new Error(`Unexpected table: ${table}`);
    });

    const response = await POST(
      new NextRequest("https://crm.example/api/pairing", { method: "POST" }),
      { params: Promise.resolve({ id: sessionId }) },
    );

    expect(response.status).toBe(200);
    expect(capabilitiesQuery.in).toHaveBeenCalledWith("connection_id", [sessionId]);
    expect(insertQuery.insert).toHaveBeenCalledWith(
      expect.objectContaining({ connection_id: sessionId, organization_id: "org-1" }),
    );
  });

  it("refuses to issue a code unless the bot is active and both case grants exist", async () => {
    const session = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      telegram_bot_connection_id: botId,
      status: "PAUSED",
      status_reason: null,
      archived_at: null,
      metadata: {},
    };
    let sessionQueries = 0;
    h.from.mockImplementation(() =>
      sessionQueries++ === 0
        ? fluent({ data: [session], error: null })
        : fluent({ data: session, error: null }),
    );
    const response = await POST(
      new NextRequest("https://crm.example/api/pairing", { method: "POST" }),
      params,
    );
    expect(response.status).toBe(409);
    expect(h.from).toHaveBeenCalledTimes(2);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("does not create a pairing challenge without read_cases, even if reply_to_cases is enabled", async () => {
    const session = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      telegram_bot_connection_id: botId,
      status: "WORKING",
      status_reason: null,
      archived_at: null,
      metadata: {},
    };
    let sessionQueries = 0;
    const capabilitiesQuery = fluent({ data: [{ capability: "reply_to_cases" }], error: null });
    h.from.mockImplementation((table: string) => {
      if (table === "channel_sessions")
        return sessionQueries++ === 0
          ? fluent({ data: [session], error: null })
          : fluent({ data: session, error: null });
      if (table === "telegram_bot_surface_capabilities") return capabilitiesQuery;
      throw new Error(`Unexpected table: ${table}`);
    });

    const response = await POST(
      new NextRequest("https://crm.example/api/pairing", { method: "POST" }),
      params,
    );

    expect(response.status).toBe(403);
    expect((await response.json()).error.message).toContain("Habilite leitura de casos");
    expect(h.from).toHaveBeenCalledTimes(3);
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("rejects malformed bot ids before authorization or database access", async () => {
    const response = await POST(
      new NextRequest("https://crm.example/api/pairing", { method: "POST" }),
      { params: Promise.resolve({ id: "not-a-uuid" }) },
    );
    expect(response.status).toBe(422);
    expect(h.role).not.toHaveBeenCalled();
    expect(h.from).not.toHaveBeenCalled();
  });
});
