import { beforeEach, describe, expect, it, vi } from "vitest";
import { metadataInicialDoCanal } from "@/lib/ai/elegibilidade/pre-go-live";

const mocks = vi.hoisted(() => ({
  getIdentity: vi.fn(),
  encrypt: vi.fn(),
  insert: vi.fn(),
  rpc: vi.fn(),
  from: vi.fn(),
  sessions: [] as Array<Record<string, unknown>>,
  reserve: vi.fn(),
  finish: vi.fn(),
  reactivate: vi.fn(),
}));

vi.mock("./bot-api", () => ({ getTelegramBotIdentity: mocks.getIdentity }));
vi.mock("@/lib/webhooks/secrets", () => ({ encryptWebhookSecret: mocks.encrypt }));
vi.mock("@/lib/channels/reactivate", () => ({
  reactivateChannelSession: (...args: unknown[]) => mocks.reactivate(...args),
}));
vi.mock("./reservation", () => ({
  TelegramConnectionReservationError: class TelegramConnectionReservationError extends Error {
    constructor(
      public code: string,
      public status: number,
    ) {
      super(code);
    }
  },
  reserveTelegramConnection: (...args: unknown[]) => mocks.reserve(...args),
}));

import {
  createTelegramBotConnection,
  legacyTelegramStatusFromSession,
  saveTelegramBotBindings,
} from "./connection-admin";

const ORG = "11111111-1111-4111-8111-111111111111";
const ACTOR = "22222222-2222-4222-8222-222222222222";
const TOKEN = "123456789:AAH-um-token-bem-comprido";
const admin = {
  from: mocks.from,
  rpc: mocks.rpc,
} as never;

