import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ decrypt: vi.fn() }));
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: mocks.decrypt }));

import {
  fetchTelegramRead,
  telegramCredsForBotId,
  telegramFileUrl,
  telegramMultipartRequest,
  telegramRequest,
} from "./credentials";

function adminReturning(result: { data: unknown; error: unknown }) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    is: vi.fn(() => query),
    maybeSingle: vi.fn(async () => result),
  };
  const admin = { from: vi.fn(() => query) };
  return { admin, query };
}

describe("telegramCredsForBotId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.decrypt.mockResolvedValue("synthetic-bot-token");
  });

  it("resolves the live bot token within its tenant and excludes archived sessions", async () => {
    const { admin, query } = adminReturning({
      data: { telegram_bot_id: "777", telegram_token_encrypted: "synthetic-ciphertext" },
      error: null,
    });

    await expect(
      telegramCredsForBotId(admin as never, { organizationId: "org-a", botId: "777" }),
    ).resolves.toEqual({ botId: "777", token: "synthetic-bot-token" });

    expect(admin.from).toHaveBeenCalledWith("channel_sessions");
    expect(query.select).toHaveBeenCalledWith("telegram_bot_id, telegram_token_encrypted");
    expect(query.eq.mock.calls).toEqual([
      ["organization_id", "org-a"],
      ["telegram_bot_id", "777"],
    ]);
    expect(query.is).toHaveBeenCalledWith("archived_at", null);
    expect(mocks.decrypt).toHaveBeenCalledWith(admin, "synthetic-ciphertext");
  });

  it("returns null for absent bot/session and never tries to decrypt", async () => {
    const { admin } = adminReturning({ data: null, error: null });
    await expect(
      telegramCredsForBotId(admin as never, { organizationId: "org-a", botId: "777" }),
    ).resolves.toBeNull();
    expect(mocks.decrypt).not.toHaveBeenCalled();
  });

  it("reports lookup failures instead of disguising them as missing credentials", async () => {
    const { admin } = adminReturning({
      data: null,
      error: { code: "08006", message: "synthetic database outage" },
    });
    await expect(
      telegramCredsForBotId(admin as never, { organizationId: "org-a", botId: "777" }),
    ).rejects.toThrow("telegram_creds_lookup_failed: 08006 synthetic database outage");
    expect(mocks.decrypt).not.toHaveBeenCalled();
  });
});

describe("telegramRequest", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("usa timeout de 20s e preserva retry_after sem vazar token", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: "Too Many Requests: token synthetic-token",
          parameters: { retry_after: 17 },
        }),
        { status: 429, statusText: "Too Many Requests" },
      ),
    );
    vi.stubGlobal("fetch", fetch);

    await expect(
      telegramRequest("synthetic-token", "sendMessage", { chat_id: "42" }),
    ).rejects.toThrow(
      "telegram_send_message_failed: 429 Too Many Requests: token [redacted] (retry_after=17s)",
    );

    expect(timeout).toHaveBeenCalledWith(20_000);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("classifica timeout sem expor token, descrição de transporte ou URL", async () => {
    const fetch = vi.fn().mockRejectedValue(new DOMException("request timed out", "TimeoutError"));
    vi.stubGlobal("fetch", fetch);

    const error = await telegramRequest("synthetic-token", "sendMessage").catch(
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("telegram_network_error_TIMEOUT");
    expect((error as Error).message).not.toContain("synthetic-token");
    expect((error as Error).message).not.toContain("https://");
    expect(error).toMatchObject({ resultadoExterno: "ambiguo" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("separa recusa Bot API confirmada de resposta 5xx ambígua", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests" }), {
          status: 429,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error_code: 500, description: "Internal Server Error" }), {
          status: 500,
        }),
      );
    vi.stubGlobal("fetch", fetch);

    const recusada = await telegramRequest("synthetic-token", "sendMessage").catch((cause) => cause);
    const incerta = await telegramRequest("synthetic-token", "sendMessage").catch((cause) => cause);

    expect(recusada).toMatchObject({ natureza: "transitoria", resultadoExterno: "rejeitado" });
    expect(incerta).toMatchObject({ natureza: "transitoria", resultadoExterno: "ambiguo" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("aplica o mesmo timeout de 20s ao upload multipart da Bot API", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { message_id: 8 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetch);

    await expect(
      telegramMultipartRequest("synthetic-token", "sendPhoto", new FormData()),
    ).resolves.toEqual({ message_id: 8 });

    expect(timeout).toHaveBeenCalledWith(20_000);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ body: expect.any(FormData), signal: expect.any(AbortSignal) }),
    );
  });
});


describe("telegramFileUrl / fetchTelegramRead", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("constrói URL de arquivo e rejeita caminhos que escapam do diretório Telegram", () => {
    expect(telegramFileUrl("synthetic-token", "photos/file_1.jpg")).toBe(
      "https://api.telegram.org/file/botsynthetic-token/photos/file_1.jpg",
    );
    expect(() => telegramFileUrl("synthetic-token", "../secret")).toThrow(
      "telegram_media_invalid_path",
    );
    expect(() => telegramFileUrl("synthetic-token", "/absolute/file.jpg")).toThrow(
      "telegram_media_invalid_path",
    );
  });

  it("não acessa host ou rota fora da API Telegram configurada", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    await expect(fetchTelegramRead("https://attacker.example/file/botsecret/file.jpg")).rejects.toThrow(
      "telegram_media_url_invalid",
    );
    await expect(fetchTelegramRead("https://api.telegram.org/botsecret/getMe")).rejects.toThrow(
      "telegram_media_url_invalid",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("recusa redirects e sanitiza falha de rede que contém token na URL", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValue(new TypeError("request failed: https://api.telegram.org/file/botsynthetic-token/file.jpg"));
    vi.stubGlobal("fetch", fetch);

    await expect(
      fetchTelegramRead("https://api.telegram.org/file/botsynthetic-token/file.jpg"),
    ).rejects.toThrow("telegram_media_download_failed");
    expect(fetch.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }),
    );
  });
});
