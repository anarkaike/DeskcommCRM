import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ORG = "11111111-1111-4111-8111-111111111111";
const CONNECTION = "22222222-2222-4222-8222-222222222222";
const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  setWebhook: vi.fn(),
  decrypt: vi.fn(),
  finishReservation: vi.fn(),
}));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: vi.fn(async () => ({
    ok: true,
    user: { id: "33333333-3333-4333-8333-333333333333" },
    org: { orgId: "11111111-1111-4111-8111-111111111111" },
  })),
}));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => mocks }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ rpc: mocks.rpc }) }));
vi.mock("@/lib/channels/telegram/module-guard", () => ({
  telegramModuleDisabledResponse: vi.fn(async () => null),
}));
vi.mock("@/lib/channels/telegram/bot-api", () => ({ setTelegramWebhook: mocks.setWebhook }));
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: mocks.decrypt }));
vi.mock("@/lib/webhooks/url-publica", () => ({
  basePublicaDoWebhookTelegram: () => "https://crm.example.test",
}));
vi.mock("@/lib/channels/telegram/reservation", () => ({
  reserveTelegramConnection: vi.fn(async () => ({ finish: mocks.finishReservation })),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));

import { GET, PATCH } from "./route";

function request(bindings: unknown[], connectionId = CONNECTION) {
  return new NextRequest("http://localhost/api/v1/channels/telegram", {
    method: "PATCH",
    body: JSON.stringify({ connection_id: connectionId, bindings }),
  });
}

describe("configurações editáveis do Telegram", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rpc.mockResolvedValue({ data: true, error: null });
    mocks.setWebhook.mockResolvedValue(undefined);
    mocks.decrypt.mockImplementation(async (_admin: unknown, value: string) => `plain:${value}`);
    mocks.finishReservation.mockResolvedValue(undefined);
    mocks.from.mockImplementation((table: string) => {
      let resolverLookup = false;
      const data =
        table === "channel_sessions"
          ? {
              id: "44444444-4444-4444-8444-444444444444",
              telegram_bot_connection_id: CONNECTION,
              status: "WORKING",
              status_reason: null,
              archived_at: null,
              metadata: {},
              webhook_path_token: null,
            }
          : table === "telegram_bot_bindings"
            ? [{ surface: "inbox" }, { surface: "agent_tools" }]
            : [
                { surface: "inbox", capability: "proactive_send" },
                { surface: "agent_tools", capability: "tool_read" },
              ];
      const chain = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        is: vi.fn(() => chain),
        or: vi.fn(() => {
          resolverLookup = true;
          return chain;
        }),
        limit: vi.fn(() => chain),
        in: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => ({ data, error: null })),
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data: resolverLookup ? [data] : data, error: null }).then(resolve),
      };
      return chain;
    });
  });

  it("salva no bot ativo e preserva capacidades e superfícies fora do formulário", async () => {
    const response = await PATCH(
      request([{ surface: "inbox", capabilities: ["receive_messages", "human_replies"] }]),
    );
    expect(response.status).toBe(200);
    expect(mocks.from).toHaveBeenCalledWith("channel_sessions");
    expect(mocks.rpc).toHaveBeenCalledWith(
      "fn_telegram_bot_save_bindings",
      expect.objectContaining({
        p_organization_id: ORG,
        p_connection_id: "44444444-4444-4444-8444-444444444444",
        p_bindings: [
          {
            surface: "inbox",
            capabilities: ["receive_messages", "human_replies", "proactive_send"],
          },
          { surface: "agent_tools", capabilities: ["tool_read"] },
        ],
      }),
    );
  });

  it("recusa concessão de capacidades não editáveis enviada pelo cliente", async () => {
    const response = await PATCH(
      request([{ surface: "inbox", capabilities: ["receive_messages", "proactive_send"] }]),
    );
    expect(response.status).toBe(422);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("recusa superfícies duplicadas antes de consultar ou gravar a conexão", async () => {
    const response = await PATCH(
      request([
        { surface: "inbox", capabilities: ["receive_messages"] },
        { surface: "inbox", capabilities: ["human_replies"] },
      ]),
    );
    expect(response.status).toBe(422);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("recusa mensagens de grupo sem permissão para receber mensagens", async () => {
    const response = await PATCH(request([{ surface: "inbox", capabilities: ["group_messages"] }]));
    expect(response.status).toBe(422);
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("salva configurações quando o cliente já envia o ID canônico sem alias", async () => {
    const canonicalId = "44444444-4444-4444-8444-444444444444";
    const session = {
      id: canonicalId,
      telegram_bot_connection_id: null,
      telegram_bot_id: "777000",
      status: "WORKING",
      status_reason: null,
      archived_at: null,
      metadata: { telegram: { integration_mode: "managed" } },
      webhook_path_token: null,
      telegram_token_encrypted: "encrypted",
      webhook_secret_encrypted: null,
    };
    mocks.from.mockImplementation((table: string) => {
      const data =
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_bindings"
            ? [{ surface: "inbox" }]
            : [{ surface: "inbox", capability: "proactive_send" }];
      let resolverLookup = false;
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        is: vi.fn(() => chain),
        or: vi.fn(() => {
          resolverLookup = true;
          return chain;
        }),
        limit: vi.fn(() => chain),
        in: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => ({ data, error: null })),
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data: resolverLookup ? [session] : data, error: null }).then(resolve),
      };
      return chain;
    });

    const response = await PATCH(
      request(
        [{ surface: "inbox", capabilities: ["receive_messages", "human_replies"] }],
        canonicalId,
      ),
    );
    expect(response.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith(
      "fn_telegram_bot_save_bindings",
      expect.objectContaining({ p_connection_id: canonicalId }),
    );
  });

  it("reconcilia allowed_updates do webhook ativo com os grants efetivos", async () => {
    const session = {
      id: "44444444-4444-4444-8444-444444444444",
      telegram_bot_connection_id: CONNECTION,
      telegram_bot_id: "987654321",
      status: "WORKING",
      status_reason: null,
      archived_at: null,
      metadata: { telegram: { integration_mode: "managed" } },
      telegram_token_encrypted: "encrypted-token",
      webhook_path_token: "opaque-path",
      webhook_secret_encrypted: "encrypted-secret",
    };
    mocks.from.mockImplementation((table: string) => {
      const data =
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_bindings"
            ? [{ surface: "inbox" }]
            : [];
      let resolverLookup = false;
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        is: vi.fn(() => chain),
        or: vi.fn(() => {
          resolverLookup = true;
          return chain;
        }),
        limit: vi.fn(() => chain),
        in: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => ({ data, error: null })),
        update: vi.fn(() => chain),
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data: resolverLookup ? [session] : data, error: null }).then(resolve),
      };
      return chain;
    });

    const response = await PATCH(
      request([
        { surface: "inbox", capabilities: ["receive_messages", "group_messages"] },
        { surface: "team_alerts", capabilities: ["send_alerts"] },
      ]),
    );

    expect(response.status).toBe(200);
    expect(mocks.setWebhook).toHaveBeenCalledWith({
      token: "plain:encrypted-token",
      url: "https://crm.example.test/api/v1/webhooks/channel/opaque-path",
      secretToken: "plain:encrypted-secret",
      allowedUpdates: ["message", "callback_query", "chat_member", "my_chat_member"],
    });
    expect(mocks.finishReservation).toHaveBeenCalledWith("succeeded");
  });
});

