import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { MediaTooLargeError } from "@/lib/messaging/media/types";
import {
  answerTelegramCallbackQuery,
  deleteTelegramWebhook,
  fetchTelegramMedia,
  getTelegramBotIdentity,
  sendTelegramMedia,
  sendTelegramText,
  setTelegramWebhook,
  validateTelegramBotToken,
} from "./bot-api";

vi.mock("@/lib/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:54321",
    SUPABASE_SERVER_URL: "http://storage-internal:8000",
  },
}));
vi.mock("@/lib/automation/outbound-ip", () => ({ assertDestinoResolvidoSeguro: vi.fn() }));

describe("Telegram Bot API media adapter", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("aceita texto no limite de 4096 caracteres e envia o conteúdo completo", async () => {
    const text = "a".repeat(4096);
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 11, date: 1_800_000_000, chat: { id: 42 } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetch);

    await expect(
      sendTelegramText({ token: "secret-token", chatId: "42", text }),
    ).resolves.toMatchObject({
      messageId: "11",
      chatId: "42",
    });

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      chat_id: "42",
      text,
      link_preview_options: { is_disabled: true },
    });
  });

  it("recusa texto acima de 4096 caracteres antes de chamar o Telegram", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    await expect(
      sendTelegramText({ token: "secret-token", chatId: "42", text: "a".repeat(4097) }),
    ).rejects.toThrow("telegram_message_invalid");

    expect(fetch).not.toHaveBeenCalled();
  });

  it("recusa resposta de sucesso sem message_id válido", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ ok: true, result: { date: 1_800_000_000, chat: { id: 42 } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetch);

    await expect(
      sendTelegramText({ token: "secret-token", chatId: "42", text: "Olá" }),
    ).rejects.toThrow("telegram_invalid_response");
  });

  it("recusa resposta de mídia sem message_id válido", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: { date: 1_800_000_000, chat: { id: 42 } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetch);

    await expect(
      sendTelegramMedia({
        token: "secret-token",
        chatId: "42",
        kind: "image",
        media: { url: "https://storage.example/signed", mime: "image/jpeg" },
      }),
    ).rejects.toThrow("telegram_invalid_response");
  });

  it("sends shared media and reply references through the provider method", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: 9, date: 1_800_000_000, chat: { id: 42 } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(
      sendTelegramMedia({
        token: "secret-token",
        chatId: "42",
        kind: "image",
        media: { url: "https://storage.example/signed", mime: "image/jpeg", caption: "Foto" },
        replyToMessageId: "7",
      }),
    ).resolves.toEqual({ messageId: "9", chatId: "42", date: 1_800_000_000 });
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://storage.example/signed");
    expect(fetch.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ redirect: "error" }));
    expect(fetch.mock.calls[1]?.[0]).toBe("https://api.telegram.org/botsecret-token/sendPhoto");
    const form = fetch.mock.calls[1]?.[1]?.body as FormData;
    expect(form.get("chat_id")).toBe("42");
    expect(form.get("caption")).toBe("Foto");
    expect(form.get("reply_parameters")).toBe(JSON.stringify({ message_id: 7 }));
    expect(form.get("photo")).toBeInstanceOf(Blob);
  });

  it("sends OGG/Opus with codec parameters as a Telegram voice note, not a document", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { "content-type": "audio/ogg" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: 10, date: 1_800_000_000, chat: { id: 42 } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetch);

    await expect(
      sendTelegramMedia({
        token: "secret-token",
        chatId: "42",
        kind: "audio",
        media: { url: "https://storage.example/voice.ogg", mime: "audio/ogg;codecs=opus" },
      }),
    ).resolves.toMatchObject({ messageId: "10", chatId: "42" });

    expect(fetch.mock.calls[1]?.[0]).toBe("https://api.telegram.org/botsecret-token/sendVoice");
    const form = fetch.mock.calls[1]?.[1]?.body as FormData;
    expect(form.get("voice")).toBeInstanceOf(Blob);
    expect(form.get("document")).toBeNull();
  });

  it.each([
    ["video", "video/mp4", "sendVideo", "video"],
    ["audio", "audio/mpeg", "sendAudio", "audio"],
    ["document", "application/pdf", "sendDocument", "document"],
  ] as const)(
    "routes %s through its matching Bot API method and multipart field",
    async (kind, mime, method, field) => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { status: 200 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              ok: true,
              result: { message_id: 12, date: 1_800_000_000, chat: { id: 42 } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      vi.stubGlobal("fetch", fetch);

      await expect(
        sendTelegramMedia({
          token: "secret-token",
          chatId: "42",
          kind,
          media: { url: "https://storage.example/signed", mime },
        }),
      ).resolves.toMatchObject({ messageId: "12", chatId: "42" });

      expect(fetch.mock.calls[1]?.[0]).toBe(`https://api.telegram.org/botsecret-token/${method}`);
      expect((fetch.mock.calls[1]?.[1]?.body as FormData).get(field)).toBeInstanceOf(Blob);
    },
  );

  it("preserves Bot API error_code and safe description for failed media sends", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: token secret-token\nchat not found",
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetch);

    await expect(
      sendTelegramMedia({
        token: "secret-token",
        chatId: "42",
        kind: "image",
        media: { url: "https://storage.example/photo.jpg", mime: "image/jpeg" },
      }),
    ).rejects.toThrow(
      "telegram_send_photo_failed: 400 Bad Request: token [redacted] chat not found",
    );
  });

  it("baixa a URL assinada do Storage local pelo transporte interno", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            result: { message_id: 9, date: 1_800_000_000, chat: { id: 42 } },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal("fetch", fetch);
    await sendTelegramMedia({
      token: "secret-token",
      chatId: "42",
      kind: "document",
      media: {
        url: "http://127.0.0.1:54321/storage/v1/object/sign/whatsapp-media/test.pdf?token=signed",
        mime: "application/pdf",
      },
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "http://storage-internal:8000/storage/v1/object/sign/whatsapp-media/test.pdf?token=signed",
    );
  });

  it.each([
    "http://127.0.0.1:54321/rest/v1/contacts",
    "http://127.0.0.1:9999/storage/v1/object/sign/x",
    "https://169.254.169.254/latest/meta-data",
    "http://user:pass@127.0.0.1:54321/storage/v1/object/sign/x",
  ])("recusa destinos privados fora do contrato do Storage: %s", async (url) => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(
      sendTelegramMedia({
        token: "secret-token",
        chatId: "42",
        kind: "document",
        media: { url, mime: "application/pdf" },
      }),
    ).rejects.toThrow("telegram_media_invalid_url");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("resolve file_id via getFile e baixa apenas pelo host fixo da Bot API", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: { file_path: "photos/file.jpg", file_size: 3 } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "image/jpeg", "content-length": "3" },
        }),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(
      fetchTelegramMedia({ token: "secret-token", fileId: "file-123", hintMime: "image/png" }),
    ).resolves.toEqual({ buffer: Buffer.from([1, 2, 3]), mime: "image/jpeg" });
    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.telegram.org/botsecret-token/getFile");
    expect(String(fetch.mock.calls[1]?.[0])).toBe(
      "https://api.telegram.org/file/botsecret-token/photos/file.jpg",
    );
    expect(fetch.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }),
    );
  });

  it("recusa caminho de arquivo controlado pelo update antes de tentar baixar", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { file_path: "../secrets/token" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    await expect(fetchTelegramMedia({ token: "secret-token", fileId: "file-123" })).rejects.toThrow(
      "telegram_media_invalid_path",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toContain("/botsecret-token/getFile");
  });

  it("aplica o limite de bytes ao corpo baixado mesmo sem file_size confiável", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { file_path: "documents/large.bin" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1]), {
          status: 200,
          headers: { "content-length": "999999999" },
        }),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(
      fetchTelegramMedia({ token: "secret-token", fileId: "file-123" }),
    ).rejects.toBeInstanceOf(MediaTooLargeError);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }),
    );
  });

  it("preserva a causa de timeout no download sem expor token ou URL", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { file_path: "documents/file.pdf" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    vi.stubGlobal("fetch", fetch);
    const error = await fetchTelegramMedia({ token: "secret-token", fileId: "file-123" }).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("telegram_media_download_timeout");
    expect((error as Error).message).not.toContain("secret-token");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("classifica timeout ao ler o corpo da mídia", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { file_path: "documents/file.pdf" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(new DOMException("timed out", "TimeoutError"));
            },
          }),
          { status: 200, headers: { "content-type": "application/pdf" } },
        ),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(fetchTelegramMedia({ token: "secret-token", fileId: "file-123" })).rejects.toThrow(
      "telegram_media_download_timeout",
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("não segue redirect da Bot API nem alcança o destino redirecionado", async () => {
    const previousBase = process.env.TELEGRAM_API_BASE_URL;
    let destinoAtingido = false;
    const destino: Server = createServer((_request, response) => {
      destinoAtingido = true;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, result: true }));
    });
    const origem: Server = createServer((_request, response) => {
      const address = destino.address();
      if (!address || typeof address === "string") {
        response.writeHead(500).end();
        return;
      }
      response.writeHead(302, { location: `http://127.0.0.1:${address.port}/redirect-target` });
      response.end();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        destino.once("error", reject);
        destino.listen(0, "127.0.0.1", resolve);
      });
      await new Promise<void>((resolve, reject) => {
        origem.once("error", reject);
        origem.listen(0, "127.0.0.1", resolve);
      });
      const address = origem.address();
      if (!address || typeof address === "string") throw new Error("loopback_server_not_bound");
      vi.stubEnv("NODE_ENV", "test");
      process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${address.port}`;

      await expect(
        setTelegramWebhook({
          token: "123:local-test-token",
          url: "https://crm.example/api/v1/webhooks/channel/local-path",
          secretToken: "local_webhook_secret",
        }),
      ).rejects.toThrow("telegram_network_error_FETCH_FAILED");
      expect(destinoAtingido).toBe(false);
    } finally {
      await Promise.all(
        [origem, destino].map(
          (server) => new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
      if (previousBase === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = previousBase;
      vi.unstubAllEnvs();
    }
  });

  it("não segue redirect do download de mídia nem alcança o destino redirecionado", async () => {
    const previousBase = process.env.TELEGRAM_API_BASE_URL;
    let destinoAtingido = false;
    const destino: Server = createServer((_request, response) => {
      destinoAtingido = true;
      response.writeHead(200, { "content-type": "image/jpeg" });
      response.end("not-a-real-image");
    });
    const origem: Server = createServer((request, response) => {
      if (request.url === "/bot123:local-test-token/getFile") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, result: { file_path: "photos/file.jpg" } }));
        return;
      }
      const address = destino.address();
      if (!address || typeof address === "string") {
        response.writeHead(500).end();
        return;
      }
      response.writeHead(302, { location: `http://127.0.0.1:${address.port}/redirect-target` });
      response.end();
    });

    try {
      await new Promise<void>((resolve, reject) => {
        destino.once("error", reject);
        destino.listen(0, "127.0.0.1", resolve);
      });
      await new Promise<void>((resolve, reject) => {
        origem.once("error", reject);
        origem.listen(0, "127.0.0.1", resolve);
      });
      const address = origem.address();
      if (!address || typeof address === "string") throw new Error("loopback_server_not_bound");
      vi.stubEnv("NODE_ENV", "test");
      process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${address.port}`;

      await expect(
        fetchTelegramMedia({ token: "123:local-test-token", fileId: "file-123" }),
      ).rejects.toThrow("telegram_media_download_failed");
      expect(destinoAtingido).toBe(false);
    } finally {
      await Promise.all(
        [origem, destino].map(
          (server) => new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
      if (previousBase === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = previousBase;
      vi.unstubAllEnvs();
    }
  });

  it("classifica timeout de envio sem expor token nem URL da requisição", async () => {
    const fetch = vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    vi.stubGlobal("fetch", fetch);
    await expect(
      sendTelegramText({ token: "secret-token", chatId: "42", text: "Olá" }),
    ).rejects.toThrow("telegram_network_error_TIMEOUT");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) }),
    );
    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.telegram.org/botsecret-token/sendMessage");
  });

  it("repete falhas de conexão apenas nas leituras, preservando o prazo total", async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("connection failed"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, result: { file_path: "documents/file.pdf" } }), {
          status: 200,
        }),
      )
      .mockRejectedValueOnce(new TypeError("connection failed"))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    await expect(
      fetchTelegramMedia({
        token: "secret-token",
        fileId: "file-123",
        hintMime: "application/pdf",
      }),
    ).resolves.toMatchObject({ buffer: Buffer.from([1, 2]), mime: "application/pdf" });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls[0]?.[1]?.signal).toBe(fetch.mock.calls[1]?.[1]?.signal);
    expect(fetch.mock.calls[2]?.[1]?.signal).toBe(fetch.mock.calls[3]?.[1]?.signal);
  });

  it("sanitizes transport errors so bot tokens never escape through fetch errors", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }))
      .mockRejectedValueOnce(
        new TypeError("fetch failed for https://api.telegram.org/botsecret-token/sendPhoto"),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(
      sendTelegramMedia({
        token: "secret-token",
        chatId: "42",
        kind: "image",
        media: { url: "https://storage.example/signed", mime: "image/jpeg" },
      }),
    ).rejects.toThrow("telegram_network_error");
    expect(fetch).toHaveBeenCalledTimes(2); // download + exactly one sendPhoto
  });
});

describe("Telegram interactive controls", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends inline buttons only with bounded opaque callback data", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 11, date: 1_800_000_000, chat: { id: -100123 } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetch);
    await sendTelegramText({
      token: "secret-token",
      chatId: "-100123",
      text: "Caso aberto",
      inlineKeyboard: [[{ text: "Abrir caso", callbackData: "case_open_abc123" }]],
    });
    const payload = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    expect(payload.reply_markup.inline_keyboard[0][0]).toEqual({
      text: "Abrir caso",
      callback_data: "case_open_abc123",
    });
  });

  it("recusa callback data arbitrário e confirma callbacks sem expor token", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    await expect(
      sendTelegramText({
        token: "secret-token",
        chatId: "-100123",
        text: "Caso",
        inlineKeyboard: [[{ text: "Responder", callbackData: "case:1:resolved:customer text" }]],
      }),
    ).rejects.toThrow("telegram_inline_keyboard_invalid");
    await answerTelegramCallbackQuery({
      token: "secret-token",
      callbackQueryId: "callback_123",
      text: "Ação recebida",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe(
      "https://api.telegram.org/botsecret-token/answerCallbackQuery",
    );
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      callback_query_id: "callback_123",
      text: "Ação recebida",
    });
  });
});

describe("Telegram webhook lifecycle transport", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the common validated webhook contract and preserves pending updates", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    await setTelegramWebhook({
      token: "secret-token",
      url: "https://crm.example/api/v1/webhooks/channel/opaque-token",
      secretToken: "webhook-secret",
      allowedUpdates: ["message", "callback_query", "chat_member", "my_chat_member"],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe("https://api.telegram.org/botsecret-token/setWebhook");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      url: "https://crm.example/api/v1/webhooks/channel/opaque-token",
      secret_token: "webhook-secret",
      allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"],
      drop_pending_updates: false,
    });
  });

  it("refuses insecure webhook URLs before making a provider request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(
      setTelegramWebhook({
        token: "secret-token",
        url: "http://crm.example/webhook",
        secretToken: "webhook-secret",
      }),
    ).rejects.toThrow("telegram_webhook_url_invalid");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("deletes a webhook without discarding queued Telegram updates", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetch);
    await deleteTelegramWebhook("secret-token");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      drop_pending_updates: false,
    });
  });
});

describe("Telegram bot identity contract", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("accepts only a valid bot identity through the shared getMe contract", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          result: { id: 123456, is_bot: true, username: "servinder_bot", first_name: "Servinder" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetch);
    await expect(validateTelegramBotToken("secret-token")).resolves.toEqual({
      id: "123456",
      username: "servinder_bot",
      firstName: "Servinder",
    });
  });

  it("rejects a human account returned where a bot identity is required", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ ok: true, result: { id: 123456, is_bot: false, first_name: "Pessoa" } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    vi.stubGlobal("fetch", fetch);
    await expect(validateTelegramBotToken("secret-token")).resolves.toBeNull();
  });

  it("preserva rejeição 401 do getMe sem incluir o token no erro estrito", async () => {
    const token = "synthetic-secret-token";
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetch);

    let detail = "";
    try {
      await getTelegramBotIdentity(token);
    } catch (error) {
      detail = String(error);
    }
    expect(detail).toContain("telegram_get_me_failed: 401 Unauthorized");
    expect(detail).not.toContain(token);
  });

  it("exercises getMe and setWebhook against an isolated loopback Bot API", async () => {
    const previousBase = process.env.TELEGRAM_API_BASE_URL;
    const requests: Array<{ url: string; body: string }> = [];
    const server: Server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        requests.push({ url: request.url ?? "", body });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(
            request.url?.endsWith("/getMe")
              ? {
                  ok: true,
                  result: {
                    id: 777,
                    is_bot: true,
                    username: "local_test_bot",
                    first_name: "Local",
                  },
                }
              : { ok: true, result: true },
          ),
        );
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("loopback_server_not_bound");
      vi.stubEnv("NODE_ENV", "test");
      process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${address.port}/bot-api`;

      await expect(validateTelegramBotToken("123:local-test-token")).resolves.toEqual({
        id: "777",
        username: "local_test_bot",
        firstName: "Local",
      });
      await expect(
        setTelegramWebhook({
          token: "123:local-test-token",
          url: "https://crm.example/api/v1/webhooks/channel/local-path",
          secretToken: "local_webhook_secret",
          allowedUpdates: ["message", "callback_query", "chat_member", "my_chat_member"],
        }),
      ).resolves.toBeUndefined();

      expect(requests.map(({ url }) => url)).toEqual([
        "/bot-api/bot123:local-test-token/getMe",
        "/bot-api/bot123:local-test-token/setWebhook",
      ]);
      expect(JSON.parse(requests[1]!.body)).toMatchObject({
        url: "https://crm.example/api/v1/webhooks/channel/local-path",
        secret_token: "local_webhook_secret",
        allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"],
        drop_pending_updates: false,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (previousBase === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = previousBase;
      vi.unstubAllEnvs();
    }
  });
});
