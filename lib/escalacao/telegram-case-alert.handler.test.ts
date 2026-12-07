import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  connect: vi.fn(),
  send: vi.fn(),
}));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({
  getRequestPool: () => ({ query: mocks.query, connect: mocks.connect }),
}));
vi.mock("@/lib/channels/adapters/telegram", () => ({
  telegramAdapter: { sendSystemInteractiveMessage: mocks.send },
}));
import { telegramCaseAlertHandler } from "./telegram-case-alert.handler";
import { FalhaDeEnvioDoCanal } from "@/lib/channels/falha-de-envio";

const org = "11111111-1111-4111-8111-111111111111";
const caseId = "22222222-2222-4222-8222-222222222222";
const groupSettingId = "33333333-3333-4333-8333-333333333333";
const connectionId = "44444444-4444-4444-8444-444444444444";
const destination = {
  group_setting_id: groupSettingId,
  connection_id: connectionId,
  telegram_bot_id: "777001",
  group_chat_id: "-1001234567890",
  display_name: "QA",
};
const event = {
  id: "event-1",
  organization_id: org,
  event_type: "ai.case_opened",
  entity_kind: "agent_case",
  entity_id: caseId,
  payload: { case_id: caseId },
  metadata: {},
  consumed_by: [],
  attempts: 0,
};

function makeClient(priorStatus?: string, priorErrorCode: string | null = null) {
  const clientQuery = vi.fn(async (sql: string) => {
    if (sql.includes("select d.id::text,d.status"))
      return {
        rows: priorStatus
          ? [
              {
                id: "delivery-1",
                status: priorStatus,
                error_code: priorErrorCode,
                updated_at: new Date().toISOString(),
                ...destination,
              },
            ]
          : [],
      };
    if (sql.includes("insert into telegram_case_alert_deliveries"))
      return { rows: [{ id: "delivery-1" }] };
    if (sql.includes("select (t.case_alerts_enabled=true")) return { rows: [{ ok: true }] };
    if (sql.includes("update telegram_case_alert_deliveries set status=sending"))
      return { rowCount: 1, rows: [{ id: "delivery-1" }] };
    return { rows: [], rowCount: 1 };
  });
  const client = { query: clientQuery, release: vi.fn() };
  mocks.connect.mockResolvedValue(client);
  return client;
}

