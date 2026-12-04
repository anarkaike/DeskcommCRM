import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  rpc: vi.fn(),
  send: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("./session", () => ({
  resolverSessaoTelegram: (...args: unknown[]) => h.resolveSession(...args),
  telegramSessionReferenceKeys: (session: {
    id: string;
    telegram_bot_connection_id?: string | null;
  }) => [session.id, session.telegram_bot_connection_id].filter(Boolean),
}));
vi.mock("./bot-api", () => ({ sendTelegramText: (...args: unknown[]) => h.send(...args) }));
vi.mock("@/lib/webhooks/secrets", () => ({
  decryptWebhookSecret: vi.fn(async () => "synthetic-bot-token"),
}));
vi.mock("@/lib/audit", () => ({ audit: (...args: unknown[]) => h.audit(...args) }));

import { handleTelegramHumanCaseUpdate } from "./human-cases";

const organizationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const connectionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const userId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function query(result: unknown) {
  const builder: Record<string, unknown> = {};
  for (const method of ["select", "eq", "is", "or", "limit", "in"]) {
    builder[method] = vi.fn(() => builder);
  }
  builder.maybeSingle = vi.fn(async () => result);
  builder.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return builder;
}

function admin() {
  return {
    from: vi.fn((tableName: string) => {
      if (tableName === "telegram_bot_surface_capabilities")
        return query({ data: [{ capability: "read_cases" }], error: null });
      if (tableName === "channel_sessions")
        return query({ data: { telegram_token_encrypted: "synthetic-ciphertext" }, error: null });
      throw new Error(`Unexpected table: ${tableName}`);
    }),
    rpc: h.rpc,
  } as never;
}

describe("Telegram private operator pairing command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.resolveSession.mockResolvedValue({
      session: { id: connectionId, telegram_bot_connection_id: null },
      error: null,
      schemaOutdated: false,
    });
    h.rpc.mockResolvedValue({ data: userId, error: null });
    h.send.mockResolvedValue(undefined);
    h.audit.mockResolvedValue(undefined);
  });

  it("pairs only in a private conversation and passes the code hash to the core RPC", async () => {
    const code = "AbCdEf0123456789_-AbCdEf";
    const handled = await handleTelegramHumanCaseUpdate(admin(), {
      organizationId,
      connectionId,
      update: {
        message: {
          text: `/parear ${code}`,
          chat: { id: "90071992547409931234", type: "private" },
          from: {
            id: "90071992547409939876",
            is_bot: false,
            first_name: "Synthetic Operator",
          },
        },
      },
    });

    expect(handled).toBe(true);
    expect(h.rpc).toHaveBeenCalledWith("fn_telegram_case_operator_pair", {
      p_organization_id: organizationId,
      p_connection_id: connectionId,
      p_code_hash: createHash("sha256").update(code).digest("hex"),
      p_telegram_user_id: "90071992547409939876",
    });
    expect(JSON.stringify(h.rpc.mock.calls)).not.toContain(code);
    expect(h.send).toHaveBeenCalledWith({
      token: "synthetic-bot-token",
      chatId: "90071992547409931234",
      text: "Conta pareada. Use /casos para listar os casos humanos abertos.",
    });
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "telegram.case_operator_paired",
        organizationId,
        actorUserId: userId,
        metadata: expect.objectContaining({ telegram_user_id: "90071992547409939876" }),
      }),
    );
  });

  it("does not accept the pairing command from a group chat", async () => {
    const handled = await handleTelegramHumanCaseUpdate(admin(), {
      organizationId,
      connectionId,
      update: {
        message: {
          text: "/parear AbCdEf0123456789_-AbCdEf",
          chat: { id: "-100123456789", type: "supergroup" },
          from: { id: "90071992547409939876", is_bot: false },
        },
      },
    });

    expect(handled).toBe(false);
    expect(h.resolveSession).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });
});
