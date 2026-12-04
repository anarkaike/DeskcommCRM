import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  moduloLigado: vi.fn(),
  process: vi.fn(),
  decrypt: vi.fn(),
  send: vi.fn(),
  credentials: vi.fn(),
  admin: vi.fn(),
}));

vi.mock("@/lib/instalacao/modulos", () => ({ moduloLigado: h.moduloLigado }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: h.admin }));
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: h.decrypt }));
vi.mock("@/lib/channels/bot/credentials", () => ({ telegramCredsForBotId: h.credentials }));
vi.mock("@/lib/channels/telegram/bot-api", () => ({ sendTelegramText: h.send }));
vi.mock("@/app/api/v1/webhooks/_entrada-do-canal", () => ({
  processarEntradaDoCanal: (...args: unknown[]) => h.process(...args),
}));

import { POST } from "@/app/api/v1/webhooks/channel/[token]/route";
import { telegramAdapter } from "@/lib/channels/adapters/telegram";
import { telegramModuleDisabledResponse } from "./module-guard";

const session = {
  id: "session-1",
  organization_id: "org-1",
  provider: "telegram",
  display_name: "Bot Telegram gerenciado",
  phone_number: null,
  status: "WORKING",
  status_reason: null,
  webhook_secret_encrypted: "encrypted-webhook-secret",
  telegram_bot_id: "777",
  telegram_bot_connection_id: "connection-1",
  telegram_token_encrypted: "encrypted-bot-token",
  webhook_path_token: "path-token-12345678",
  metadata: { telegram: { integration_mode: "managed" } },
  archived_at: null,
};

function query(table: string) {
  const result = table === "channel_sessions" ? session : { id: "grant-1" };
  const builder = {
    select: vi.fn(() => builder),
    eq: vi.fn(() => builder),
    in: vi.fn(() => builder),
    is: vi.fn(() => builder),
    limit: vi.fn(() => builder),
    maybeSingle: vi.fn(async () => ({ data: result, error: null })),
  };
  return builder;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.moduloLigado.mockResolvedValue(false);
  h.admin.mockReturnValue({ from: (table: string) => query(table) });
  h.process.mockResolvedValue(new Response("accepted", { status: 200 }));
  h.decrypt.mockResolvedValue("synthetic-webhook-secret");
  h.credentials.mockResolvedValue({ botId: "777", token: "synthetic-bot-token" });
  h.send.mockResolvedValue({ messageId: "88", chatId: "987654321", date: 1_800_000_000 });
});

describe("módulo Telegram desligado com bot já conectado", () => {
  it("oculta o gerenciamento, mas mantém recebimento e resposta do mesmo bot", async () => {
    const adminResponse = await telegramModuleDisabledResponse("request-off");
    expect(adminResponse?.status).toBe(404);

    const inbound = await POST(
      new Request("https://crm.example.test/api/v1/webhooks/channel/path-token-12345678", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ update_id: 42, message: { text: "oi" } }),
      }) as never,
      { params: Promise.resolve({ token: "path-token-12345678" }) },
    );
    expect(inbound.status).toBe(200);
    expect(h.process).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sessao: expect.objectContaining({ id: session.id }) }),
    );

    await expect(
      telegramAdapter.send({
        organizationId: session.organization_id,
        actorType: "user",
        sessionRef: session.telegram_bot_id,
        to: "987654321",
        providerConversationId: "987654321",
        kind: "text",
        body: "Olá",
      }),
    ).resolves.toEqual({ externalId: "tg:777:987654321:88" });
    expect(h.send).toHaveBeenCalledWith({
      token: "synthetic-bot-token",
      chatId: "987654321",
      text: "Olá",
    });
    // Only the management guard asks the installation flag; ingress and adapter
    // delivery remain available to sessions that were already connected.
    expect(h.moduloLigado).toHaveBeenCalledTimes(1);
  });
});
