import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

interface TelegramFixture {
  organizationId: string;
  connectionId: string;
  sessionId: string;
  archiveId: string;
  eventId: string;
  tokenA: string;
  tokenB: string;
  botId: string;
  chatId: string;
  userId: string;
  messageId: string;
  text: string;
  sentAt: number;
}

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function eventFixture(
  scope: Pick<
    TelegramFixture,
    "organizationId" | "connectionId" | "sessionId" | "botId" | "chatId" | "userId"
  >,
  input: { messageId: string; text: string; sentAt: number },
): Pick<
  TelegramFixture,
  "archiveId" | "eventId" | "tokenA" | "tokenB" | "messageId" | "text" | "sentAt"
> {
  const tokenA = randomUUID();
  const tokenB = randomUUID();
  const updateId = Date.now() * 100 + Math.floor(Math.random() * 100);
  const body = JSON.stringify({
    update_id: updateId,
    message: {
      message_id: Number(input.messageId),
      date: input.sentAt,
      chat: { id: Number(scope.chatId), type: "private" },
      from: { id: Number(scope.userId), is_bot: false, first_name: "Ana" },
      text: input.text,
    },
  });

  sql(`
    insert into public.webhook_events_log (
      organization_id, channel_session_id, provider, raw_body, status, valid_signature
    ) values (
      '${scope.organizationId}', '${scope.sessionId}', 'telegram', ${literal(body)}, 'received', false
    );
    update public.webhook_events_log
       set valid_signature = true
     where organization_id = '${scope.organizationId}'
       and channel_session_id = '${scope.sessionId}'
       and raw_body = ${literal(body)};
  `);

  const archiveId = sql(`select id::text from public.webhook_events_log
    where organization_id='${scope.organizationId}' and channel_session_id='${scope.sessionId}'
      and raw_body=${literal(body)}`).trim();
  const eventId = sql(`select id::text from public.event_log
    where organization_id='${scope.organizationId}' and event_type='channel.update_received'
      and entity_kind='webhook_event' and entity_id='${archiveId}'`).trim();
  if (!archiveId || !eventId)
    throw new Error("telegram_satisfaction_fixture_missing_event_or_archive");

  sql(`update public.event_log
    set status='processing', claim_token='${tokenA}'
    where id='${eventId}' and organization_id='${scope.organizationId}' and status='pending'`);

  return { archiveId, eventId, tokenA, tokenB, ...input };
}

function fixture(text: string, messageId = "15"): TelegramFixture {
  const suffix = randomUUID().replaceAll("-", "");
  const organizationId = randomUUID();
  const connectionId = randomUUID();
  const sessionId = randomUUID();
  const botId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const chatId = "5551";
  const userId = "42";
  const sentAt = Math.floor(Date.now() / 1000) - 30;

  sql(`
    insert into public.organizations (id, slug, legal_name, display_name)
    values ('${organizationId}', 'tg-satisfaction-${suffix}', 'Telegram Satisfaction', 'Telegram Satisfaction');

    insert into public.telegram_bot_connections (
      id, organization_id, telegram_bot_id, display_name,
      token_encrypted, token_last4, status
    ) values (
      '${connectionId}', '${organizationId}', '${botId}', 'Satisfaction fixture',
      decode('deadbeef', 'hex'), 'beef', 'active'
    );

    insert into public.channel_sessions (
      id, organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
      display_name, waha_session_name, engine, webhook_secret_encrypted,
      status, metadata
    ) values (
      '${sessionId}', '${organizationId}', 'telegram', '${connectionId}', '${botId}',
      'Satisfaction fixture', 'telegram-satisfaction-${suffix}', null, decode('00', 'hex'),
      'WORKING', '{"telegram":{"integration_mode":"managed"}}'
    );
  `);

  const event = eventFixture(
    { organizationId, connectionId, sessionId, botId, chatId, userId },
    { messageId, text, sentAt },
  );
  return {
    organizationId,
    connectionId,
    sessionId,
    botId,
    chatId,
    userId,
    ...event,
  };
}

function ingest(f: TelegramFixture): Record<string, string> {
  return JSON.parse(
    sql(`select public.fn_telegram_ingest_claimed(
      '${f.eventId}', '${f.tokenA}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
      '${f.userId}', '${f.chatId}', '${f.messageId}', ${literal(f.text)},
      to_timestamp(${f.sentAt}), 'Ana'
    )::text`),
  ) as Record<string, string>;
}

