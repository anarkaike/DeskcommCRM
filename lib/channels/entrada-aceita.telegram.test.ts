import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  eventId: "event-telegram-1" as string | null,
  finalStatus: "done" as string,
  drainError: null as Error | null,
  drainCalls: [] as unknown[],
  duplicateArchive: false,
  archiveStatus: "processed" as string,
  archiveError: null as string | null,
  originalBody: "",
  closedArchives: [] as Array<{ id: string | null; result: unknown }>,
  closeArchiveOk: true,
}));

vi.mock("@/lib/event-log/register-handlers", () => ({
  ensureHandlersRegistered: vi.fn(),
}));
vi.mock("@/lib/event-log/drain", () => ({
  drainEventLog: vi.fn(async (_admin: unknown, options: unknown) => {
    h.drainCalls.push(options);
    if (h.drainError) throw h.drainError;
  }),
}));
vi.mock("./arquivo-de-webhook", () => ({
  fecharArquivoDoWebhook: vi.fn(async (_admin: unknown, id: string | null, result: unknown) => {
    h.closedArchives.push({ id, result });
    return h.closeArchiveOk;
  }),
}));

import { processarDepoisDaResposta } from "./entrada-aceita";

function adminDeTeste() {
  return {
    from(table: string) {
      const filters = new Map<string, unknown>();
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => {
          filters.set(column, value);
          return query;
        },
        maybeSingle: async () => {
          if (table === "webhook_events_log") {
            return {
              data: {
                id: "archive-original",
                raw_body: h.originalBody,
                status: h.archiveStatus,
                error_message: h.archiveError,
                valid_signature: true,
                provider: "telegram",
                organization_id: "org-1",
              },
              error: null,
            };
          }
          if (table !== "event_log") return { data: null, error: null };
          if (filters.has("entity_id")) {
            return {
              data:
                h.eventId && !h.duplicateArchive
                  ? { id: h.eventId, entity_id: "archive-telegram-1" }
                  : null,
              error: null,
            };
          }
          if (filters.has("metadata->>idempotency_key")) {
            return {
              data: h.eventId ? { id: h.eventId, entity_id: "archive-original" } : null,
              error: null,
            };
          }
          if (filters.has("id")) {
            return { data: { status: h.finalStatus, last_error: null }, error: null };
          }
          return { data: null, error: null };
        },
      };
      return query;
    },
  };
}

const input = {
  sessao: {
    id: "session-telegram-1",
    organization_id: "org-1",
    provider: "telegram",
    telegram_bot_id: "12345",
    display_name: "QA bot",
    phone_number: null,
  },
  rawBody: JSON.stringify({ update_id: 42, message: { text: "oi" } }),
  arquivoId: "archive-telegram-1",
  requestId: "request-1",
};

describe("processamento Telegram imediato pelo event_log", () => {
  beforeEach(() => {
    h.eventId = "event-telegram-1";
    h.finalStatus = "done";
    h.drainError = null;
    h.drainCalls = [];
    h.duplicateArchive = false;
    h.archiveStatus = "processed";
    h.archiveError = null;
    h.originalBody = input.rawBody;
    h.closedArchives = [];
    h.closeArchiveOk = true;
  });

  it("drena imediatamente o mesmo evento durável, no escopo da organização", async () => {
    const result = await processarDepoisDaResposta(adminDeTeste() as never, input);

    expect(result).toEqual({ tipo: "processada" });
    expect(h.drainCalls).toEqual([
      {
        escopo: {
          organizationId: "org-1",
          handlers: ["channel-inbound.v1"],
          eventId: "event-telegram-1",
        },
        varrerPresos: false,
      },
    ]);
  });

  it("delega ao worker quando outra instância já reivindicou o evento", async () => {
    h.finalStatus = "processing";

    const result = await processarDepoisDaResposta(adminDeTeste() as never, input);

    expect(result).toEqual({ tipo: "delegada" });
    expect(h.drainCalls).toHaveLength(1);
  });

  it("preserva o resultado ignorado do driver no retorno do processamento imediato", async () => {
    h.archiveStatus = "ignored";

    const result = await processarDepoisDaResposta(adminDeTeste() as never, input);

    expect(result).toEqual({ tipo: "ignorada" });
    expect(h.drainCalls).toHaveLength(1);
  });

  it("preserva falha terminal do arquivo como erro diagnosticável", async () => {
    h.archiveStatus = "error";
    h.archiveError = "telegram_update_id_invalid";

    const result = await processarDepoisDaResposta(adminDeTeste() as never, input);

    expect(result).toEqual({ tipo: "recusada", motivo: "telegram_update_id_invalid" });
  });

  it("mantém a falha explícita se a aceitação durável não tem evento correspondente", async () => {
    h.eventId = null;

    const result = await processarDepoisDaResposta(adminDeTeste() as never, input);

    expect(result).toMatchObject({
      tipo: "falhou",
      detalhe: "telegram_core_event_missing_after_acceptance",
    });
    expect(h.drainCalls).toHaveLength(0);
  });

  it("não faz fallback para uma segunda implementação quando o drain lança", async () => {
    h.drainError = new Error("synthetic_drain_failure");

    const result = await processarDepoisDaResposta(adminDeTeste() as never, input);

    expect(result).toMatchObject({
      tipo: "falhou",
      detalhe: "telegram_core_immediate_drain_failed: synthetic_drain_failure",
    });
    expect(h.drainCalls).toHaveLength(1);
  });

  it("fecha o novo arquivo como duplicata quando update_id já tem evento idêntico", async () => {
    h.duplicateArchive = true;

    const result = await processarDepoisDaResposta(adminDeTeste() as never, input);

    expect(result).toEqual({ tipo: "processada" });
    expect(h.closedArchives).toEqual([
      {
        id: input.arquivoId,
        result: { status: "processed", validSignature: true },
      },
    ]);
    expect(h.drainCalls[0]).toMatchObject({ escopo: { eventId: "event-telegram-1" } });
  });

  it("encerra como erro diagnosticável se update_id colide com outro corpo", async () => {
    h.duplicateArchive = true;
    h.originalBody = JSON.stringify({ update_id: 42, message: { text: "outro" } });

    const result = await processarDepoisDaResposta(adminDeTeste() as never, input);

    expect(result).toEqual({
      tipo: "recusada",
      motivo: "telegram_update_idempotency_conflict_payload_mismatch",
    });
    expect(h.closedArchives[0]).toEqual({
      id: input.arquivoId,
      result: {
        status: "error",
        validSignature: true,
        erro: "telegram_update_idempotency_conflict_payload_mismatch",
      },
    });
    expect(h.drainCalls).toHaveLength(0);
  });
});