describe("Telegram case alert event handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.send.mockImplementation(async (input: { beforeSend: () => Promise<void> }) => {
      await input.beforeSend();
      return {
        messageId: "telegram-message-99",
        chatId: destination.group_chat_id,
        date: 1,
      };
    });
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("select t.id::text group_setting_id")) return { rows: [destination] };
      if (sql.includes("select status from agent_cases"))
        return { rows: [{ status: "awaiting_human" }] };
      if (sql.includes("from agent_cases ac join conversations"))
        return {
          rows: [
            {
              canal: "telegram",
              titulo: "Pedido de uniforme",
              contexto: "Cliente quer uniforme para escola.",
              bloqueio: "Confirmar modelo e tamanhos.",
            },
          ],
        };
      if (sql.includes("select ac.status as case_status"))
        return { rows: [{ case_status: "awaiting_human", eligible: true }] };
      return { rows: [], rowCount: 1 };
    });
  });

  it("sends one minimal, idempotently recorded group alert with explicit case actions", async () => {
    const client = makeClient();
    const result = await telegramCaseAlertHandler.handle(event as never);
    expect(result).toMatchObject({ status: "ok", detail: "telegram_case_alert_sent" });
    const configuredLookup = String(
      mocks.query.mock.calls.find(([sql]) =>
        String(sql).includes("select t.id::text group_setting_id"),
      )?.[0],
    );
    expect(configuredLookup).toContain(
      "(s.id=t.connection_id or s.telegram_bot_connection_id=t.connection_id)",
    );
    expect(configuredLookup).toContain(
      "x.connection_id in (t.connection_id,s.id,s.telegram_bot_connection_id)",
    );
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: org,
        sessionRef: "777001",
        chatId: destination.group_chat_id,
        text: expect.stringContaining("APOIO DA EQUIPE"),
        inlineKeyboard: expect.arrayContaining([
          expect.arrayContaining([
            expect.objectContaining({ text: "Orientar resposta ao cliente" }),
          ]),
          expect.arrayContaining([expect.objectContaining({ text: "Ver casos abertos" })]),
        ]),
      }),
    );
    const body = mocks.send.mock.calls.at(0)?.[0]?.text ?? "";
    expect(body).toContain("Caso: 22222222");
    expect(body).not.toContain(caseId);
    expect(body).toContain("Canal: Telegram");
    expect(body).toContain("CONTEXTO");
    expect(body).not.toContain("ÚLTIMAS MENSAGENS");
    expect(body).not.toContain("Raissa de Almeida");
    expect(body).not.toContain("Preciso de uniforme para meu filho.");
    expect(
      mocks.query.mock.calls.some(([sql]) =>
        String(sql).includes("from messages where organization_id"),
      ),
    ).toBe(false);
    expect(body).toContain("Precisa de ajuda: Confirmar modelo e tamanhos.");
    expect(body).not.toContain("Abrir no CRM");
    expect(body).not.toMatch(/https?:\/\//);
    expect(body).not.toMatch(/\+?\d{10,}/);
    expect(body).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    expect(body).not.toContain("context_snapshot");
    const callbackInsert = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes("insert into telegram_case_interactions"),
    );
    expect(callbackInsert?.[0]).toContain("now()+interval '7 days'");
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("insert into telegram_case_alert_deliveries"),
      [org, caseId, groupSettingId, connectionId],
    );
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining(
        "update telegram_case_alert_deliveries set status='sent',message_id=$2",
      ),
      ["delivery-1", "telegram-message-99"],
    );
  });

  it("preserves a Telegram HTTP diagnostic while redacting personal data", async () => {
    makeClient();
    mocks.send.mockRejectedValue(
      new Error(
        "telegram_api_http_429 (Telegram 429): Contato pessoa@example.com +55 34 99123-4567 https://api.example/path",
      ),
    );

    const result = await telegramCaseAlertHandler.handle(event as never);

    expect(result.status).toBe("retry");
    expect(result.detail).toContain("telegram_api_http_429 telegram_status=429");
    expect(result.detail).toContain("[e-mail omitido]");
    expect(result.detail).toContain("[telefone omitido]");
    expect(result.detail).not.toContain("pessoa@example.com");
    expect(result.detail).not.toContain("99123-4567");
    expect(result.detail).not.toContain("api.example");
  });

  it("records an ambiguous provider result and never sends the same case alert again", async () => {
    makeClient();
    mocks.send.mockRejectedValue(
      new FalhaDeEnvioDoCanal(
        "telegram_network_error_TIMEOUT",
        "transitoria",
        undefined,
        "telegram_network_error_TIMEOUT",
        "ambiguo",
      ),
    );

    const first = await telegramCaseAlertHandler.handle(event as never);

    expect(first).toMatchObject({
      status: "skipped",
      detail: "telegram_case_alert_delivery_ambiguous",
    });
    expect(mocks.query).toHaveBeenCalledWith(
      expect.stringContaining("set status='failed',error_code=$2"),
      ["delivery-1", "telegram_send_ambiguous"],
    );

    const callsAfterAmbiguousSend = mocks.send.mock.calls.length;
    makeClient("failed", "telegram_send_ambiguous");
    const replay = await telegramCaseAlertHandler.handle(event as never);

    expect(replay).toMatchObject({
      status: "skipped",
      detail: "telegram_case_alert_delivery_ambiguous",
    });
    expect(mocks.send).toHaveBeenCalledTimes(callsAfterAmbiguousSend);
  });

  it("does not persist unclassified driver messages in event-log details", async () => {
    mocks.query.mockRejectedValue(
      new Error(
        "Falha com pessoa@example.com, telefone +55 34 99123-4567 e https://internal.example",
      ),
    );

    const result = await telegramCaseAlertHandler.handle(event as never);

    expect(result).toMatchObject({
      status: "retry",
      detail: "telegram_case_alert_internal_failure:Error:event=event-1",
    });
    expect(result.detail).not.toContain("pessoa@example.com");
    expect(result.detail).not.toContain("99123-4567");
    expect(result.detail).not.toContain("internal.example");
  });

  it("keeps sensitive summary text out of delivery records and handler diagnostics", async () => {
    const syntheticEmail = "qa.person@example.invalid";
    const syntheticPhone = "+55 (34) 99123-4567";
    const syntheticPrivateSentence = `Falar com ${syntheticEmail} pelo ${syntheticPhone}`;
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("select t.id::text group_setting_id")) return { rows: [destination] };
      if (sql.includes("select status from agent_cases"))
        return { rows: [{ status: "awaiting_human" }] };
      if (sql.includes("from agent_cases ac join conversations"))
        return {
          rows: [
            {
              canal: "telegram",
              titulo: `Retorno urgente de ${syntheticEmail}`,
              contexto: syntheticPrivateSentence,
              bloqueio: `Ligar ${syntheticPhone}`,
            },
          ],
        };
      if (sql.includes("select ac.status as case_status"))
        return { rows: [{ case_status: "awaiting_human", eligible: true }] };
      return { rows: [], rowCount: 1 };
    });

    const client = makeClient();
    const result = await telegramCaseAlertHandler.handle(event as never);
    const sentText = mocks.send.mock.calls.at(0)?.[0]?.text ?? "";
    const persistedAndReturned = JSON.stringify({
      result,
      queryCalls: mocks.query.mock.calls,
      clientCalls: client.query.mock.calls,
    });

    expect(result).toMatchObject({ status: "ok", detail: "telegram_case_alert_sent" });
    expect(sentText).toContain("[e-mail omitido]");
    expect(sentText).toContain("[telefone omitido]");
    expect(sentText).not.toContain(syntheticEmail);
    expect(sentText).not.toContain("99123-4567");
    expect(persistedAndReturned).not.toContain(syntheticPrivateSentence);
    expect(persistedAndReturned).not.toContain(syntheticEmail);
    expect(persistedAndReturned).not.toContain("99123-4567");
    expect(client.query.mock.calls.some(([sql]) => String(sql).includes("contexto"))).toBe(false);
  });

  it("does not forward extra identity or transcript fields from the event payload", async () => {
    const sensitive = {
      customer_name: "Synthetic Person Only",
      customer_email: "private.event@example.invalid",
      transcript: "Private transcript phrase from the synthetic event.",
      agent_id: "Synthetic Agent Label",
    };
    makeClient();
    const result = await telegramCaseAlertHandler.handle({
      ...event,
      payload: { case_id: caseId, ...sensitive },
      metadata: { ...sensitive },
    } as never);

    const outboundAndDurableValues = JSON.stringify({
      result,
      telegram: mocks.send.mock.calls,
      poolQueries: mocks.query.mock.calls,
    });
    expect(result).toMatchObject({ status: "ok", detail: "telegram_case_alert_sent" });
    for (const value of Object.values(sensitive))
      expect(outboundAndDurableValues).not.toContain(value);
    expect(outboundAndDurableValues).toContain("Caso: 22222222");
    expect(outboundAndDurableValues).toContain("Canal: Telegram");
  });

  it("does not send a second alert after the existing delivery is sent", async () => {
    makeClient("sent");
    const result = await telegramCaseAlertHandler.handle(event as never);
    expect(result).toMatchObject({
      status: "skipped",
      detail: "telegram_case_alert_already_delivered",
    });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("does not alert when the case has already left the human-waiting state", async () => {
    makeClient();
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("select t.id::text group_setting_id")) return { rows: [destination] };
      if (sql.includes("select status from agent_cases")) return { rows: [{ status: "resolved" }] };
      return { rows: [], rowCount: 1 };
    });
    const result = await telegramCaseAlertHandler.handle(event as never);
    expect(result).toMatchObject({ status: "skipped", detail: "case_no_longer_awaiting_human" });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("retries without sending if destination eligibility changes immediately before the Telegram effect", async () => {
    makeClient();
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("select t.id::text group_setting_id")) return { rows: [destination] };
      if (sql.includes("select status from agent_cases"))
        return { rows: [{ status: "awaiting_human" }] };
      if (sql.includes("from agent_cases ac join conversations"))
        return {
          rows: [
            {
              canal: "telegram",
              titulo: "Pedido de uniforme",
              contexto: "Cliente quer uniforme para escola.",
              bloqueio: "Confirmar modelo e tamanhos.",
            },
          ],
        };
      if (sql.includes("select ac.status as case_status"))
        return { rows: [{ case_status: "awaiting_human", eligible: false }] };
      return { rows: [], rowCount: 1 };
    });

    const result = await telegramCaseAlertHandler.handle(event as never);

    expect(result).toMatchObject({
      status: "retry",
      detail: "telegram_case_alert_pre_send_not_eligible",
    });
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("s.telegram_bot_id=$5"), [
      org,
      caseId,
      groupSettingId,
      connectionId,
      destination.telegram_bot_id,
      destination.group_chat_id,
    ]);
    expect(
      mocks.query.mock.calls.some(([sql]) =>
        String(sql).includes("set status='failed',error_code=$2"),
      ),
    ).toBe(true);
  });

  it("cancels without sending if the case closes immediately before the Telegram effect", async () => {
    const client = makeClient();
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("select t.id::text group_setting_id")) return { rows: [destination] };
      if (sql.includes("select status from agent_cases"))
        return { rows: [{ status: "awaiting_human" }] };
      if (sql.includes("from agent_cases ac join conversations"))
        return {
          rows: [
            {
              canal: "telegram",
              titulo: "Pedido de uniforme",
              contexto: "Cliente quer uniforme para escola.",
              bloqueio: "Confirmar modelo e tamanhos.",
            },
          ],
        };
      if (sql.includes("select ac.status as case_status"))
        return { rows: [{ case_status: "resolved", eligible: false }] };
      return { rows: [], rowCount: 1 };
    });

    const result = await telegramCaseAlertHandler.handle(event as never);

    expect(result).toMatchObject({
      status: "skipped",
      detail: "telegram_case_alert_pre_send_denied",
    });
    expect(mocks.send).toHaveBeenCalledOnce();
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("set status='cancelled',error_code='pre_send_eligibility_lost'"),
      ["delivery-1", org],
    );
    expect(client.query.mock.calls.filter(([sql]) => sql === "commit")).toHaveLength(2);
  });

  it("retries if pre-send cleanup cannot expire prepared callbacks", async () => {
    const client = makeClient();
    const originalQuery = client.query.getMockImplementation();
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes("update telegram_case_interactions set status='expired'"))
        throw new Error("db unavailable");
      return originalQuery!(sql);
    });
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("select t.id::text group_setting_id")) return { rows: [destination] };
      if (sql.includes("select status from agent_cases"))
        return { rows: [{ status: "awaiting_human" }] };
      if (sql.includes("from agent_cases ac join conversations"))
        return {
          rows: [
            {
              canal: "telegram",
              titulo: "Pedido de uniforme",
              contexto: "Cliente quer uniforme para escola.",
              bloqueio: "Confirmar modelo e tamanhos.",
            },
          ],
        };
      if (sql.includes("select ac.status as case_status"))
        return { rows: [{ case_status: "resolved", eligible: false }] };
      return { rows: [], rowCount: 1 };
    });

    const result = await telegramCaseAlertHandler.handle(event as never);

    expect(result).toMatchObject({
      status: "retry",
      detail: "telegram_case_alert_pre_send_cleanup_persist_failed",
    });
    expect(client.query.mock.calls.filter(([sql]) => sql === "commit")).toHaveLength(1);
    expect(client.query).toHaveBeenCalledWith("rollback");
  });

  it("retries with a diagnostic if it cannot acquire a cleanup transaction", async () => {
    const client = makeClient();
    mocks.connect.mockReset();
    mocks.connect.mockResolvedValueOnce(client).mockRejectedValueOnce(new Error("pool down"));
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("select t.id::text group_setting_id")) return { rows: [destination] };
      if (sql.includes("select status from agent_cases"))
        return { rows: [{ status: "awaiting_human" }] };
      if (sql.includes("from agent_cases ac join conversations"))
        return {
          rows: [
            {
              canal: "telegram",
              titulo: "Pedido de uniforme",
              contexto: "Cliente quer uniforme para escola.",
              bloqueio: "Confirmar modelo e tamanhos.",
            },
          ],
        };
      if (sql.includes("select ac.status as case_status"))
        return { rows: [{ case_status: "resolved", eligible: false }] };
      return { rows: [], rowCount: 1 };
    });

    const result = await telegramCaseAlertHandler.handle(event as never);

    expect(result).toMatchObject({
      status: "retry",
      detail: "telegram_case_alert_pre_send_cleanup_connection_failed",
    });
    expect(client.query.mock.calls.filter(([sql]) => sql === "commit")).toHaveLength(1);
  });

  it("retries if the pre-send cancellation row cannot be persisted", async () => {
    const client = makeClient();
    const originalQuery = client.query.getMockImplementation();
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes("set status='cancelled',error_code='pre_send_eligibility_lost'"))
        return { rows: [], rowCount: 0 };
      return originalQuery!(sql);
    });
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("select t.id::text group_setting_id")) return { rows: [destination] };
      if (sql.includes("select status from agent_cases"))
        return { rows: [{ status: "awaiting_human" }] };
      if (sql.includes("from agent_cases ac join conversations"))
        return {
          rows: [
            {
              canal: "telegram",
              titulo: "Pedido de uniforme",
              contexto: "Cliente quer uniforme para escola.",
              bloqueio: "Confirmar modelo e tamanhos.",
            },
          ],
        };
      if (sql.includes("select ac.status as case_status"))
        return { rows: [{ case_status: "resolved", eligible: false }] };
      return { rows: [], rowCount: 1 };
    });

    const result = await telegramCaseAlertHandler.handle(event as never);

    expect(result).toMatchObject({
      status: "retry",
      detail: "telegram_case_alert_pre_send_cleanup_persist_failed",
    });
    expect(client.query.mock.calls.filter(([sql]) => sql === "commit")).toHaveLength(1);
    expect(client.query).toHaveBeenCalledWith("rollback");
  });

  it("skips cleanly when no Telegram destination is configured", async () => {
    makeClient();
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("select t.id::text group_setting_id")) return { rows: [] };
      if (sql.includes("select status from agent_cases"))
        return { rows: [{ status: "awaiting_human" }] };
      if (sql.includes("from agent_cases ac join conversations"))
        return {
          rows: [
            {
              cliente: "Cliente",
              agente: null,
              roteador: null,
              canal: "telegram",
              telefone: null,
              titulo: "Caso",
              contexto: "Contexto",
              bloqueio: null,
              conversation_id: "55555555-5555-4555-8555-555555555555",
            },
          ],
        };
      return { rows: [], rowCount: 1 };
    });
    const result = await telegramCaseAlertHandler.handle(event as never);
    expect(result).toMatchObject({
      status: "skipped",
      detail: "telegram_case_alert_not_configured",
    });
    expect(mocks.send).not.toHaveBeenCalled();
  });
});
