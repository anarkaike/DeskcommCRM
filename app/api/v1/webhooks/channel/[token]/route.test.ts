import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  databaseError: null as { code?: string; message?: string } | null,
  session: null as {
    id: string;
    organization_id: string;
    provider: string;
    display_name: string | null;
    phone_number: string | null;
    status: string | null;
    status_reason?: string | null;
    webhook_secret_encrypted: unknown;
    telegram_bot_id: string | null;
    archived_at: string | null;
  } | null,
  process: vi.fn(),
  decrypt: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: h.session, error: h.databaseError }),
          is: () => ({ maybeSingle: async () => ({ data: h.session, error: h.databaseError }) }),
        }),
      }),
    }),
  }),
}));
vi.mock("@/lib/webhooks/secrets", () => ({
  decryptWebhookSecret: (...args: unknown[]) => h.decrypt(...args),
}));
vi.mock("../../_entrada-do-canal", () => ({
  processarEntradaDoCanal: (...args: unknown[]) => h.process(...args),
}));
vi.mock("@/lib/logger", () => ({
  logger: { error: (...args: unknown[]) => h.loggerError(...args) },
}));

import { POST } from "./route";

const session = {
  id: "session-1",
  organization_id: "org-1",
  provider: "telegram",
  display_name: "Bot de teste",
  phone_number: null,
  status: "WORKING",
  status_reason: null,
  webhook_secret_encrypted: null,
  telegram_bot_id: "bot-1",
  archived_at: null,
};

function request(body = JSON.stringify({ update_id: 42, message: { text: "oi" } })): Request {
  return new Request("https://crm.example.test/api/v1/webhooks/channel/token-12345678", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

beforeEach(() => {
  h.databaseError = null;
  h.session = session;
  h.process.mockReset().mockResolvedValue(new Response("accepted", { status: 200 }));
  h.decrypt.mockReset().mockResolvedValue(null);
  h.loggerError.mockReset();
});

describe("webhook de canal: falha ao consultar sessão", () => {
  it("pede reentrega em vez de classificar indisponibilidade do banco como token desconhecido", async () => {
    h.databaseError = { code: "08006", message: "internal database detail" };

    const response = await POST(request() as never, {
      params: Promise.resolve({ token: "token-12345678" }),
    });

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    const body = await response.json();
    expect(body).toMatchObject({
      error: {
        code: "internal_error",
        details: { diagnosticCode: "CHANNEL_SESSION_LOOKUP_FAILED" },
      },
    });
    expect(JSON.stringify(body)).not.toContain("internal database detail");
    expect(h.loggerError).toHaveBeenCalledWith(
      "[webhook-canal] leitura da sessão falhou",
      expect.objectContaining({
        diagnosticCode: "CHANNEL_SESSION_LOOKUP_FAILED",
        databaseCode: "08006",
      }),
    );
    expect(h.process).not.toHaveBeenCalled();
  });

  it("mantém 404 para token válido que não corresponde a uma sessão", async () => {
    h.session = null;

    const response = await POST(request() as never, {
      params: Promise.resolve({ token: "token-12345678" }),
    });

    expect(response.status).toBe(404);
    expect(h.process).not.toHaveBeenCalled();
    expect(h.loggerError).not.toHaveBeenCalled();
  });

  it("mantém a URL legada limitada ao provider esperado", async () => {
    h.session = { ...session, provider: "different-provider" };

    const response = await POST(request() as never, {
      params: Promise.resolve({ token: "token-12345678" }),
      expectedProvider: "telegram",
    });

    expect(response.status).toBe(404);
    expect(h.process).not.toHaveBeenCalled();
    expect(h.loggerError).not.toHaveBeenCalled();
  });

  it("ignora sessão Telegram arquivada sem decifrar segredo nem chamar ingestão", async () => {
    h.session = { ...session, archived_at: "2026-12-01T00:00:00.000Z" };

    const response = await POST(request() as never, {
      params: Promise.resolve({ token: "token-12345678" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: { status: "ignored", reason: "canal_arquivado" },
    });
    expect(h.decrypt).not.toHaveBeenCalled();
    expect(h.process).not.toHaveBeenCalled();
  });

  it("aceita e arquiva update de Telegram durante pausa para retomada posterior", async () => {
    h.session = { ...session, status: "STOPPED", status_reason: "telegram_paused" };
    const response = await POST(request() as never, {
      params: Promise.resolve({ token: "token-12345678" }),
    });

    expect(response.status).toBe(200);
    expect(h.process).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessao: expect.objectContaining({ status: "STOPPED", status_reason: "telegram_paused" }),
      }),
    );
  });

  it("aplica limite de 1 MB específico do Telegram na rota compartilhada", async () => {
    const limite = "x".repeat(1_000_000);
    const aceito = await POST(request(limite) as never, {
      params: Promise.resolve({ token: "token-12345678" }),
    });

    expect(aceito.status).toBe(200);
    expect(h.process).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        rawBody: limite,
        sessao: expect.objectContaining({ provider: "telegram" }),
      }),
    );

    h.process.mockClear();
    const excedente = await POST(request(`${limite}x`) as never, {
      params: Promise.resolve({ token: "token-12345678" }),
    });

    expect(excedente.status).toBe(413);
    expect(h.process).not.toHaveBeenCalled();
  });
});