describe("listagem dos bots Telegram gerenciados", () => {
  it("lista sessão gerenciada sem alias legado e lê permissões pelo ID canônico", async () => {
    const managedSession = {
      id: "44444444-4444-4444-8444-444444444444",
      telegram_bot_connection_id: null,
      telegram_bot_id: "777000",
      display_name: "Bot atendimento",
      telegram_token_encrypted: "ciphertext-secret-that-must-not-leak",
      webhook_secret_encrypted: "webhook-secret-that-must-not-leak",
      metadata: {
        telegram: {
          integration_mode: "managed",
          bot_username: "atendimento_bot",
          token_last4: "abcd",
        },
      },
      status: "WORKING",
      status_reason: null,
      archived_at: null,
      created_at: "2026-11-29T12:00:00Z",
      updated_at: "2026-11-29T12:00:00Z",
    };
    const nativeSession = {
      ...managedSession,
      id: "55555555-5555-4555-8555-555555555555",
      metadata: {},
    };
    mocks.from.mockImplementation((table: string) => {
      const data =
        table === "channel_sessions"
          ? [managedSession, nativeSession]
          : table === "telegram_bot_bindings"
            ? [{ connection_id: managedSession.id, surface: "inbox" }]
            : [
                {
                  connection_id: managedSession.id,
                  surface: "inbox",
                  capability: "receive_messages",
                },
              ];
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        is: vi.fn(() => chain),
        order: vi.fn(() => chain),
        in: vi.fn(() => chain),
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data, error: null }).then(resolve),
      };
      return chain;
    });

    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.bots).toHaveLength(1);
    expect(body.data.bots[0]).toMatchObject({
      id: managedSession.id,
      channel_session_id: managedSession.id,
      token_last4: "abcd",
      bindings: [{ surface: "inbox", capabilities: ["receive_messages"] }],
    });
    expect(JSON.stringify(body)).not.toContain("ciphertext-secret-that-must-not-leak");
    expect(JSON.stringify(body)).not.toContain("webhook-secret-that-must-not-leak");
    expect(body.data.bots[0]).not.toHaveProperty("telegram_token_encrypted");
    expect(mocks.from).toHaveBeenCalledWith("telegram_bot_bindings");
    expect(mocks.from).toHaveBeenCalledWith("telegram_bot_surface_capabilities");
  });

  it("expõe o ID canônico mesmo quando a sessão ainda tem alias legado", async () => {
    const managedSession = {
      id: "44444444-4444-4444-8444-444444444444",
      telegram_bot_connection_id: "66666666-6666-4666-8666-666666666666",
      telegram_bot_id: "777000",
      display_name: "Bot legado",
      metadata: { telegram: { integration_mode: "managed", token_last4: "abcd" } },
      status: "WORKING",
      status_reason: null,
      archived_at: null,
      created_at: "2026-11-29T12:00:00Z",
      updated_at: "2026-11-29T12:00:00Z",
    };
    mocks.from.mockImplementation((table: string) => {
      const data =
        table === "channel_sessions"
          ? [managedSession]
          : table === "telegram_bot_bindings"
            ? [{ connection_id: managedSession.telegram_bot_connection_id, surface: "inbox" }]
            : [
                {
                  connection_id: managedSession.telegram_bot_connection_id,
                  surface: "inbox",
                  capability: "receive_messages",
                },
              ];
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        is: vi.fn(() => chain),
        order: vi.fn(() => chain),
        in: vi.fn(() => chain),
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data, error: null }).then(resolve),
      };
      return chain;
    });

    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.bots).toHaveLength(1);
    expect(body.data.bots[0]).toMatchObject({
      id: managedSession.id,
      channel_session_id: managedSession.id,
      bindings: [{ surface: "inbox", capabilities: ["receive_messages"] }],
    });
    expect(body.data.bots[0].id).not.toBe(managedSession.telegram_bot_connection_id);
  });
});
