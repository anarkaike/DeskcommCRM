import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  decrypt: vi.fn(),
  encrypt: vi.fn(),
  reserve: vi.fn(),
  finish: vi.fn(),
  deactivate: vi.fn(),
  closePausedNotice: vi.fn(),
  updates: [] as Array<Record<string, unknown>>,
  from: vi.fn(),
}));

vi.mock("@/lib/channels", () => ({
  CHANNEL_CONNECTIONS: { get: vi.fn(() => ({ provider: "telegram" })) },
  createConnectionLifecycle: vi.fn(() => ({ deactivate: h.deactivate })),
}));
vi.mock("@/lib/channels/central-de-pausa", () => ({
  fecharAvisoDePausaDoCanalArquivado: (...args: unknown[]) => h.closePausedNotice(...args),
}));
vi.mock("@/lib/channels/telegram/reservation", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  reserveTelegramConnection: (...args: unknown[]) => h.reserve(...args),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/webhooks/secrets", () => ({
  decryptWebhookSecret: (...args: unknown[]) => h.decrypt(...args),
  encryptWebhookSecret: (...args: unknown[]) => h.encrypt(...args),
}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

import { TelegramConnectionReservationError } from "@/lib/channels/telegram/reservation";
import { archiveTelegramConnection } from "./archive-connection";

const input = {
  admin: { from: h.from } as never,
  authDb: {} as never,
  organizationId: "11111111-1111-4111-8111-111111111111",
  actorUserId: "22222222-2222-4222-8222-222222222222",
  requestId: "33333333-3333-4333-8333-333333333333",
  connection: {
    id: "44444444-4444-4444-8444-444444444444",
    telegram_bot_id: "777000",
    status: "WORKING",
    status_reason: null,
    telegram_token_encrypted: "ciphertext",
    webhook_path_token: "old-path",
    metadata: { telegram: { integration_mode: "managed", token_last4: "7890" } },
  },
};

describe("archiveTelegramConnection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.updates.length = 0;
    h.decrypt.mockResolvedValue("synthetic-token");
    h.encrypt.mockResolvedValue("rotated-secret-ciphertext");
    h.finish.mockResolvedValue(undefined);
    h.closePausedNotice.mockResolvedValue("resolvido");
    h.reserve.mockResolvedValue({ finish: h.finish });
    h.deactivate.mockResolvedValue({ allowed: true, nextStatus: "deleted" });
    h.from.mockImplementation((table: string) => {
      const chain: Record<string, unknown> = {
        update: vi.fn((patch: Record<string, unknown>) => {
          h.updates.push(patch);
          return chain;
        }),
        eq: vi.fn(() => chain),
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ error: null }).then(resolve),
      };
      if (table !== "channel_sessions") throw new Error(`unexpected_table:${table}`);
      return chain;
    });
  });

  it("uses core lifecycle and archives the canonical session while rotating local webhook secrets", async () => {
    const result = await archiveTelegramConnection(input);

    expect(result).toMatchObject({ ok: true, webhookRemoved: true, warningCode: null });
    expect(h.reserve).toHaveBeenCalledWith(
      input.authDb,
      input.admin,
      expect.objectContaining({ channelSessionId: input.connection.id, action: "deactivate" }),
    );
    expect(h.deactivate).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: input.connection.id, expectedAccountId: "777000" }),
      expect.objectContaining({ provider: "telegram", status: "active" }),
      "delete",
    );
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).toMatchObject({
      status: "STOPPED",
      status_reason: "telegram_connection_deleted",
      archived_at: expect.any(String),
      telegram_token_encrypted: null,
      webhook_path_token: expect.not.stringMatching("old-path"),
      webhook_secret_encrypted: "rotated-secret-ciphertext",
      metadata: { telegram: { integration_mode: "managed", token_last4: "----" } },
    });
    expect(h.finish).toHaveBeenCalledWith("succeeded");
    expect(h.closePausedNotice).toHaveBeenCalledWith(input.admin, {
      id: input.connection.id,
      organization_id: input.organizationId,
    });
  });

  it("fails closed when reservation fails instead of archiving during a concurrent operation", async () => {
    h.reserve.mockRejectedValue(
      new TelegramConnectionReservationError("telegram_connection_in_progress", 409),
    );

    const result = await archiveTelegramConnection(input);

    expect(result).toMatchObject({
      ok: false,
      code: "telegram_connection_in_progress",
      status: 409,
    });
    expect(h.deactivate).not.toHaveBeenCalled();
    expect(h.updates).toHaveLength(0);
  });

  it("archives best-effort on provider failure and finishes the durable reservation as failed", async () => {
    h.deactivate.mockRejectedValue(new Error("telegram_delete_webhook_failed: synthetic detail"));

    const result = await archiveTelegramConnection(input);

    expect(result).toMatchObject({
      ok: true,
      webhookRemoved: false,
      warningCode: "telegram_delete_webhook_failed",
    });
    expect(h.updates).toHaveLength(1);
    expect(h.finish).toHaveBeenCalledWith("failed");
  });
});
