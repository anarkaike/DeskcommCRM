import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  decrypt: vi.fn(),
  validate: vi.fn(),
  setWebhook: vi.fn(),
  deleteWebhook: vi.fn(),
  webhookInfo: vi.fn(),
  base: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: mocks.from }) }));
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: mocks.decrypt }));
vi.mock("./bot-api", () => ({
  deleteTelegramWebhook: mocks.deleteWebhook,
  getTelegramWebhookInfo: mocks.webhookInfo,
  setTelegramWebhook: mocks.setWebhook,
  validateTelegramBotToken: mocks.validate,
}));
vi.mock("@/lib/webhooks/url-publica", () => ({
  basePublicaDoWebhookTelegram: mocks.base,
}));

import { telegramConnectionDriver } from "./connection-driver";

function query(data: unknown) {
  const self = {
    select: vi.fn(() => self),
    eq: vi.fn(() => self),
    is: vi.fn(() => self),
    maybeSingle: vi.fn(async () => ({ data, error: null })),
  };
  return self;
}

describe("Telegram core connection driver", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.from.mockReturnValue(
      query({
        telegram_bot_id: "777",
        telegram_token_encrypted: "encrypted-bot-token",
        webhook_path_token: "opaque-path-token",
        webhook_secret_encrypted: "encrypted-webhook-secret",
        status: "STOPPED",
      }),
    );
    mocks.decrypt.mockResolvedValue("decrypted-secret");
    mocks.validate.mockResolvedValue({
      id: "777",
      username: "servinder_bot",
      firstName: "Servinder",
    });
    mocks.setWebhook.mockResolvedValue(undefined);
    mocks.base.mockReturnValue("https://crm.example");
  });

  it("validates identity and registers the multibot webhook through the core URL", async () => {
    await telegramConnectionDriver.activate({
      organizationId: "org-1",
      connectionId: "session-1",
      actorUserId: "user-1",
      expectedAccountId: "777",
      request: { headers: new Headers(), nextUrl: new URL("https://crm.example") },
    });
    expect(mocks.setWebhook).toHaveBeenCalledWith({
      token: "decrypted-secret",
      url: "https://crm.example/api/v1/webhooks/channel/opaque-path-token",
      secretToken: "decrypted-secret",
      allowedUpdates: ["message", "callback_query", "chat_member", "my_chat_member"],
    });
  });

  it("refuses credential substitution before changing the webhook", async () => {
    mocks.validate.mockResolvedValue({
      id: "999",
      username: "other_bot",
      firstName: "Other",
    });
    await expect(
      telegramConnectionDriver.activate({
        organizationId: "org-1",
        connectionId: "session-1",
        actorUserId: "user-1",
        expectedAccountId: "777",
        request: { headers: new Headers(), nextUrl: new URL("https://crm.example") },
      }),
    ).rejects.toThrow("telegram_bot_identity_mismatch");
    expect(mocks.setWebhook).not.toHaveBeenCalled();
  });
});