describe("serviço administrativo de conexão Telegram", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessions = [];
    mocks.from.mockImplementation(() => {
      const chain: Record<string, unknown> = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        insert: mocks.insert,
        then: (resolve: (value: unknown) => unknown) =>
          Promise.resolve({ data: mocks.sessions, error: null }).then(resolve),
      };
      return chain;
    });
    mocks.getIdentity.mockResolvedValue({
      id: "987654321",
      username: "acme_bot",
      firstName: "Acme",
    });
    mocks.encrypt.mockResolvedValue("ciphertext-token");
    mocks.finish.mockResolvedValue(undefined);
    mocks.reserve.mockResolvedValue({ finish: mocks.finish });
    mocks.reactivate.mockResolvedValue({ error: null, schemaOutdated: false, reactivated: true });
    mocks.insert.mockReturnValue({
      select: () => ({
        maybeSingle: async () => ({
          data: {
            id: "33333333-3333-4333-8333-333333333333",
            telegram_bot_connection_id: "33333333-3333-4333-8333-333333333333",
            telegram_bot_id: "987654321",
            display_name: "Acme",
            telegram_token_encrypted: "ciphertext-token",
            status: "STOPPED",
            status_reason: "telegram_draft",
            created_at: "2026-11-29T00:00:00Z",
            metadata: {
              telegram: {
                integration_mode: "managed",
                bot_username: "acme_bot",
                token_last4: "rido",
              },
            },
          },
          error: null,
        }),
      }),
    });
  });

  it("traduz estados da sessão central sem perder os estados do bot gerenciado", () => {
    expect(legacyTelegramStatusFromSession({ status: "WORKING", status_reason: null })).toBe(
      "active",
    );
    expect(
      legacyTelegramStatusFromSession({ status: "STOPPED", status_reason: "telegram_configured" }),
    ).toBe("configured");
    expect(
      legacyTelegramStatusFromSession({ status: "STOPPED", status_reason: "telegram_paused" }),
    ).toBe("paused");
    expect(
      legacyTelegramStatusFromSession({
        status: "STOPPED",
        status_reason: "telegram_disconnected",
      }),
    ).toBe("disconnected");
    expect(legacyTelegramStatusFromSession({ status: "FAILED", status_reason: null })).toBe(
      "error",
    );
    expect(
      legacyTelegramStatusFromSession({
        status: "WORKING",
        status_reason: null,
        archived_at: "2026-11-29",
      }),
    ).toBe("deleted");
  });

  it("valida e cifra a credencial antes de persistir a identidade da conexão", async () => {
    mocks.encrypt
      .mockResolvedValueOnce("encrypted-bot-token")
      .mockResolvedValueOnce("encrypted-webhook-secret");
    const result = await createTelegramBotConnection(admin, {
      organizationId: ORG,
      actorUserId: ACTOR,
      token: ` ${TOKEN} `,
    });

    expect(result).toMatchObject({ ok: true, bot: { telegram_bot_id: "987654321" } });
    expect(mocks.getIdentity).toHaveBeenCalledWith(TOKEN);
    expect(mocks.encrypt).toHaveBeenCalledWith(admin, TOKEN);
    expect(mocks.from).toHaveBeenCalledWith("channel_sessions");
    expect(mocks.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "telegram",
        organization_id: ORG,
        id: expect.any(String),
        created_by: ACTOR,
        telegram_token_encrypted: "encrypted-bot-token",
        metadata: expect.objectContaining({
          ...metadataInicialDoCanal(),
          telegram: expect.objectContaining({ integration_mode: "managed" }),
        }),
        status: "STOPPED",
        status_reason: "telegram_draft",
      }),
    );
    const inserted = mocks.insert.mock.calls[0]?.[0] as Record<string, unknown>;
    const generatedSecret = mocks.encrypt.mock.calls[1]?.[1] as string;
    const webhookPath = inserted.webhook_path_token as string;
    expect(mocks.encrypt).toHaveBeenCalledTimes(2);
    expect(generatedSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(webhookPath).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(webhookPath).not.toBe(generatedSecret);
    expect(mocks.encrypt).toHaveBeenNthCalledWith(2, admin, generatedSecret);
    expect(inserted.webhook_secret_encrypted).toBe("encrypted-webhook-secret");
    expect(inserted).not.toHaveProperty("telegram_bot_connection_id");
    expect(inserted).toMatchObject({
      webhook_path_token: webhookPath,
      webhook_secret_encrypted: "encrypted-webhook-secret",
    });
    expect(JSON.stringify(inserted)).not.toContain(TOKEN);
    expect(JSON.stringify(inserted)).not.toContain(generatedSecret);
    expect(JSON.stringify(result)).not.toContain(generatedSecret);
  });

  it("gera um caminho de webhook isolado para cada bot", async () => {
    mocks.getIdentity
      .mockResolvedValueOnce({ id: "987654321", username: "first_bot", firstName: "First" })
      .mockResolvedValueOnce({ id: "123456789", username: "second_bot", firstName: "Second" });

    await createTelegramBotConnection(admin, {
      organizationId: ORG,
      actorUserId: ACTOR,
      token: "123456789:first-synthetic-token",
    });
    await createTelegramBotConnection(admin, {
      organizationId: ORG,
      actorUserId: ACTOR,
      token: "987654321:second-synthetic-token",
    });

    const first = mocks.insert.mock.calls[0]?.[0] as Record<string, unknown>;
    const second = mocks.insert.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(first.webhook_path_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(second.webhook_path_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.webhook_path_token).not.toBe(second.webhook_path_token);
  });

  it("restaura a linha gerenciada arquivada, preservando nome, caminho, grants e histórico", async () => {
    mocks.sessions = [
      {
        id: "33333333-3333-4333-8333-333333333333",
        telegram_bot_connection_id: null,
        telegram_bot_id: "987654321",
        display_name: "Nome editado",
        metadata: {
          custom: { preserve: true },
          telegram: { integration_mode: "managed", token_last4: "old!" },
        },
        archived_at: "2026-11-20T12:00:00Z",
        created_at: "2026-10-01T12:00:00Z",
        webhook_path_token: "stable-opaque-path",
      },
    ];
    mocks.encrypt
      .mockResolvedValueOnce("new-token-ciphertext")
      .mockResolvedValueOnce("new-webhook-secret-ciphertext");

    const result = await createTelegramBotConnection(admin, {
      organizationId: ORG,
      actorUserId: ACTOR,
      requestId: "55555555-5555-4555-8555-555555555555",
      authDb: {} as never,
      token: TOKEN,
      displayName: "Nome digitado no formulário",
    });

    expect(result).toMatchObject({
      ok: true,
      bot: {
        id: "33333333-3333-4333-8333-333333333333",
        display_name: "Nome editado",
        status: "configured",
        restored: true,
        created_at: "2026-10-01T12:00:00Z",
      },
    });
    expect(mocks.reserve).toHaveBeenCalledWith(
      {},
      admin,
      expect.objectContaining({
        channelSessionId: "33333333-3333-4333-8333-333333333333",
        botId: "987654321",
        action: "reactivate",
        allowArchived: true,
      }),
    );
    expect(mocks.reactivate).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({
        organizationId: ORG,
        channelSessionId: "33333333-3333-4333-8333-333333333333",
        archivedAt: "2026-11-20T12:00:00Z",
      }),
      expect.objectContaining({
        display_name: "Nome editado",
        webhook_path_token: "stable-opaque-path",
        telegram_token_encrypted: "new-token-ciphertext",
        webhook_secret_encrypted: "new-webhook-secret-ciphertext",
        status: "STOPPED",
        status_reason: "telegram_configured",
        metadata: expect.objectContaining({
          custom: { preserve: true },
          telegram: expect.objectContaining({ integration_mode: "managed", token_last4: "rido" }),
        }),
      }),
      expect.objectContaining({ userId: ACTOR, requestId: "55555555-5555-4555-8555-555555555555" }),
    );
    expect(mocks.finish).toHaveBeenCalledWith("succeeded");
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("falha fechada se mais de uma sessão arquivada tiver a mesma identidade", async () => {
    mocks.sessions = [
      {
        id: "33333333-3333-4333-8333-333333333333",
        telegram_bot_id: "987654321",
        display_name: "Antiga A",
        archived_at: "2026-11-20T12:00:00Z",
        metadata: { telegram: { integration_mode: "managed" } },
      },
      {
        id: "44444444-4444-4444-8444-444444444444",
        telegram_bot_id: "987654321",
        display_name: "Antiga B",
        archived_at: "2026-11-21T12:00:00Z",
        metadata: { telegram: { integration_mode: "managed" } },
      },
    ];

    const result = await createTelegramBotConnection(admin, {
      organizationId: ORG,
      actorUserId: ACTOR,
      token: TOKEN,
    });

    expect(result).toEqual({ ok: false, reason: "archived_session_ambiguous" });
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.reactivate).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("não grava quando a API do Telegram rejeita o token", async () => {
    mocks.getIdentity.mockRejectedValue(new Error("telegram_get_me_failed: 401 Unauthorized"));

    const result = await createTelegramBotConnection(admin, {
      organizationId: ORG,
      actorUserId: ACTOR,
      token: TOKEN,
    });

    expect(result).toEqual({
      ok: false,
      reason: "invalid_credentials",
      detail: "telegram_token_rejected",
    });
    expect(mocks.encrypt).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("não classifica falha de rede como token inválido e não persiste a conexão", async () => {
    mocks.getIdentity.mockRejectedValue(new Error("telegram_network_error_TIMEOUT"));

    const result = await createTelegramBotConnection(admin, {
      organizationId: ORG,
      actorUserId: ACTOR,
      token: TOKEN,
    });

    expect(result).toEqual({
      ok: false,
      reason: "credential_validation_unavailable",
      detail: "telegram_network_error_TIMEOUT",
    });
    expect(mocks.encrypt).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("mantém o diagnóstico do Telegram sem expor a credencial em falhas não autenticadas", async () => {
    mocks.getIdentity.mockRejectedValue(
      new Error("telegram_get_me_failed: 503 Telegram is temporarily unavailable"),
    );

    const result = await createTelegramBotConnection(admin, {
      organizationId: ORG,
      actorUserId: ACTOR,
      token: TOKEN,
    });

    expect(result).toEqual({
      ok: false,
      reason: "credential_validation_unavailable",
      detail: "telegram_get_me_failed: 503 Telegram is temporarily unavailable",
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("devolve um conflito explícito se o índice único já contém esse bot", async () => {
    mocks.insert.mockReturnValue({
      select: () => ({ maybeSingle: async () => ({ data: null, error: { code: "23505" } }) }),
    });

    const result = await createTelegramBotConnection(admin, {
      organizationId: ORG,
      actorUserId: ACTOR,
      token: TOKEN,
    });

    expect(result).toEqual({ ok: false, reason: "bot_already_registered" });
  });

  it("grava permissões pelo RPC compartilhado e encaminha tenant e ator", async () => {
    mocks.rpc.mockResolvedValue({ data: true, error: null });
    const bindings = [{ surface: "inbox", capabilities: ["receive_messages"] }];

    await saveTelegramBotBindings(admin, {
      organizationId: ORG,
      connectionId: "33333333-3333-4333-8333-333333333333",
      actorUserId: ACTOR,
      bindings,
    });

    expect(mocks.rpc).toHaveBeenCalledWith("fn_telegram_bot_save_bindings", {
      p_organization_id: ORG,
      p_connection_id: "33333333-3333-4333-8333-333333333333",
      p_actor_user_id: ACTOR,
      p_bindings: bindings,
    });
  });
});
