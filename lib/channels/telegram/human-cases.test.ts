import { beforeEach, describe, expect, it, vi } from "vitest";

const sendTelegramText = vi.fn();
const decryptWebhookSecret = vi.fn();

vi.mock("./bot-api", () => ({
  sendTelegramText: (...args: unknown[]) => sendTelegramText(...args),
}));
vi.mock("@/lib/webhooks/secrets", () => ({
  decryptWebhookSecret: (...args: unknown[]) => decryptWebhookSecret(...args),
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn() }));
vi.mock("@/lib/agent-engine/agent/human-cases", () => ({
  resolveCaseFromHuman: vi.fn(),
  markAwaitingLead: vi.fn(),
}));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: vi.fn() }));
vi.mock("@/lib/agent-engine/queue/queue", () => ({ enqueueJob: vi.fn() }));

import { handleTelegramHumanCaseUpdate } from "./human-cases";

function query(result: unknown) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "is", "or", "limit", "in"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.maybeSingle = vi.fn(async () => result);
  builder.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return builder;
}

describe("handleTelegramHumanCaseUpdate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    decryptWebhookSecret.mockResolvedValue("bot-token");
    sendTelegramText.mockResolvedValue(undefined);
  });

  it("consome comandos de casos após revogação da permissão para não encaminhá-los à Inbox", async () => {
    let sessionReads = 0;
    const from = vi.fn((table: string) => {
      if (table === "telegram_bot_surface_capabilities") return query({ data: [], error: null });
      sessionReads += 1;
      return sessionReads === 1
        ? query({
            data: [
              {
                id: "11111111-1111-4111-8111-111111111111",
                telegram_bot_connection_id: null,
                metadata: {},
              },
            ],
            error: null,
          })
        : query({ data: { telegram_token_encrypted: "encrypted" }, error: null });
    });
    const admin = { from } as never;

    const consumed = await handleTelegramHumanCaseUpdate(admin, {
      organizationId: "org-1",
      connectionId: "11111111-1111-4111-8111-111111111111",
      update: {
        message: {
          text: "/casos",
          chat: { id: 123, type: "private" },
          from: { id: 456, is_bot: false },
        },
      },
    });

    expect(consumed).toBe(true);
    expect(from).toHaveBeenCalledTimes(3);
    expect(from.mock.calls[1]?.[0]).toBe("telegram_bot_surface_capabilities");
    expect(sendTelegramText).toHaveBeenCalledWith({
      token: "bot-token",
      chatId: "123",
      text: "Os comandos de casos estão desativados para este bot.",
    });
  });

  it("resolves grants by canonical session ID after the legacy alias is removed", async () => {
    let sessionReads = 0;
    let grantBuilder: ReturnType<typeof query> | null = null;
    const from = vi.fn((table: string) => {
      if (table === "telegram_bot_surface_capabilities") {
        grantBuilder = query({ data: [], error: null });
        return grantBuilder;
      }
      if (table === "channel_sessions") {
        sessionReads += 1;
        return sessionReads === 1
          ? query({
              data: [
                {
                  id: "22222222-2222-4222-8222-222222222222",
                  telegram_bot_connection_id: null,
                },
              ],
              error: null,
            })
          : query({ data: { telegram_token_encrypted: "encrypted" }, error: null });
      }
      return query({ data: [], error: null });
    });
    const admin = { from } as never;

    await handleTelegramHumanCaseUpdate(admin, {
      organizationId: "org-1",
      connectionId: "22222222-2222-4222-8222-222222222222",
      update: {
        message: {
          text: "/casos",
          chat: { id: 123, type: "private" },
          from: { id: 456, is_bot: false },
        },
      },
    });

    expect(grantBuilder?.in).toHaveBeenCalledWith("connection_id", [
      "22222222-2222-4222-8222-222222222222",
    ]);
    expect(from).toHaveBeenCalledWith("channel_sessions");
  });

  it("não consome comandos que não pertencem à superfície de casos", async () => {
    const from = vi.fn();
    const admin = { from } as never;
    const consumed = await handleTelegramHumanCaseUpdate(admin, {
      organizationId: "org-1",
      connectionId: "33333333-3333-4333-8333-333333333333",
      update: {
        message: {
          text: "/start",
          chat: { id: 123, type: "private" },
          from: { id: 456, is_bot: false },
        },
      },
    });
    expect(consumed).toBe(false);
    expect(from).not.toHaveBeenCalled();
  });
});