function pedirNota(
  f: TelegramFixture,
  message: Record<string, string>,
  askedAt = f.sentAt - 10,
): string {
  return sql(`insert into public.satisfacao_do_atendimento (
    organization_id, conversation_id, contact_id, status, perguntado_em, expira_em
  ) values (
    '${f.organizationId}', '${message.conversation_id}', '${message.contact_id}', 'aguardando',
    to_timestamp(${askedAt}), clock_timestamp() + interval '1 hour'
  ) returning id::text`);
}

function enviarMenuDepoisDaPergunta(
  f: TelegramFixture,
  message: Record<string, string>,
  askedAt: number,
): void {
  const menuAt = askedAt + 5;
  sql(`insert into public.messages (
    id, organization_id, conversation_id, contact_id, channel_session_id,
    direction, type, status, sent_via, body, metadata, sent_at
  ) values (
    '${randomUUID()}', '${f.organizationId}', '${message.conversation_id}', '${message.contact_id}', '${f.sessionId}',
    'outbound', 'text', 'sent', 'external_device', 'Menu de atendimento',
    '{"pesquisa_de_satisfacao":false}', to_timestamp(${menuAt})
  )`);
}

function capture(
  f: TelegramFixture,
  message: Record<string, string>,
  note: number,
  token = f.tokenA,
): Record<string, unknown> {
  return JSON.parse(
    sql(`select public.fn_telegram_satisfaction_claimed(
      '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
      '${message.message_id}', '${message.contact_id}', '${message.conversation_id}', ${note}::smallint
    )::text`),
  ) as Record<string, unknown>;
}

function snapshot(f: TelegramFixture, message: Record<string, string>): Record<string, unknown> {
  return JSON.parse(
    sql(`select json_build_object(
      'request', (select json_build_object(
        'status', status, 'nota', nota, 'respondido_em', respondido_em,
        'mensagem_da_resposta_id', mensagem_da_resposta_id
      ) from public.satisfacao_do_atendimento
        where organization_id='${f.organizationId}' and conversation_id='${message.conversation_id}'
        order by created_at desc limit 1),
      'captures', (select count(*) from public.telegram_satisfaction_captures
        where organization_id='${f.organizationId}' and event_id='${f.eventId}'),
      'satisfaction_audits', (select count(*) from public.api_audit_log
        where organization_id='${f.organizationId}' and action='satisfacao.nota_recebida'
          and metadata->>'telegram_event_id'='${f.eventId}'),
      'demand_audits', (select count(*) from public.api_audit_log
        where organization_id='${f.organizationId}' and action='demanda.encerrada'
          and metadata->>'telegram_event_id'='${f.eventId}'),
      'demand_activities', (select count(*) from public.crm_lead_activities
        where organization_id='${f.organizationId}' and type='demand_closed'
          and payload->>'desfecho'='nao_procede'),
      'conversation', (select json_build_object(
        'status', status, 'service_revision', service_revision, 'current_demanda_id', current_demanda_id
      ) from public.conversations where id='${message.conversation_id}' and organization_id='${f.organizationId}'),
      'demand', (select json_build_object(
        'fechada_em', fechada_em, 'desfecho', desfecho, 'revision', revision
      ) from public.demandas where id=(select current_demanda_id from public.conversations
        where id='${message.conversation_id}' and organization_id='${f.organizationId}')),
      'archive_status', (select status from public.webhook_events_log where id='${f.archiveId}'),
      'event', (select json_build_object('status', status, 'claim_token', claim_token)
        from public.event_log where id='${f.eventId}')
    )::text`),
  ) as Record<string, unknown>;
}

