import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  audit: vi.fn(),
  prepare: vi.fn(),
  resolveSession: vi.fn(),
  activate: vi.fn(),
  validate: vi.fn(),
  reserve: vi.fn(),
  finish: vi.fn(),
  updates: [] as Array<{ table: string; values: Record<string, unknown> }>,
  events: [] as string[],
}));

vi.mock("@/lib/audit", () => ({ audit: (...args: unknown[]) => h.audit(...args) }));
vi.mock("@/lib/channels", () => ({
  CHANNEL_CONNECTIONS: { get: vi.fn(() => ({})) },
  createConnectionLifecycle: vi.fn(() => ({ validate: h.validate, activate: h.activate })),
  decideConnectionLifecycle: vi.fn(() => ({ allowed: true })),
}));
vi.mock("@/lib/channels/telegram/session", () => ({
  atualizarEstadoDaSessaoTelegram: vi.fn(),
  prepararSessaoTelegram: (...args: unknown[]) => h.prepare(...args),
  resolverSessaoTelegram: (...args: unknown[]) => h.resolveSession(...args),
  telegramSessionReferenceKeys: vi.fn(({ id }: { id: string }) => [id]),
}));
vi.mock("@/lib/channels/telegram/bot-api", () => ({
  deleteTelegramWebhook: vi.fn(async () => undefined),
}));
vi.mock("@/lib/webhooks/secrets", () => ({
  decryptWebhookSecret: vi.fn(async () => "plain-bot-token"),
  encryptWebhookSecret: vi.fn(async () => "rotated-webhook-secret-ciphertext"),
}));
vi.mock("@/lib/webhooks/url-publica", () => ({
  basePublicaDoWebhookTelegram: () => "https://crm.example.test",
}));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("@/lib/channels/telegram/reservation", () => ({
  TelegramConnectionReservationError: class TelegramConnectionReservationError extends Error {
    code = "telegram_connection_reservation_failed";
    status = 503;
  },
  reserveTelegramConnection: (...args: unknown[]) => h.reserve(...args),
}));
vi.mock("@/lib/channels/telegram/release-paused-updates", () => ({
  releasePausedTelegramUpdates: vi.fn(async () => ({ error: null })),
}));

import { activateTelegramBot } from "./activate";

function query(table: string) {
  const chain: Record<string, unknown> = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    in: vi.fn(() => chain),
    like: vi.fn(() => chain),
    update: vi.fn((values: Record<string, unknown>) => {
      h.updates.push({ table, values });
      if (table === "channel_sessions" && values.status === "WORKING") {
        h.events.push("persist_active");
      }
      return chain;
    }),
    then: (resolve: (value: unknown) => unknown) =>
      Promise.resolve(
        table === "telegram_bot_surface_capabilities"
          ? {
              data: [
                { surface: "inbox", capability: "receive_messages" },
                { surface: "inbox", capability: "human_replies" },
              ],
              error: null,
            }
          : { data: null, error: null },
      ).then(resolve),
  };
  return chain;
}

describe("ativação Telegram multibot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.updates.length = 0;
    h.events.length = 0;
    h.prepare.mockImplementation(async () => {
      h.events.push("prepare_pending_session");
      return true;
    });
    h.resolveSession.mockResolvedValue({
      session: { id: "session-1", metadata: { telegram: { integration_mode: "managed" } } },
      error: null,
    });
    h.validate.mockResolvedValue({ providerAccountId: "bot-1" });
    h.activate.mockImplementation(async () => {
      h.events.push("setWebhook");
      return { allowed: true };
    });
    h.finish.mockResolvedValue(undefined);
    h.reserve.mockImplementation(async () => {
      h.events.push("reserve_bot_identity");
      return { finish: h.finish };
    });
  });

  it("reativa com segredo renovado, caminho existente e nome personalizado", async () => {
    const admin = { from: vi.fn((table: string) => query(table)) };
    const response = await activateTelegramBot({
      requestId: "request-1",
      organizationId: "org-1",
      actorUserId: "user-1",
      req: new NextRequest("https://crm.example.invalid/api/v1/channels/telegram"),
      action: "reactivate",
      connection_id: "session-1",
      authDb: {} as never,
      admin: admin as never,
      connection: {
        id: "session-1",
        telegram_bot_connection_id: null,
        telegram_bot_id: "bot-1",
        display_name: "Atendimento editado",
        token_encrypted: "bot-token-ciphertext",
        status: "paused",
        webhook_path_token: "stable-path-token",
      },
    });

    expect(response.status).toBe(200);
    expect(h.prepare).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({
        displayName: "Atendimento editado",
        webhookPathToken: "stable-path-token",
        encryptedSecret: "rotated-webhook-secret-ciphertext",
      }),
    );
    expect(h.updates.find((update) => update.table === "channel_sessions")?.values).toMatchObject({
      status: "WORKING",
      webhook_path_token: "stable-path-token",
      webhook_secret_encrypted: "rotated-webhook-secret-ciphertext",
    });
    expect(h.activate).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual([
      "reserve_bot_identity",
      "prepare_pending_session",
      "setWebhook",
      "persist_active",
    ]);
    expect(h.finish).toHaveBeenCalledWith("succeeded");
  });

  it("não promove a sessão quando o webhook é recusado", async () => {
    const admin = { from: vi.fn((table: string) => query(table)) };
    h.activate.mockRejectedValue(new Error("telegram_network_error_timeout"));

    const response = await activateTelegramBot({
      requestId: "request-2",
      organizationId: "org-1",
      actorUserId: "user-1",
      req: new NextRequest("https://crm.example.invalid/api/v1/channels/telegram"),
      action: "reactivate",
      connection_id: "session-1",
      authDb: {} as never,
      admin: admin as never,
      connection: {
        id: "session-1",
        telegram_bot_connection_id: null,
        telegram_bot_id: "bot-1",
        display_name: "Atendimento editado",
        token_encrypted: "bot-token-ciphertext",
        status: "paused",
        webhook_path_token: "stable-path-token",
      },
    });

    expect(response.status).toBe(503);
    expect(h.events).toEqual(["reserve_bot_identity", "prepare_pending_session"]);
    expect(h.updates.some((update) => update.values.status === "WORKING")).toBe(false);
    expect(h.finish).toHaveBeenCalledWith("failed");
    expect(h.audit).not.toHaveBeenCalled();
  });
});
