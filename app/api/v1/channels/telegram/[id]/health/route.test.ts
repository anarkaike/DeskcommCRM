import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  connection: {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    status: "active",
    token_encrypted: "ciphertext",
    telegram_bot_id: "123456",
    webhook_path_token: "path-secret-123456789012345678901234567890",
  },
  session: {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    telegram_bot_connection_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    status: "WORKING",
    telegram_bot_id: "123456",
    telegram_token_encrypted: "ciphertext",
    webhook_path_token: "path-secret-123456789012345678901234567890",
  },
  sessionMatches: null as Array<{ id: string; telegram_bot_connection_id?: string }> | null,
  capabilityRows: [] as Array<{ surface: string; capability: string }>,
  role: vi.fn(),
  decrypt: vi.fn(),
  webhookInfo: vi.fn(),
}));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: h.role }));
vi.mock("@/lib/channels/telegram/module-guard", () => ({
  telegramModuleDisabledResponse: vi.fn(async () => null),
}));
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: h.decrypt }));
vi.mock("@/lib/webhooks/url-publica", () => ({
  basePublicaDaInstalacao: () => "https://crm.example",
  basePublicaDoWebhookTelegram: () => "https://crm.example",
}));
vi.mock("@/lib/channels/telegram/bot-api", () => ({ getTelegramWebhookInfo: h.webhookInfo }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const q = {
        select: () => q,
        eq: () => q,
        is: () => q,
        or: () => q,
        limit: () => q,
        in: async () => ({ count: 2, data: h.capabilityRows, error: null }),
        maybeSingle: async () => ({
          data: table === "channel_sessions" ? h.session : h.connection,
          error: null,
        }),
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve(
            table === "channel_sessions"
              ? { data: h.sessionMatches ?? [h.session], error: null }
              : { count: 2, data: [], error: null },
          ).then(resolve),
      };
      return q;
    },
  }),
}));

import { GET } from "./route";
import { telegramConnectionDriver } from "@/lib/channels/telegram/connection-driver";

describe("Telegram webhook health route", () => {
  beforeEach(() => {
    h.sessionMatches = null;
    h.capabilityRows = [];
    h.role
      .mockReset()
      .mockResolvedValue({ ok: true, org: { orgId: "org-1" }, user: { id: "user-1" } });
    h.decrypt.mockReset().mockResolvedValue("server-token");
    h.webhookInfo.mockReset().mockResolvedValue({
      url: "https://crm.example/api/v1/webhooks/channel/path-secret-123456789012345678901234567890",
      pendingUpdateCount: 2,
      lastErrorDate: null,
      lastErrorMessage: null,
      hasCustomCertificate: false,
      maxConnections: 40,
      allowedUpdates: ["message", "callback_query", "chat_member", "my_chat_member"],
    });
    vi.spyOn(telegramConnectionDriver, "validateCredential").mockResolvedValue({
      providerAccountId: "123456",
      username: "clinica_bot",
      displayName: "Atendimento",
    });
  });

  it("confirms the configured endpoint without returning its secret URL", async () => {
    const response = await GET(
      new NextRequest(
        "https://crm.example/api/v1/channels/telegram/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/health",
      ),
      { params: Promise.resolve({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }) },
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      health: "healthy",
      pending_update_count: 2,
      app_pending_update_count: 2,
      webhook_matches: true,
      webhook_target_host: "crm.example",
      allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"],
      missing_webhook_updates: [],
      webhook_delivery_error_code: null,
    });
    expect(JSON.stringify(body)).not.toContain("path-secret");
    expect(JSON.stringify(body)).not.toContain("https://crm.example/api/");
  });

  it("reports a webhook that points elsewhere as degraded", async () => {
    h.webhookInfo.mockResolvedValueOnce({
      url: "https://wrong.example/hook",
      pendingUpdateCount: 0,
      lastErrorDate: null,
      lastErrorMessage: null,
      hasCustomCertificate: false,
      maxConnections: null,
      allowedUpdates: [],
    });
    const response = await GET(
      new NextRequest(
        "https://crm.example/api/v1/channels/telegram/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/health",
      ),
      { params: Promise.resolve({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }) },
    );
    expect((await response.json()).data).toMatchObject({
      health: "degraded",
      webhook_matches: false,
    });
  });

  it("reports required webhook updates missing from Telegram", async () => {
    h.capabilityRows = [{ surface: "team_alerts", capability: "send_alerts" }];
    h.webhookInfo.mockResolvedValueOnce({
      url: "https://crm.example/api/v1/webhooks/channel/path-secret-123456789012345678901234567890",
      pendingUpdateCount: 0,
      lastErrorDate: null,
      lastErrorMessage: null,
      hasCustomCertificate: false,
      maxConnections: 40,
      allowedUpdates: ["message"],
    });
    const response = await GET(
      new NextRequest(
        "https://crm.example/api/v1/channels/telegram/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/health",
      ),
      { params: Promise.resolve({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }) },
    );
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({
      health: "degraded",
      allowed_updates: ["message"],
      missing_webhook_updates: ["callback_query", "chat_member", "my_chat_member"],
    });
  });

  it("returns a precise conflict when the reference matches a canonical id and another alias", async () => {
    h.sessionMatches = [
      { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      { id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
    ];
    const response = await GET(
      new NextRequest(
        "https://crm.example/api/v1/channels/telegram/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/health",
      ),
      { params: Promise.resolve({ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }) },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "state_conflict", details: { code: "ambiguous_telegram_session_reference" } },
    });
  });
});
