import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const ACTOR = "33333333-3333-4333-8333-333333333333";
const h = vi.hoisted(() => ({
  audit: vi.fn(),
  admin: { from: vi.fn() },
  createClient: vi.fn(),
  decrypt: vi.fn(),
  encrypt: vi.fn(),
  lifecycleDeactivate: vi.fn(),
  reserve: vi.fn(),
  updates: [] as Array<Record<string, unknown>>,
  finish: vi.fn(),
  activate: vi.fn(),
}));

vi.mock("@/lib/auth/require-role", () => ({
  requireRole: vi.fn(async () => ({ ok: true, user: { id: ACTOR }, org: { orgId: ORG } })),
}));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => h.admin }));
vi.mock("@/lib/supabase/server", () => ({ createClient: () => h.createClient() }));
vi.mock("@/lib/channels/telegram/module-guard", () => ({
  telegramModuleDisabledResponse: vi.fn(async () => null),
}));
vi.mock("@/lib/audit", () => ({ audit: (...args: unknown[]) => h.audit(...args) }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/webhooks/secrets", () => ({
  decryptWebhookSecret: (...args: unknown[]) => h.decrypt(...args),
  encryptWebhookSecret: (...args: unknown[]) => h.encrypt(...args),
}));
vi.mock("@/lib/channels/telegram/reservation", () => ({
  reserveTelegramConnection: (...args: unknown[]) => h.reserve(...args),
}));
vi.mock("@/lib/channels/telegram/session", () => ({
  isManagedTelegramSession: vi.fn(() => true),
  resolverSessaoTelegram: vi.fn(async () => ({
    session: { id: SESSION, telegram_bot_connection_id: null },
    error: null,
  })),
  telegramSessionReferenceKeys: vi.fn(() => [SESSION]),
}));
vi.mock("@/lib/channels", () => ({
  CHANNEL_CONNECTIONS: { get: vi.fn(() => ({ provider: "telegram" })) },
  createConnectionLifecycle: vi.fn(() => ({ deactivate: h.lifecycleDeactivate })),
}));
vi.mock("@/lib/channels/telegram/activate", () => ({
  activateTelegramBot: (...args: unknown[]) => h.activate(...args),
}));

import { PATCH } from "./route";

const connection = {
  id: SESSION,
  telegram_bot_connection_id: null,
  telegram_bot_id: "777000",
  display_name: "Atendimento",
  metadata: { telegram: { integration_mode: "managed", token_last4: "7890" } },
  telegram_token_encrypted: "encrypted-token",
  status: "WORKING",
  status_reason: null,
  archived_at: null,
  webhook_path_token: "old-hook-path",
};

function request(action: "reactivate" | "pause" | "disconnect" | "delete") {
  return new NextRequest("http://localhost/api/v1/channels/telegram", {
    method: "PATCH",
    body: JSON.stringify({ action, connection_id: SESSION }),
  });
}

describe("lifecycle da API multibot Telegram", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.updates.length = 0;
    Object.assign(connection, {
      status: "WORKING",
      status_reason: null,
      archived_at: null,
      telegram_token_encrypted: "encrypted-token",
    });
    h.createClient.mockResolvedValue({});
    h.decrypt.mockResolvedValue("provider-token");
    h.encrypt.mockResolvedValue("rotated-encrypted-secret");
    h.reserve.mockResolvedValue({ finish: h.finish });
    h.lifecycleDeactivate.mockResolvedValue({ allowed: true, nextStatus: "paused" });
    h.activate.mockResolvedValue(NextResponse.json({ data: { status: "active" } }));
    h.admin.from.mockImplementation((table: string) => {
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        is: vi.fn(() => chain),
        in: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => ({
          data: table === "channel_sessions" ? connection : null,
          error: null,
        })),
        update: vi.fn((values: Record<string, unknown>) => {
          h.updates.push(values);
          return chain;
        }),
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve(
            table === "telegram_bot_surface_capabilities"
              ? { data: [{ surface: "inbox", capability: "receive_messages" }], error: null }
              : { data: null, error: null },
          ).then(resolve),
      };
      return chain;
    });
  });

  it("reativa pelo fluxo canônico de ativação do canal", async () => {
    connection.status = "STOPPED";
    connection.status_reason = "telegram_paused";

    const response = await PATCH(request("reactivate"));

    expect(response.status).toBe(200);
    expect(h.activate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "reactivate",
        organizationId: ORG,
        actorUserId: ACTOR,
        connection_id: SESSION,
        connection: expect.objectContaining({
          status: "paused",
          telegram_bot_id: "777000",
          webhook_path_token: "old-hook-path",
          display_name: "Atendimento",
        }),
      }),
    );
    expect(h.lifecycleDeactivate).not.toHaveBeenCalled();
    expect(h.updates).toHaveLength(0);
  });

  it.each([
    ["pause", "paused", "telegram_paused", "telegram.bot_paused"],
    ["disconnect", "disconnected", "telegram_disconnected", "telegram.bot_disconnected"],
    ["delete", "deleted", "telegram_connection_deleted", "telegram.bot_deleted"],
  ] as const)(
    "%s persiste o estado e registra auditoria",
    async (action, expectedStatus, reason, auditAction) => {
      const response = await PATCH(request(action));

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ data: { status: expectedStatus } });
      expect(h.lifecycleDeactivate).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: ORG, connectionId: SESSION }),
        expect.objectContaining({ provider: "telegram", status: "active" }),
        action,
      );
      expect(h.updates).toHaveLength(1);
      expect(h.updates[0]).toMatchObject({ status: "STOPPED", status_reason: reason });
      expect(h.updates[0]).toHaveProperty("webhook_path_token");
      expect(h.updates[0]).toHaveProperty("webhook_secret_encrypted", "rotated-encrypted-secret");
      if (action === "delete") {
        expect(h.updates[0]).toHaveProperty("telegram_token_encrypted", null);
        expect(h.updates[0]).toHaveProperty("archived_at");
        expect(h.updates[0]).toMatchObject({
          metadata: {
            telegram: { integration_mode: "managed", token_last4: "----", deleted_by: ACTOR },
          },
        });
      }
      expect(h.finish).toHaveBeenCalledWith("succeeded");
      expect(h.audit).toHaveBeenCalledWith(
        expect.objectContaining({ action: auditAction, actorUserId: ACTOR, organizationId: ORG }),
      );
    },
  );

  it("arquiva e audita a exclusão quando o webhook remoto não pode ser removido", async () => {
    h.lifecycleDeactivate.mockRejectedValue(
      new Error("telegram_delete_webhook_failed: 502 synthetic provider failure"),
    );

    const response = await PATCH(request("delete"));
    const body = (await response.json()) as {
      data: { status: string; webhook_removed: boolean; warning_code: string };
    };

    expect(response.status).toBe(200);
    expect(body.data).toEqual({
      status: "deleted",
      webhook_removed: false,
      warning_code: "telegram_delete_webhook_failed",
    });
    expect(JSON.stringify(body)).not.toContain("synthetic provider failure");
    expect(h.updates[0]).toMatchObject({
      status: "STOPPED",
      status_reason: "telegram_connection_deleted",
      telegram_token_encrypted: null,
      archived_at: expect.any(String),
    });
    expect(h.finish).toHaveBeenCalledWith("failed");
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "telegram.bot_deleted",
        metadata: expect.objectContaining({
          webhook_removed: false,
          webhook_cleanup_code: "telegram_delete_webhook_failed",
        }),
      }),
    );
  });
});
