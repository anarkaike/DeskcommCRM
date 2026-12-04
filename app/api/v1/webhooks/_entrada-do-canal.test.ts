import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  afterCallback: null as (() => Promise<void>) | null,
  archiveId: "archive-telegram-1" as string | null,
  signatureValid: true,
  belongsToSession: true,
  shouldDefer: true,
  accepted: true,
  sequence: [] as string[],
  processedSpy: vi.fn(),
  closed: [] as Array<{ id: string | null; result: unknown }>,
}));

vi.mock("next/server", () => ({
  after: (callback: () => Promise<void>) => {
    h.afterCallback = callback;
  },
}));
vi.mock("@/lib/api/wrappers", () => ({
  ok: (body: unknown) => new Response(JSON.stringify(body), { status: 200 }),
  fail: (_kind: string, message: string, status: number, options?: { headers?: HeadersInit }) =>
    new Response(JSON.stringify({ error: message }), { status, headers: options?.headers }),
}));
vi.mock("@/lib/channels/arquivo-de-webhook", () => ({
  abrirArquivoDoWebhook: vi.fn(async () => {
    h.sequence.push("archive");
    return h.archiveId;
  }),
  fecharArquivoDoWebhook: vi.fn(async (_admin: unknown, id: string | null, result: unknown) => {
    h.closed.push({ id, result });
    return true;
  }),
}));
vi.mock("@/lib/channels/entrada-aceita", () => ({
  aceitarEntrada: vi.fn(async () => {
    h.sequence.push("accept");
    return h.accepted;
  }),
  processarDepoisDaResposta: (...args: unknown[]) => h.processedSpy(...args),
}));
vi.mock("@/lib/channels/inbound", () => ({
  handleInboundWebhook: vi.fn(),
  inboundPayloadBelongsToSession: vi.fn(async () => {
    h.sequence.push("belongs");
    return h.belongsToSession;
  }),
  processaDepoisDeResponder: vi.fn(() => h.shouldDefer),
  verifyInboundWebhookSignature: vi.fn(() => {
    h.sequence.push("signature");
    return h.signatureValid;
  }),
}));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));

import { processarEntradaDoCanal } from "./_entrada-do-canal";

const session = {
  id: "session-telegram-1",
  organization_id: "org-1",
  provider: "telegram",
  display_name: "Bot de teste",
};
const rawBody = JSON.stringify({ update_id: 42, message: { text: "oi" } });
const input = {
  sessao: session,
  rawBody,
  headers: new Headers({ "x-telegram-bot-api-secret-token": "not-persisted" }),
  secret: "secret-for-test",
  requestId: "request-1",
};

beforeEach(() => {
  h.afterCallback = null;
  h.archiveId = "archive-telegram-1";
  h.signatureValid = true;
  h.belongsToSession = true;
  h.shouldDefer = true;
  h.accepted = true;
  h.sequence = [];
  h.processedSpy.mockReset().mockResolvedValue({ tipo: "processada" });
  h.closed = [];
});

describe("entrada Telegram compartilhada: aceite durável e processamento imediato", () => {
  it("só responde 200 depois de aceitar o arquivo, e agenda o mesmo evento para after()", async () => {
    const response = await processarEntradaDoCanal({} as never, input);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "accepted" });
    expect(h.sequence).toEqual(["archive", "signature", "belongs", "accept"]);
    expect(h.processedSpy).not.toHaveBeenCalled();
    expect(h.afterCallback).toBeTypeOf("function");

    await h.afterCallback?.();

    expect(h.processedSpy).toHaveBeenCalledWith(
      {},
      {
        sessao: session,
        rawBody,
        arquivoId: "archive-telegram-1",
        requestId: "request-1",
      },
    );
  });

  it("pede reentrega com 503 quando não consegue aceitar duravelmente e não agenda trabalho", async () => {
    h.accepted = false;

    const response = await processarEntradaDoCanal({} as never, input);

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(h.afterCallback).toBeNull();
    expect(h.processedSpy).not.toHaveBeenCalled();
    expect(h.closed).toEqual([
      {
        id: "archive-telegram-1",
        result: {
          status: "error",
          validSignature: true,
          erro: "nao_aceita_reentrega_pedida",
        },
      },
    ]);
  });

  it("recusa assinatura antes de marcar aceite ou agendar processamento", async () => {
    h.signatureValid = false;

    const response = await processarEntradaDoCanal({} as never, input);

    expect(response.status).toBe(401);
    expect(h.sequence).toEqual(["archive", "signature"]);
    expect(h.afterCallback).toBeNull();
    expect(h.closed[0]?.result).toMatchObject({
      status: "error",
      validSignature: false,
      erro: "bad_signature",
    });
  });
});
