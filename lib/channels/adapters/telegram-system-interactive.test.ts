import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  admin: vi.fn(),
  credentials: vi.fn(),
  request: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mocks.admin }));
vi.mock("../bot/credentials", () => ({
  telegramCredsForBotId: mocks.credentials,
  telegramRequest: mocks.request,
}));
vi.mock("../bot/webhook", () => ({ telegramExternalId: vi.fn() }));

import type { FalhaDeEnvioDoCanal } from "../falha-de-envio";
import { telegramAdapter } from "./telegram";

function sessionQuery(result: unknown) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    is: vi.fn(() => query),
    maybeSingle: vi.fn(async () => result),
  };
  return query;
}

const input = {
  organizationId: "org-1",
  sessionRef: "777",
  chatId: "-100987654321",
  text: "Caso aguardando equipe",
  inlineKeyboard: [[{ text: "Ver caso", callbackData: "opaque-token" }]],
  beforeSend: vi.fn(async () => undefined),
};

describe("Telegram system interactive transport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.admin.mockReturnValue({
      from: vi.fn(() => sessionQuery({ data: { status: "WORKING" }, error: null })),
    });
    mocks.credentials.mockResolvedValue({ botId: "777", token: "server-only-token" });
    mocks.request.mockResolvedValue({
      message_id: 88,
      chat: { id: -100987654321 },
      date: 1_800_000_000,
    });
  });

  it("validates the tenant bot, runs the final eligibility guard, and maps inline buttons", async () => {
    const beforeSend = vi.fn(async () => undefined);

    await expect(
      telegramAdapter.sendSystemInteractiveMessage({ ...input, beforeSend }),
    ).resolves.toEqual({ messageId: "88", chatId: "-100987654321", date: 1_800_000_000 });

    expect(mocks.credentials).toHaveBeenCalledWith(expect.anything(), {
      organizationId: "org-1",
      botId: "777",
    });
    expect(mocks.request).toHaveBeenCalledWith("server-only-token", "sendMessage", {
      chat_id: "-100987654321",
      text: "Caso aguardando equipe",
      reply_markup: {
        inline_keyboard: [[{ text: "Ver caso", callback_data: "opaque-token" }]],
      },
    });
    expect(beforeSend.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.request.mock.invocationCallOrder[0]!,
    );
  });

  it("does not call Telegram when the last-moment eligibility check rejects", async () => {
    const beforeSend = vi.fn(async () => {
      throw new Error("telegram_case_alert_pre_send_denied");
    });

    await expect(
      telegramAdapter.sendSystemInteractiveMessage({ ...input, beforeSend }),
    ).rejects.toThrow("telegram_case_alert_pre_send_denied");
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("does not send when the bot session is inactive", async () => {
    mocks.admin.mockReturnValue({
      from: vi.fn(() => sessionQuery({ data: { status: "STOPPED" }, error: null })),
    });

    await expect(telegramAdapter.sendSystemInteractiveMessage(input)).rejects.toThrow(
      "telegram_not_configured",
    );
    expect(mocks.credentials).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("classifies a successful response without a usable message id as ambiguous", async () => {
    mocks.request.mockResolvedValue({ chat: { id: -100987654321 }, date: 1_800_000_000 });

    await expect(telegramAdapter.sendSystemInteractiveMessage(input)).rejects.toMatchObject({
      name: "FalhaDeEnvioDoCanal",
      resultadoExterno: "ambiguo",
    } satisfies Partial<FalhaDeEnvioDoCanal>);
  });
});
