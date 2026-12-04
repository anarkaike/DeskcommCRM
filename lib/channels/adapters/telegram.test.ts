import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  sendMedia: vi.fn(),
  fetchMedia: vi.fn(),
  decrypt: vi.fn(),
  credentials: vi.fn(),
  admin: vi.fn(),
  validate: vi.fn(),
  identity: vi.fn(),
  webhookInfo: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mocks.admin }));
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: mocks.decrypt }));
vi.mock("../bot/credentials", () => ({ telegramCredsForBotId: mocks.credentials }));
vi.mock("../telegram/bot-api", () => ({
  sendTelegramText: mocks.send,
  sendTelegramMedia: mocks.sendMedia,
  fetchTelegramMedia: mocks.fetchMedia,
  getTelegramBotIdentity: mocks.identity,
  validateTelegramBotToken: mocks.validate,
  getTelegramWebhookInfo: mocks.webhookInfo,
}));

import { telegramAdapter } from "./telegram";

function query(result: unknown) {
  const q = {
    select: vi.fn(() => q),
    eq: vi.fn(() => q),
    in: vi.fn(() => q),
    is: vi.fn(() => q),
    limit: vi.fn(() => q),
    maybeSingle: vi.fn(async () => result),
  };
  return q;
}

describe("Telegram channel adapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.decrypt.mockResolvedValue("server-only-token");
    mocks.credentials.mockResolvedValue({ botId: "777", token: "server-only-token" });
    mocks.send.mockResolvedValue({ messageId: "88", chatId: "987654321", date: 1_800_000_000 });
    mocks.sendMedia.mockResolvedValue({
      messageId: "89",
      chatId: "987654321",
      date: 1_800_000_001,
    });
    mocks.fetchMedia.mockResolvedValue({
      buffer: Buffer.from("telegram-media"),
      mime: "image/jpeg",
    });
    mocks.validate.mockResolvedValue({ id: 777, username: "example_bot" });
    mocks.identity.mockResolvedValue({ id: "777", username: "example_bot", firstName: "Example" });
    mocks.webhookInfo.mockResolvedValue({
      url: "https://example.test/webhook",
      allowedUpdates: ["message", "callback_query", "chat_member", "my_chat_member"],
      lastErrorMessage: null,
    });
  });

  it("uses only the provider thread id, never a phone or WhatsApp identity", () => {
    expect(
      telegramAdapter.resolveRecipient({
        isGroup: false,
        groupChatId: null,
        phoneNumber: null,
        waIdentity: null,
        providerConversationId: "987654321",
      }),
    ).toBe("987654321");
    expect(
      telegramAdapter.resolveRecipient({
        isGroup: false,
        groupChatId: null,
        phoneNumber: "+5511999999999",
        waIdentity: "5511888888888@s.whatsapp.net",
        providerConversationId: null,
      }),
    ).toBeNull();
    expect(
      telegramAdapter.resolveRecipient({
        isGroup: true,
        groupChatId: "-100987654321",
        phoneNumber: null,
        waIdentity: null,
        providerConversationId: "-100987654321",
      }),
    ).toBe("-100987654321");
    expect(
      telegramAdapter.resolveRecipient({
        isGroup: false,
        groupChatId: null,
        phoneNumber: null,
        waIdentity: null,
        providerConversationId: "crm-contact-42",
      }),
    ).toBeNull();
  });

  it("keeps managed-bot webhook health checks after its legacy alias is retired", async () => {
    const session = query({
      data: {
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: null,
        metadata: { telegram: { integration_mode: "managed" } },
      },
      error: null,
    });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });

    await expect(
      telegramAdapter.checkHealth({ organizationId: "org-1", sessionRef: "777" } as never),
    ).resolves.toMatchObject({ status: "WORKING" });
    expect(mocks.webhookInfo).toHaveBeenCalledWith("server-only-token");
    expect(mocks.identity).toHaveBeenCalledWith("server-only-token");
  });

  it.each([401, 404])("reports Bot API HTTP %s as reachable but failed", async (status) => {
    const session = query({ data: { status: "WORKING" }, error: null });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });
    mocks.identity.mockRejectedValue(
      new Error(
        `telegram_get_me_failed: ${status} ${status === 401 ? "Unauthorized" : "Not Found"}`,
      ),
    );

    await expect(
      telegramAdapter.checkHealth({ organizationId: "org-1", sessionRef: "777" } as never),
    ).resolves.toEqual({
      reachable: true,
      status: "FAILED",
      detail: "telegram_credential_rejected",
    });
    expect(mocks.webhookInfo).not.toHaveBeenCalled();
  });

  it("reports network and timeout errors as unreachable without claiming the bot is down", async () => {
    const session = query({ data: { status: "WORKING" }, error: null });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });
    mocks.identity.mockRejectedValue(new Error("telegram_network_error_TIMEOUT"));

    await expect(
      telegramAdapter.checkHealth({ organizationId: "org-1", sessionRef: "777" } as never),
    ).resolves.toEqual({
      reachable: false,
      status: null,
      detail: "telegram_network_error_TIMEOUT",
    });
    expect(mocks.webhookInfo).not.toHaveBeenCalled();
  });

  it("resolves telegram-media references through the session-scoped Bot API fetcher", async () => {
    const session = query({ data: { status: "WORKING" }, error: null });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });

    await expect(
      telegramAdapter.fetchInboundMedia({
        organizationId: "org-1",
        sessionRef: "777",
        url: "telegram-media:file-123",
        hintMime: "image/jpeg",
      }),
    ).resolves.toMatchObject({ mime: "image/jpeg" });

    expect(mocks.credentials).toHaveBeenCalledWith(expect.anything(), {
      organizationId: "org-1",
      botId: "777",
    });
    expect(mocks.fetchMedia).toHaveBeenCalledWith({
      token: "server-only-token",
      fileId: "file-123",
      hintMime: "image/jpeg",
    });
  });

  it("sends a human text reply using the tenant bot and the saved conversation destination", async () => {
    const connection = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: { id: "capability-1" }, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? connection : capability)),
    });

    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "987654321",
        kind: "text",
        body: "Olá, Ana",
      }),
    ).resolves.toEqual({ externalId: "tg:777:987654321:88" });

    expect(connection.eq).toHaveBeenCalledWith("organization_id", "org-1");
    expect(connection.eq).toHaveBeenCalledWith("telegram_bot_id", "777");
    expect(capability.eq).toHaveBeenCalledWith("capability", "human_replies");
    expect(capability.in).toHaveBeenCalledWith("connection_id", ["session-1", "connection-1"]);
    expect(mocks.credentials).toHaveBeenCalledWith(expect.anything(), {
      organizationId: "org-1",
      botId: "777",
    });
    expect(mocks.send).toHaveBeenCalledWith({
      token: "server-only-token",
      chatId: "987654321",
      text: "Olá, Ana",
    });
  });

  it("rejects empty Telegram text before lookup or transport", async () => {
    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "987654321",
        kind: "text",
        body: "   ",
      }),
    ).rejects.toThrow("telegram_message_empty");
    expect(mocks.admin).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects malformed chat ids and text envelopes that silently carry media", async () => {
    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "987654321",
        kind: "text",
        body: "texto",
        media: { url: "https://storage.example/image", mime: "image/jpeg" },
      }),
    ).rejects.toThrow("telegram_text_message_has_media");

    const session = query({
      data: { id: "session-native", telegram_bot_id: "777", status: "WORKING" },
      error: null,
    });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });
    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "+5511999999999",
        kind: "text",
        body: "texto",
      }),
    ).rejects.toThrow("telegram_recipient_invalid");
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("keeps native Telegram sessions private and text-only", async () => {
    const session = query({
      data: { id: "session-native", telegram_bot_id: "777", status: "WORKING" },
      error: null,
    });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });

    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "-100987654321",
        kind: "text",
        body: "resposta para grupo",
      }),
    ).rejects.toThrow("telegram_group_replies_not_supported");
    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "987654321",
        kind: "image",
        media: { url: "https://storage.example/image", mime: "image/jpeg" },
      }),
    ).rejects.toThrow("telegram_media_replies_not_supported");
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.sendMedia).not.toHaveBeenCalled();
  });

  it("allows a managed group reply only with group grant and enabled group allowlist", async () => {
    const session = query({
      data: {
        id: "session-managed",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const grants = [
      query({ data: { id: "human-replies" }, error: null }),
      query({ data: { id: "group-messages" }, error: null }),
    ];
    const enabledGroup = query({ data: { id: "group-1" }, error: null });
    const grantReads: ReturnType<typeof query>[] = [];
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === "channel_sessions") return session;
        if (table === "telegram_bot_surface_capabilities") {
          const next = grants[grantReads.length] ?? grants.at(-1)!;
          grantReads.push(next);
          return next;
        }
        return enabledGroup;
      }),
    });
    mocks.send.mockResolvedValueOnce({
      messageId: "88",
      chatId: "-100987654321",
      date: 1_800_000_000,
    });

    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "crm-contact-1",
        providerConversationId: "-100987654321",
        kind: "text",
        body: "resposta autorizada",
      }),
    ).resolves.toMatchObject({ externalId: "tg:777:-100987654321:88" });

    expect(enabledGroup.eq).toHaveBeenCalledWith("group_chat_id", "-100987654321");
    expect(enabledGroup.eq).toHaveBeenCalledWith("enabled", true);
    expect(grants[1]?.in).toHaveBeenCalledWith("connection_id", [
      "session-managed",
      "connection-1",
    ]);
    expect(grants[1]?.eq).toHaveBeenCalledWith("capability", "group_messages");
    expect(mocks.credentials).toHaveBeenCalledWith(expect.anything(), {
      organizationId: "org-1",
      botId: "777",
    });
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: "-100987654321", text: "resposta autorizada" }),
    );
  });

  it("rejects a managed group reply when the group grant is missing", async () => {
    const session = query({
      data: {
        id: "session-managed",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    let grantRead = 0;
    const admin = {
      from: vi.fn((table: string) => {
        if (table === "channel_sessions") return session;
        if (table === "telegram_bot_surface_capabilities") {
          grantRead += 1;
          return query({ data: grantRead === 1 ? { id: "human-replies" } : null, error: null });
        }
        return query({ data: { id: "group-1" }, error: null });
      }),
    };
    mocks.admin.mockReturnValue(admin);

    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "-100987654321",
        kind: "text",
        body: "resposta sem grant de grupo",
      }),
    ).rejects.toThrow("telegram_group_replies_not_enabled");
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects a managed group reply when the group is no longer allowlisted", async () => {
    const session = query({
      data: {
        id: "session-managed",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    let grantRead = 0;
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === "channel_sessions") return session;
        if (table === "telegram_bot_surface_capabilities") {
          grantRead += 1;
          return query({ data: { id: `grant-${grantRead}` }, error: null });
        }
        return query({ data: null, error: null });
      }),
    });

    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "-100987654321",
        kind: "text",
        body: "resposta a grupo desativado",
      }),
    ).rejects.toThrow("telegram_group_not_allowlisted");
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("sends an interactive CRM alert through the same tenant-scoped session credentials", async () => {
    const session = query({ data: { status: "WORKING" }, error: null });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });
    const keyboard = [[{ text: "Ver casos", callbackData: "opaque-token" }]];
    const beforeSend = vi.fn(async () => undefined);

    await expect(
      telegramAdapter.sendSystemInteractiveMessage({
        organizationId: "org-1",
        sessionRef: "777",
        chatId: "-100987654321",
        text: "Caso aguardando equipe",
        inlineKeyboard: keyboard,
        beforeSend,
      }),
    ).resolves.toMatchObject({ messageId: "88" });

    expect(mocks.credentials).toHaveBeenCalledWith(expect.anything(), {
      organizationId: "org-1",
      botId: "777",
    });
    expect(mocks.send).toHaveBeenCalledWith({
      token: "server-only-token",
      chatId: "-100987654321",
      text: "Caso aguardando equipe",
      inlineKeyboard: keyboard,
    });
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(beforeSend.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.send.mock.invocationCallOrder[0],
    );
  });

  it("aborts a system alert if its last-moment eligibility guard rejects", async () => {
    const session = query({ data: { status: "WORKING" }, error: null });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });

    await expect(
      telegramAdapter.sendSystemInteractiveMessage({
        organizationId: "org-1",
        sessionRef: "777",
        chatId: "-100987654321",
        text: "Caso aguardando equipe",
        inlineKeyboard: [[{ text: "Ver casos", callbackData: "opaque-token" }]],
        beforeSend: async () => {
          throw new Error("eligibility_changed");
        },
      }),
    ).rejects.toThrow("eligibility_changed");

    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("does not send a system alert for an inactive core session", async () => {
    const session = query({ data: { status: "STOPPED" }, error: null });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });

    await expect(
      telegramAdapter.sendSystemInteractiveMessage({
        organizationId: "org-1",
        sessionRef: "777",
        chatId: "-100987654321",
        text: "Caso aguardando equipe",
        inlineKeyboard: [[{ text: "Ver casos", callbackData: "opaque-token" }]],
        beforeSend: vi.fn(),
      }),
    ).rejects.toThrow("telegram_not_configured");
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("uses the provider conversation id when the CRM recipient differs", async () => {
    const connection = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: { id: "capability-1" }, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? connection : capability)),
    });

    await telegramAdapter.send({
      organizationId: "org-1",
      actorType: "user",
      sessionRef: "777",
      to: "crm-recipient",
      providerConversationId: "-100987654321",
      kind: "text",
      body: "Oi",
    });

    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ chatId: "-100987654321" }));
  });

  it("translates the shared reply reference to Telegram's numeric message id", async () => {
    const connection = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: { id: "capability-1" }, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? connection : capability)),
    });

    await telegramAdapter.send({
      organizationId: "org-1",
      actorType: "user",
      sessionRef: "777",
      to: "987654321",
      kind: "text",
      body: "Respondendo à mensagem",
      replyToExternalId: "tg:777:987654321:51",
    });

    expect(mocks.send).toHaveBeenCalledWith({
      token: "server-only-token",
      chatId: "987654321",
      text: "Respondendo à mensagem",
      replyToMessageId: "51",
    });
  });

  it("accepts fork-era quote IDs only when their session alias and thread match", async () => {
    const connection = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: { id: "capability-1" }, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? connection : capability)),
    });

    const references = [
      ["telegram:session-1:987654321:52", "52"],
      ["telegram:connection-1:987654321:53", "53"],
      ["987654321:54", "54"],
    ] as const;
    for (const [replyToExternalId, replyToMessageId] of references) {
      await telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "987654321",
        providerConversationId: "987654321",
        kind: "text",
        body: "Respondendo à mensagem",
        replyToExternalId,
      });
      expect(mocks.send).toHaveBeenLastCalledWith(
        expect.objectContaining({ chatId: "987654321", replyToMessageId }),
      );
    }
  });

  it("sends normally without quoting when the reference belongs to another bot or chat", async () => {
    const connection = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: { id: "capability-1" }, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? connection : capability)),
    });

    for (const replyToExternalId of [
      "tg:888:987654321:55",
      "tg:777:-100987654321:56",
      "telegram:other-session:987654321:57",
    ]) {
      await telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "987654321",
        providerConversationId: "987654321",
        kind: "text",
        body: "Mensagem sem citação inválida",
        replyToExternalId,
      });
      expect(mocks.send).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ replyToMessageId: expect.any(String) }),
      );
    }
  });

  it("fails closed for non-human senders before loading credentials", async () => {
    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "system",
        sessionRef: "777",
        to: "987654321",
        kind: "text",
        body: "automated",
      }),
    ).rejects.toThrow("telegram_sender_not_allowed");
    expect(mocks.admin).not.toHaveBeenCalled();
  });

  it("allows an agent reply only when the tenant granted ai_replies", async () => {
    const connection = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: { id: "ai-capability" }, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? connection : capability)),
    });
    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "ai_agent",
        sessionRef: "777",
        to: "987654321",
        kind: "text",
        body: "Resposta automática",
      }),
    ).resolves.toEqual({ externalId: "tg:777:987654321:88" });
    expect(capability.eq).toHaveBeenCalledWith("capability", "ai_replies");
  });

  it.each([
    ["user", "human_replies"],
    ["ai_agent", "ai_replies"],
  ] as const)("rejects %s replies when the %s grant is absent", async (actorType) => {
    const session = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: null, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? session : capability)),
    });

    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType,
        sessionRef: "777",
        to: "987654321",
        kind: "text",
        body: "Mensagem bloqueada sem grant",
      }),
    ).rejects.toThrow("telegram_reply_not_enabled");

    expect(capability.eq).toHaveBeenCalledWith(
      "capability",
      actorType === "user" ? "human_replies" : "ai_replies",
    );
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("runs the shared beforeSend guard once before a customer transport call", async () => {
    const session = query({
      data: {
        id: "session-managed",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });
    const beforeSend = vi.fn(async () => undefined);

    await telegramAdapter.send({
      organizationId: "org-1",
      actorType: "user",
      sessionRef: "777",
      to: "987654321",
      kind: "text",
      body: "Envio protegido",
      beforeSend,
    });

    expect(beforeSend).toHaveBeenCalledOnce();
    expect(beforeSend.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.send.mock.invocationCallOrder[0],
    );
  });

  it("aborts customer transport when the shared beforeSend guard fails", async () => {
    const session = query({
      data: {
        id: "session-native",
        telegram_bot_id: "777",
        telegram_bot_connection_id: null,
        status: "WORKING",
      },
      error: null,
    });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });
    const beforeSend = vi.fn(async () => {
      throw new Error("channel_send_blocked");
    });

    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "987654321",
        kind: "text",
        body: "Não deve sair",
        beforeSend,
      }),
    ).rejects.toThrow("channel_send_blocked");

    expect(beforeSend).toHaveBeenCalledOnce();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("uses core-owned credentials and permissions for a native session", async () => {
    const session = query({
      data: {
        id: "session-native",
        telegram_bot_id: "777",
        telegram_bot_connection_id: null,
        status: "WORKING",
      },
      error: null,
    });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });

    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "987654321",
        kind: "text",
        body: "Mensagem oficial",
      }),
    ).resolves.toEqual({ externalId: "tg:777:987654321:88" });

    expect(mocks.credentials).toHaveBeenCalledWith(expect.anything(), {
      organizationId: "org-1",
      botId: "777",
    });
    expect(mocks.send).toHaveBeenCalledWith({
      token: "server-only-token",
      chatId: "987654321",
      text: "Mensagem oficial",
    });
  });

  it("maps a shared image envelope to Telegram media send", async () => {
    const connection = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: { id: "capability-1" }, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? connection : capability)),
    });
    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "987654321",
        kind: "image",
        body: "Legenda",
        media: { url: "https://storage.example/signed", mime: "image/jpeg", caption: "Legenda" },
      }),
    ).resolves.toEqual({ externalId: "tg:777:987654321:89" });
    expect(mocks.sendMedia).toHaveBeenCalledWith({
      token: "server-only-token",
      chatId: "987654321",
      kind: "image",
      media: { url: "https://storage.example/signed", mime: "image/jpeg", caption: "Legenda" },
    });
  });

  it("maps a shared video envelope to Telegram media send", async () => {
    const session = query({
      data: {
        id: "session-managed",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    mocks.admin.mockReturnValue({ from: vi.fn(() => session) });

    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "user",
        sessionRef: "777",
        to: "987654321",
        kind: "video",
        media: { url: "https://storage.example/video", mime: "video/mp4" },
      }),
    ).resolves.toEqual({ externalId: "tg:777:987654321:89" });

    expect(mocks.sendMedia).toHaveBeenCalledWith({
      token: "server-only-token",
      chatId: "987654321",
      kind: "video",
      media: { url: "https://storage.example/video", mime: "video/mp4" },
    });
  });

  it("preserves the synthesized OGG/Opus voice note through the shared Telegram adapter", async () => {
    const session = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: { id: "ai-capability" }, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? session : capability)),
    });

    await expect(
      telegramAdapter.send({
        organizationId: "org-1",
        actorType: "ai_agent",
        sessionRef: "777",
        to: "987654321",
        kind: "audio",
        media: {
          url: "https://storage.example/signed-voice",
          mime: "audio/ogg;codecs=opus",
        },
      }),
    ).resolves.toEqual({ externalId: "tg:777:987654321:89" });

    expect(mocks.sendMedia).toHaveBeenCalledWith({
      token: "server-only-token",
      chatId: "987654321",
      kind: "audio",
      media: {
        url: "https://storage.example/signed-voice",
        mime: "audio/ogg;codecs=opus",
      },
    });
  });

  it("uses the Telegram conversation destination for media, not the CRM recipient", async () => {
    const connection = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: { id: "capability-1" }, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? connection : capability)),
    });

    await telegramAdapter.send({
      organizationId: "org-1",
      actorType: "user",
      sessionRef: "777",
      to: "crm-recipient",
      providerConversationId: "-100987654321",
      kind: "document",
      media: { url: "https://storage.example/signed", mime: "application/pdf" },
    });

    expect(mocks.sendMedia).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: "-100987654321", kind: "document" }),
    );
  });

  it("namespaces outbound message IDs by bot when Telegram returns the same chat/message pair", async () => {
    const connection = query({
      data: {
        id: "session-1",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "connection-1",
        status: "WORKING",
      },
      error: null,
    });
    const capability = query({ data: { id: "capability-1" }, error: null });
    mocks.admin.mockReturnValue({
      from: vi.fn((table: string) => (table === "channel_sessions" ? connection : capability)),
    });

    const first = await telegramAdapter.send({
      organizationId: "org-1",
      actorType: "user",
      sessionRef: "777",
      to: "987654321",
      providerConversationId: "987654321",
      kind: "text",
      body: "Olá",
    });
    const second = await telegramAdapter.send({
      organizationId: "org-1",
      actorType: "user",
      sessionRef: "888",
      to: "987654321",
      providerConversationId: "987654321",
      kind: "text",
      body: "Olá",
    });

    expect(first.externalId).toBe("tg:777:987654321:88");
    expect(second.externalId).toBe("tg:888:987654321:88");
    expect(first.externalId).not.toBe(second.externalId);
  });
});
