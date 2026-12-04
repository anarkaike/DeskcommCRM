import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const mocks = vi.hoisted(() => ({
  persistir: vi.fn(),
  membership: vi.fn(async () => false),
  groupCase: vi.fn(async () => false),
  humanCase: vi.fn(async () => false),
}));
vi.mock("@/lib/channels/inbound/persistir-mensagem", () => ({
  persistirMensagemEntranteNaInbox: mocks.persistir,
}));
vi.mock("./human-cases", () => ({ handleTelegramHumanCaseUpdate: mocks.humanCase }));
vi.mock("./group-membership", () => ({
  handleTelegramGroupMembershipUpdate: mocks.membership,
}));
vi.mock("./group-cases", () => ({ handleTelegramGroupCaseUpdate: mocks.groupCase }));

import { ingestTelegramUpdate } from "./ingest";

function builder(result: unknown) {
  const self = {
    select: vi.fn(() => self),
    eq: vi.fn(() => self),
    in: vi.fn(() => self),
    is: vi.fn(() => self),
    maybeSingle: vi.fn(async () => result),
    then: (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve),
  };
  return self;
}

describe("Telegram inbound Inbox adapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.persistir.mockResolvedValue("ingested");
    mocks.membership.mockResolvedValue(false);
    mocks.groupCase.mockResolvedValue(false);
    mocks.humanCase.mockResolvedValue(false);
  });

  it("dispatches membership before group cases and private human-case commands", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const admin = { from: vi.fn(() => session), rpc: vi.fn() } as unknown as SupabaseClient;
    const update = { update_id: 22, callback_query: { id: "member-action" } };
    mocks.membership.mockResolvedValue(true);

    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update,
    });

    expect(result).toBe("ingested");
    expect(mocks.membership).toHaveBeenCalledWith(admin, {
      organizationId: "org-1",
      connectionId: "session-1",
      update,
    });
    expect(mocks.groupCase).not.toHaveBeenCalled();
    expect(mocks.humanCase).not.toHaveBeenCalled();
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it("dispatches a group case before the private command handler", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const admin = { from: vi.fn(() => session), rpc: vi.fn() } as unknown as SupabaseClient;
    const update = { update_id: 23, callback_query: { id: "case-action" } };
    mocks.groupCase.mockResolvedValue(true);

    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update,
    });

    expect(result).toBe("ingested");
    expect(mocks.membership).toHaveBeenCalledOnce();
    expect(mocks.groupCase).toHaveBeenCalledOnce();
    expect(mocks.humanCase).not.toHaveBeenCalled();
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it("dispatches the private human-case command only after membership and group-case checks", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const admin = { from: vi.fn(() => session), rpc: vi.fn() } as unknown as SupabaseClient;
    const update = {
      update_id: 24,
      message: {
        message_id: 61,
        chat: { id: 123, type: "private" },
        from: { id: 123 },
        text: "/casos",
      },
    };
    mocks.humanCase.mockResolvedValue(true);

    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update,
    });

    expect(result).toBe("ingested");
    expect(mocks.membership).toHaveBeenCalledOnce();
    expect(mocks.groupCase).toHaveBeenCalledOnce();
    expect(mocks.humanCase).toHaveBeenCalledWith(admin, {
      organizationId: "org-1",
      connectionId: "session-1",
      update,
    });
    expect(admin.rpc).not.toHaveBeenCalled();
  });

  it("normalizes a private text update into shared contact, conversation and message records", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const capabilities = builder({ data: [{ capability: "receive_messages" }], error: null });
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_connections"
            ? builder({ data: { status: "active" }, error: null })
            : table === "telegram_bot_surface_capabilities"
              ? capabilities
              : {},
      ),
      rpc: vi.fn(async (name: string) =>
        name === "fn_upsert_telegram_contact"
          ? { data: "contact-1", error: null }
          : { data: "conversation-1", error: null },
      ),
    } as unknown as SupabaseClient;
    const update = {
      update_id: 12,
      message: {
        message_id: 51,
        date: 1_800_000_000,
        text: "Olá, preciso de ajuda",
        chat: { id: 987654321, type: "private" },
        from: { id: 987654321, first_name: "Ana", last_name: "Silva" },
      },
    };

    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update,
    });

    expect(result).toBe("ingested");
    expect(capabilities.in).toHaveBeenCalledWith("connection_id", ["session-1", "bot-1"]);
    expect(admin.rpc).toHaveBeenNthCalledWith(
      1,
      "fn_upsert_telegram_contact",
      expect.objectContaining({
        p_org: "org-1",
        p_identity: "telegram:777:987654321",
        p_display_name: "Ana Silva",
      }),
    );
    expect(admin.rpc).toHaveBeenNthCalledWith(
      2,
      "fn_upsert_telegram_conversation",
      expect.objectContaining({
        p_org: "org-1",
        p_contact: "contact-1",
        p_session: "session-1",
        p_provider_conversation_id: "987654321",
      }),
    );
    expect(mocks.persistir).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({
        organizationId: "org-1",
        conversationId: "conversation-1",
        channel: "telegram",
        inboxOnly: true,
        externalId: "tg:777:987654321:51",
        text: "Olá, preciso de ajuda",
      }),
    );
    expect(admin.from).not.toHaveBeenCalledWith("telegram_bot_connections");
  });

  it("ignores a private message authored by another bot", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : builder({ data: [{ capability: "receive_messages" }], error: null }),
      ),
      rpc: vi.fn(),
    } as unknown as SupabaseClient;

    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update: {
        update_id: 21,
        message: {
          message_id: 63,
          text: "Mensagem enviada por outro bot",
          chat: { id: 123, type: "private" },
          from: { id: 456, is_bot: true, first_name: "Other bot" },
        },
      },
    });

    expect(result).toBe("ignored");
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(mocks.persistir).not.toHaveBeenCalled();
  });

  it("maps a Telegram reply to the stable external identity of the quoted message", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_surface_capabilities"
            ? builder({ data: [{ capability: "receive_messages" }], error: null })
            : {},
      ),
      rpc: vi.fn(async (name: string) =>
        name === "fn_upsert_telegram_contact"
          ? { data: "contact-1", error: null }
          : { data: "conversation-1", error: null },
      ),
    } as unknown as SupabaseClient;

    await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update: {
        update_id: 91,
        message: {
          message_id: 52,
          reply_to_message: { message_id: 51, text: "Hoje, 15:30" },
          text: "sim, esse",
          chat: { id: 123, type: "private" },
          from: { id: 123, is_bot: false, first_name: "Ana" },
        },
      },
    });

    expect(mocks.persistir).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({
        externalId: "tg:777:123:52",
        replyToExternalId: "tg:777:123:51",
        replyToPreview: "Hoje, 15:30",
      }),
    );
  });

  it("keeps quoted Telegram group messages scoped to that group's conversation", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const allowlistedGroup = {
      upsert: vi.fn(async () => ({ error: null })),
      select: vi.fn(() => allowlistedGroup),
      eq: vi.fn(() => allowlistedGroup),
      maybeSingle: vi.fn(async () => ({ data: { id: "group-1" }, error: null })),
    };
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_surface_capabilities"
            ? builder({
                data: [{ capability: "receive_messages" }, { capability: "group_messages" }],
                error: null,
              })
            : table === "channel_session_groups"
              ? allowlistedGroup
              : {},
      ),
      rpc: vi.fn(async (name: string) =>
        name === "fn_upsert_telegram_contact"
          ? { data: "contact-1", error: null }
          : { data: "conversation-1", error: null },
      ),
    } as unknown as SupabaseClient;

    await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update: {
        update_id: 92,
        message: {
          message_id: 53,
          reply_to_message: { message_id: 52, caption: "Aviso do grupo" },
          text: "concordo",
          chat: { id: -100123, type: "supergroup", title: "Suporte" },
          from: { id: 987, is_bot: false, first_name: "Ana" },
        },
      },
    });

    expect(mocks.persistir).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({
        externalId: "tg:777:-100123:53",
        replyToExternalId: "tg:777:-100123:52",
        replyToPreview: "Aviso do grupo",
      }),
    );
    expect(admin.rpc).toHaveBeenNthCalledWith(
      2,
      "fn_upsert_telegram_conversation",
      expect.objectContaining({
        p_provider_conversation_id: "-100123",
        p_group_chat_id: "-100123",
      }),
    );
  });

  it("discovers a group but refuses Inbox ingestion until that exact group is allowlisted", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const capabilities = builder({
      data: [{ capability: "receive_messages" }, { capability: "group_messages" }],
      error: null,
    });
    const group = {
      upsert: vi.fn(async () => ({ error: null })),
      select: vi.fn(() => group),
      eq: vi.fn(() => group),
      maybeSingle: vi.fn(async () => ({ data: null, error: null })),
    };
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_surface_capabilities"
            ? capabilities
            : table === "channel_session_groups"
              ? group
              : {},
      ),
      rpc: vi.fn(),
    } as unknown as SupabaseClient;

    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update: {
        update_id: 93,
        message: {
          message_id: 54,
          text: "mensagem de grupo não autorizado",
          chat: { id: -100123, type: "supergroup", title: "Grupo ainda não revisado" },
          from: { id: 987, is_bot: false, first_name: "Ana" },
        },
      },
    });

    expect(group.upsert).toHaveBeenCalledWith(
      {
        organization_id: "org-1",
        channel_session_id: "session-1",
        group_chat_id: "-100123",
        subject: "Grupo ainda não revisado",
        enabled: false,
      },
      { onConflict: "organization_id,channel_session_id,group_chat_id", ignoreDuplicates: true },
    );
    expect(group.eq).toHaveBeenCalledWith("enabled", true);
    expect(result).toBe("ignored");
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(mocks.persistir).not.toHaveBeenCalled();
  });

  it("continua exigindo grants de Inbox por ID canônico após remover o alias gerenciado", async () => {
    const session = builder({
      data: {
        id: "canonical-session",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: null,
        metadata: { telegram: { integration_mode: "managed" } },
      },
      error: null,
    });
    const capabilities = builder({ data: [{ capability: "receive_messages" }], error: null });
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_surface_capabilities"
            ? capabilities
            : {},
      ),
      rpc: vi.fn(async (name: string) =>
        name === "fn_upsert_telegram_contact"
          ? { data: "contact-1", error: null }
          : { data: "conversation-1", error: null },
      ),
    } as unknown as SupabaseClient;

    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "canonical-session",
      update: {
        update_id: 13,
        message: {
          message_id: 52,
          date: 1_800_000_000,
          text: "Oi",
          chat: { id: 987654321, type: "private" },
          from: { id: 987654321, first_name: "Ana" },
        },
      },
    });

    expect(result).toBe("ingested");
    expect(capabilities.in).toHaveBeenCalledWith("connection_id", ["canonical-session"]);
    expect(mocks.persistir).toHaveBeenCalled();
  });

  it("usa o status da sessão como única autoridade de ativação", async () => {
    const admin = {
      from: vi.fn(() =>
        builder({
          data: {
            id: "session-1",
            status: "PAUSED",
            telegram_bot_id: "777",
            telegram_bot_connection_id: "bot-1",
          },
          error: null,
        }),
      ),
      rpc: vi.fn(),
    } as unknown as SupabaseClient;
    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update: {
        update_id: 20,
        message: {
          message_id: 62,
          text: "Oi",
          chat: { id: 123, type: "private" },
          from: { id: 123 },
        },
      },
    });
    expect(result).toBe("ignored");
    expect(admin.from).toHaveBeenCalledTimes(1);
    expect(admin.from).not.toHaveBeenCalledWith("telegram_bot_connections");
  });

  it("ignora mensagens privadas quando receive_messages foi revogado", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_connections"
            ? builder({ data: { status: "active" }, error: null })
            : builder({ data: [], error: null }),
      ),
      rpc: vi.fn(),
    } as unknown as SupabaseClient;
    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update: {
        update_id: 19,
        message: {
          message_id: 61,
          text: "Oi",
          chat: { id: 123, type: "private" },
          from: { id: 123 },
        },
      },
    });
    expect(result).toBe("ignored");
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(mocks.persistir).not.toHaveBeenCalled();
  });

  it("retém mensagem na Inbox quando a capacidade de IA não está concedida", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_connections"
            ? builder({ data: { status: "active" }, error: null })
            : builder({ data: [{ capability: "receive_messages" }], error: null }),
      ),
      rpc: vi.fn(async (name: string) =>
        name === "fn_upsert_telegram_contact"
          ? { data: "contact-1", error: null }
          : { data: "conversation-1", error: null },
      ),
    } as unknown as SupabaseClient;
    const update = {
      update_id: 12,
      message: {
        message_id: 51,
        text: "Oi",
        chat: { id: 123, type: "private" },
        from: { id: 123 },
      },
    };
    await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update,
    });
    expect(mocks.persistir).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({ inboxOnly: true }),
    );
  });

  it("despacha para o pipeline comum de IA só com capability concedida", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_connections"
            ? builder({ data: { status: "active" }, error: null })
            : builder({
                data: [{ capability: "receive_messages" }, { capability: "ai_replies" }],
                error: null,
              }),
      ),
      rpc: vi.fn(async (name: string) =>
        name === "fn_upsert_telegram_contact"
          ? { data: "contact-1", error: null }
          : { data: "conversation-1", error: null },
      ),
    } as unknown as SupabaseClient;
    const update = {
      update_id: 12,
      message: {
        message_id: 51,
        text: "Oi",
        chat: { id: 123, type: "private" },
        from: { id: 123 },
      },
    };
    await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update,
    });
    expect(mocks.persistir).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({ inboxOnly: false }),
    );
  });

  it("ignores groups until receive and group-message capabilities are both granted", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_connections"
            ? builder({ data: { status: "active" }, error: null })
            : table === "telegram_bot_surface_capabilities"
              ? builder({ data: null, error: null })
              : {},
      ),
      rpc: vi.fn(),
    } as unknown as SupabaseClient;
    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update: {
        update_id: 1,
        message: { message_id: 2, chat: { id: 123, type: "group" }, from: { id: 123 }, text: "Oi" },
      },
    });
    expect(result).toBe("ignored");
    expect(admin.rpc).not.toHaveBeenCalled();
    expect(mocks.persistir).not.toHaveBeenCalled();
  });

  it("ignores non-message Telegram updates after resolving the session driver", async () => {
    const admin = {
      from: vi.fn(() =>
        builder({
          data: { id: "session-1", status: "WORKING", telegram_bot_id: "777" },
          error: null,
        }),
      ),
      rpc: vi.fn(),
    } as unknown as SupabaseClient;
    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update: { update_id: 1, callback_query: { id: "callback-1" } },
    });
    expect(result).toBe("ignored");
    expect(admin.from).toHaveBeenCalledWith("channel_sessions");
  });

  it("processes official native sessions through the same persistence pipeline", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: null,
      },
      error: null,
    });
    const admin = {
      from: vi.fn((table: string) => (table === "channel_sessions" ? session : {})),
      rpc: vi.fn(async (name: string) =>
        name === "fn_upsert_telegram_contact"
          ? { data: "contact-1", error: null }
          : { data: "conversation-1", error: null },
      ),
    } as unknown as SupabaseClient;
    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update: {
        update_id: 30,
        message: {
          message_id: 70,
          text: "Olá",
          chat: { id: 123, type: "private" },
          from: { id: 123, is_bot: false, first_name: "Bia" },
        },
      },
    });
    expect(result).toBe("ingested");
    expect(admin.from).toHaveBeenCalledTimes(1);
    expect(mocks.persistir).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({
        channelSessionId: "session-1",
        externalId: "tg:777:123:70",
        inboxOnly: false,
      }),
    );
  });

  it("normaliza foto sem legenda para o evento comum com referência Telegram", async () => {
    const session = builder({
      data: {
        id: "session-1",
        status: "WORKING",
        telegram_bot_id: "777",
        telegram_bot_connection_id: "bot-1",
      },
      error: null,
    });
    const admin = {
      from: vi.fn((table: string) =>
        table === "channel_sessions"
          ? session
          : table === "telegram_bot_connections"
            ? builder({ data: { status: "active" }, error: null })
            : builder({ data: [{ capability: "receive_messages" }], error: null }),
      ),
      rpc: vi.fn(async (name: string) =>
        name === "fn_upsert_telegram_contact"
          ? { data: "contact-1", error: null }
          : { data: "conversation-1", error: null },
      ),
    } as unknown as SupabaseClient;
    const result = await ingestTelegramUpdate(admin, {
      organizationId: "org-1",
      channelSessionId: "session-1",
      update: {
        update_id: 13,
        message: {
          message_id: 52,
          date: 1_800_000_000,
          chat: { id: 987654321, type: "private" },
          from: { id: 987654321, first_name: "Ana" },
          photo: [{ file_id: "small" }, { file_id: "largest_file", file_size: 1234 }],
        },
      },
    });
    expect(result).toBe("ingested");
    expect(mocks.persistir).toHaveBeenCalledWith(
      admin,
      expect.objectContaining({
        text: null,
        media: { kind: "image", reference: "telegram-media:largest_file", mime: "image/jpeg" },
      }),
    );
  });
});