describe("Telegram P05.1: captura fenced de satisfação", () => {
  it("captura a nota, reencerra a conversa e fecha a demanda do episódio", () => {
    const f = fixture("nota: 5");
    const message = ingest(f);
    expect(message).toMatchObject({ status: "ingested" });
    pedirNota(f, message);

    const captured = capture(f, message, 5);
    expect(captured).toMatchObject({
      status: "captured",
      note: 5,
      reclosed: true,
      demand_closed: true,
    });

    const afterFirstCapture = snapshot(f, message);
    expect(afterFirstCapture.request).toMatchObject({
      status: "respondida",
      nota: 5,
      mensagem_da_resposta_id: message.message_id,
    });
    expect(afterFirstCapture.captures).toBe(1);
    expect(afterFirstCapture.satisfaction_audits).toBe(1);
    expect(afterFirstCapture.conversation).toMatchObject({ status: "closed" });
    expect(afterFirstCapture.demand).toMatchObject({ desfecho: "nao_procede" });
    expect((afterFirstCapture.demand as Record<string, unknown>).fechada_em).not.toBeNull();

    expect(capture(f, message, 5)).toMatchObject({ status: "already_captured" });
    expect(snapshot(f, message)).toEqual(afterFirstCapture);
  });

  it("aceita uma nota de um segundo pedido na mesma conversa após uma nota histórica", () => {
    const f = fixture("5");
    const firstMessage = ingest(f);
    expect(firstMessage).toMatchObject({ status: "ingested" });
    pedirNota(f, firstMessage);
    expect(capture(f, firstMessage, 5)).toMatchObject({ status: "captured" });

    // Provider timestamps have one-second precision; model a message arriving
    // now, never one dated after the event is being processed.
    const nextSentAt = Math.floor(Date.now() / 1000);
    const nextEvent = eventFixture(f, { messageId: "16", text: "4", sentAt: nextSentAt });
    const secondFixture: TelegramFixture = { ...f, ...nextEvent };
    const secondMessage = ingest(secondFixture);
    expect(secondMessage).toMatchObject({ status: "ingested" });
    pedirNota(secondFixture, secondMessage, nextSentAt - 30);

    expect(capture(secondFixture, secondMessage, 4)).toMatchObject({
      status: "captured",
      note: 4,
    });
    expect(
      sql(`select string_agg(nota::text, ',' order by perguntado_em)
        from public.satisfacao_do_atendimento
        where organization_id='${f.organizationId}' and conversation_id='${firstMessage.conversation_id}'
          and status='respondida'`),
    ).toBe("5,4");
  });

  it("aplica o parser de emoji do fluxo legado ao texto arquivado", () => {
    const f = fixture("5 👍");
    const message = ingest(f);
    expect(message).toMatchObject({ status: "ingested" });
    pedirNota(f, message);

    expect(capture(f, message, 5)).toMatchObject({ status: "captured", note: 5 });
  });

  it("fecha sem nota e deixa a resposta seguir se o pedido venceu ou a conversa recebeu menu", () => {
    const expired = fixture("5");
    const expiredMessage = ingest(expired);
    pedirNota(expired, expiredMessage);
    sql(`update public.satisfacao_do_atendimento set expira_em = clock_timestamp() - interval '1 second'
      where organization_id='${expired.organizationId}' and conversation_id='${expiredMessage.conversation_id}'`);

    expect(capture(expired, expiredMessage, 5)).toMatchObject({
      status: "not_captured",
      reason: "expired",
    });
    expect(snapshot(expired, expiredMessage).request).toMatchObject({ status: "sem_nota" });

    const continued = fixture("5");
    const continuedMessage = ingest(continued);
    const askedAt = continued.sentAt - 10;
    pedirNota(continued, continuedMessage, askedAt);
    enviarMenuDepoisDaPergunta(continued, continuedMessage, askedAt);

    expect(capture(continued, continuedMessage, 5)).toMatchObject({
      status: "not_captured",
      reason: "conversation_continued",
    });
    expect(snapshot(continued, continuedMessage).request).toMatchObject({ status: "sem_nota" });
  });

  it("não reencerra quando a nota não pertence à revisão atual do atendimento", () => {
    const f = fixture("5");
    const message = ingest(f);
    pedirNota(f, message);
    sql(`update public.messages set service_revision = service_revision - 1
      where id='${message.message_id}' and organization_id='${f.organizationId}'`);

    expect(capture(f, message, 5)).toMatchObject({
      status: "captured",
      note: 5,
      reclosed: false,
      demand_closed: false,
    });
    expect(snapshot(f, message).conversation).toMatchObject({ status: "open" });
    expect((snapshot(f, message).demand as Record<string, unknown>).fechada_em).toBeNull();
  });

  it("rejeita p_note divergente do texto arquivado sem alterar nota, recibo ou auditoria", () => {
    const f = fixture("4");
    const message = ingest(f);
    expect(message).toMatchObject({ status: "ingested" });
    pedirNota(f, message);
    const before = snapshot(f, message);

    expect(() => capture(f, message, 5)).toThrow(/telegram_satisfaction_note_mismatch/);
    expect(snapshot(f, message)).toEqual(before);
  });

  it("recusa claim antigo antes de alterar satisfação, fechamento ou recibo", () => {
    const f = fixture("5");
    const message = ingest(f);
    expect(message).toMatchObject({ status: "ingested" });
    pedirNota(f, message);
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    const before = snapshot(f, message);

    expect(() => capture(f, message, 5, f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(snapshot(f, message)).toEqual(before);
    expect(capture(f, message, 5, f.tokenB)).toMatchObject({ status: "captured", note: 5 });
  });
});
