import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  admin: { from: vi.fn() },
  processarEntradaAceita: vi.fn(),
  fecharArquivoDoWebhook: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => mocks.admin }));
vi.mock("../entrada-aceita", () => ({ processarEntradaAceita: mocks.processarEntradaAceita }));
vi.mock("../arquivo-de-webhook", () => ({ fecharArquivoDoWebhook: mocks.fecharArquivoDoWebhook }));

import { telegramInboundEventHandler } from "./inbound-event.handler";

const archive = {
  id: "archive-1",
  organization_id: "org-1",
  channel_session_id: "session-1",
  raw_body: '{"update_id":1}',
  status: "received",
  valid_signature: true,
};
const session = {
  id: "session-1",
  organization_id: "org-1",
  provider: "telegram",
  display_name: "Bot de teste",
  phone_number: null,
  status: "WORKING",
  status_reason: null,
};

function query(data: unknown) {
  const q: Record<string, unknown> = {};
  q.select = () => q;
  q.eq = () => q;
  q.is = () => q;
  q.maybeSingle = async () => ({ data, error: null });
  return q;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.admin.from.mockImplementation((table: string) =>
    query(table === "webhook_events_log" ? archive : session),
  );
  mocks.processarEntradaAceita.mockResolvedValue({ tipo: "processada" });
});

describe("telegramInboundEventHandler", () => {
  it("reusa o processador comum com a sessão e marca retomada em tentativa posterior", async () => {
    const result = await telegramInboundEventHandler.handle({
      id: "event-1",
      organization_id: "org-1",
      event_type: "channel.update_received",
      entity_kind: "webhook_event",
      entity_id: "archive-1",
      payload: { webhook_event_id: "archive-1" },
      metadata: { source: "telegram_webhook" },
      consumed_by: [],
      attempts: 1,
    });

    expect(result).toMatchObject({ consumer_key: "channel-inbound.v1", status: "ok" });
    expect(mocks.processarEntradaAceita).toHaveBeenCalledWith(
      mocks.admin,
      { sessao: session, rawBody: archive.raw_body, arquivoId: archive.id },
      { retomada: true },
    );
  });

  it("recusa referência de arquivo que não corresponde à entidade do evento", async () => {
    await expect(
      telegramInboundEventHandler.handle({
        id: "event-1",
        organization_id: "org-1",
        event_type: "channel.update_received",
        entity_kind: "webhook_event",
        entity_id: "different-archive",
        payload: { webhook_event_id: "archive-1" },
        metadata: {},
        consumed_by: [],
        attempts: 0,
      }),
    ).rejects.toThrow("telegram_ingress_event_invalid_archive_reference");
    expect(mocks.processarEntradaAceita).not.toHaveBeenCalled();
  });

  it("registra update de conteúdo não suportado como ignorado, não como sucesso", async () => {
    mocks.processarEntradaAceita.mockResolvedValue({ tipo: "ignorada" });

    const result = await telegramInboundEventHandler.handle({
      id: "event-1",
      organization_id: "org-1",
      event_type: "channel.update_received",
      entity_kind: "webhook_event",
      entity_id: "archive-1",
      payload: { webhook_event_id: "archive-1" },
      metadata: {},
      consumed_by: [],
      attempts: 0,
    });

    expect(result).toMatchObject({
      consumer_key: "channel-inbound.v1",
      status: "skipped",
      detail: "telegram_update_ignored_by_inbound_driver",
    });
  });

  it("deixa update recebido durante pausa aguardando reativação sem chamar ingestão", async () => {
    mocks.admin.from.mockImplementation((table: string) =>
      query(
        table === "webhook_events_log"
          ? archive
          : { ...session, status: "STOPPED", status_reason: "telegram_paused" },
      ),
    );
    const result = await telegramInboundEventHandler.handle({
      id: "event-1",
      organization_id: "org-1",
      event_type: "channel.update_received",
      entity_kind: "webhook_event",
      entity_id: "archive-1",
      payload: { webhook_event_id: "archive-1" },
      metadata: {},
      consumed_by: [],
      attempts: 0,
    });

    expect(result).toMatchObject({
      consumer_key: "channel-inbound.v1",
      status: "retry",
      safe_diagnostic: "telegram_bot_paused_waiting_for_reactivation",
    });
    expect(result.retry_at).toBeTypeOf("string");
    expect(mocks.processarEntradaAceita).not.toHaveBeenCalled();
    expect(mocks.fecharArquivoDoWebhook).not.toHaveBeenCalled();
  });

  it("não marca o evento como terminal se não consegue fechar arquivo sem sessão", async () => {
    mocks.admin.from.mockImplementation((table: string) =>
      query(table === "webhook_events_log" ? archive : null),
    );
    mocks.fecharArquivoDoWebhook.mockResolvedValue(false);
    await expect(
      telegramInboundEventHandler.handle({
        id: "event-1",
        organization_id: "org-1",
        event_type: "channel.update_received",
        entity_kind: "webhook_event",
        entity_id: "archive-1",
        payload: { webhook_event_id: "archive-1" },
        metadata: {},
        consumed_by: [],
        attempts: 0,
      }),
    ).rejects.toThrow("telegram_ingress_archive_close_failed_for_missing_session");
  });
});
