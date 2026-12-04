import { describe, expect, it, vi } from "vitest";

import {
  atualizarEstadoDaSessaoTelegram,
  isManagedTelegramSession,
  prepararSessaoTelegram,
  resolverSessaoTelegram,
  telegramSessionReferenceKeys,
} from "./session";

function bancoMock(existingSession: { id: string } | null | Array<{ id: string }>) {
  const writes: Array<{ kind: "insert" | "update"; value: Record<string, unknown> }> = [];
  const filters: string[] = [];
  const query: Record<string, unknown> = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "or")
          return (filter: string) => {
            filters.push(filter);
            return query;
          };
        if (property === "insert" || property === "update")
          return (value: Record<string, unknown>) => {
            writes.push({ kind: property, value });
            return query;
          };
        if (property === "then")
          return (resolve: (result: unknown) => unknown) =>
            resolve({
              data: Array.isArray(existingSession)
                ? existingSession
                : existingSession
                  ? [existingSession]
                  : [],
              error: null,
            });
        return () => query;
      },
    },
  );
  const admin = { from: vi.fn(() => query) } as never;
  return { admin, writes, filters };
}

describe("resolverSessaoTelegram", () => {
  it("resolve tanto o ID canônico quanto o alias legado dentro da organização", async () => {
    const session = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    const { admin, filters } = bancoMock(session);

    await expect(
      resolverSessaoTelegram(admin, {
        organizationId: "11111111-1111-4111-8111-111111111111",
        referenceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      }),
    ).resolves.toMatchObject({ session, error: null });
    expect(filters).toEqual([
      "id.eq.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb,telegram_bot_connection_id.eq.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    ]);
  });

  it("recusa referência que não seja UUID antes de compô-la num filtro PostgREST", async () => {
    const { admin, filters } = bancoMock(null);

    await expect(
      resolverSessaoTelegram(admin, {
        organizationId: "11111111-1111-4111-8111-111111111111",
        referenceId: "x,provider.eq.whatsapp",
      }),
    ).resolves.toMatchObject({
      session: null,
      error: { code: "invalid_telegram_session_reference" },
    });
    expect(filters).toEqual([]);
  });

  it("falha explicitamente se o ID canônico de uma sessão colidir com alias de outra", async () => {
    const { admin } = bancoMock([
      { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    ]);

    await expect(
      resolverSessaoTelegram(admin, {
        organizationId: "11111111-1111-4111-8111-111111111111",
        referenceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      }),
    ).resolves.toMatchObject({
      session: null,
      error: { code: "ambiguous_telegram_session_reference" },
    });
  });
});

describe("telegramSessionReferenceKeys", () => {
  it("retorna ID canônico antes do alias, removendo duplicatas e nulos", () => {
    expect(
      telegramSessionReferenceKeys({
        id: "session-id",
        telegram_bot_connection_id: "legacy-id",
      }),
    ).toEqual(["session-id", "legacy-id"]);
    expect(
      telegramSessionReferenceKeys({ id: "same-id", telegram_bot_connection_id: "same-id" }),
    ).toEqual(["same-id"]);
    expect(
      telegramSessionReferenceKeys({ id: "native-session", telegram_bot_connection_id: null }),
    ).toEqual(["native-session"]);
  });
});

describe("isManagedTelegramSession", () => {
  it("preserva a identificação gerenciada depois da retirada do alias", () => {
    expect(
      isManagedTelegramSession({
        metadata: { telegram: { integration_mode: "managed" } },
      }),
    ).toBe(true);
  });

  it("mantém compatibilidade com alias antigo e não classifica sessão oficial nativa", () => {
    expect(isManagedTelegramSession({ telegram_bot_connection_id: "legacy-id" })).toBe(true);
    expect(
      isManagedTelegramSession({ metadata: { telegram: { integration_mode: "native" } } }),
    ).toBe(false);
    expect(isManagedTelegramSession({})).toBe(false);
  });
});

describe("prepararSessaoTelegram", () => {
  it("grava na sessão core o token já cifrado, sem substituí-lo por texto claro", async () => {
    const { admin, writes } = bancoMock(null);

    await expect(
      prepararSessaoTelegram(admin, {
        organizationId: "org-1",
        connectionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        botId: "777",
        displayName: "Atendimento",
        actorUserId: "user-1",
        encryptedToken: "ciphertext:bot-token",
        webhookPathToken: "opaque-path-token",
        encryptedSecret: "ciphertext:webhook-secret",
      }),
    ).resolves.toBe(true);

    expect(writes).toEqual([
      {
        kind: "insert",
        value: expect.objectContaining({
          telegram_bot_id: "777",
          telegram_token_encrypted: "ciphertext:bot-token",
          webhook_path_token: "opaque-path-token",
          webhook_secret_encrypted: "ciphertext:webhook-secret",
          status: "STOPPED",
        }),
      },
    ]);
  });

  it("atualiza a credencial core ao preparar uma sessão gerenciada já existente", async () => {
    const { admin, writes } = bancoMock({ id: "session-1" });

    await expect(
      prepararSessaoTelegram(admin, {
        organizationId: "org-1",
        connectionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        botId: "777",
        displayName: "Atendimento",
        actorUserId: "user-1",
        encryptedToken: "ciphertext:rotated-bot-token",
        webhookPathToken: "opaque-path-token",
        encryptedSecret: "ciphertext:new-webhook-secret",
      }),
    ).resolves.toBe(true);

    expect(writes).toEqual([
      {
        kind: "update",
        value: expect.objectContaining({
          telegram_bot_id: "777",
          telegram_token_encrypted: "ciphertext:rotated-bot-token",
          webhook_secret_encrypted: "ciphertext:new-webhook-secret",
        }),
      },
    ]);
  });

  it("revoga o caminho anterior sem gravar NULL no segredo obrigatório da sessão", async () => {
    const { admin, writes } = bancoMock({ id: "session-1" });

    await expect(
      atualizarEstadoDaSessaoTelegram(admin, {
        organizationId: "org-1",
        connectionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        status: "STOPPED",
        reason: "telegram_paused",
        webhookPathToken: "rotated-opaque-path-token",
      }),
    ).resolves.toBe(true);

    expect(writes).toEqual([
      {
        kind: "update",
        value: expect.objectContaining({
          status: "STOPPED",
          status_reason: "telegram_paused",
          webhook_path_token: "rotated-opaque-path-token",
        }),
      },
    ]);
  });
});
