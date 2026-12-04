import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

function fixture(text = "Quero detalhes de marketing para imóveis") {
  const suffix = randomUUID().replaceAll("-", "");
  const organizationId = randomUUID();
  const connectionId = randomUUID();
  const sessionId = randomUUID();
  const tokenA = randomUUID();
  const tokenB = randomUUID();
  const botId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const body = JSON.stringify({
    update_id: Number(`${Date.now()}${Math.floor(Math.random() * 1000)}`),
    message: {
      message_id: 15,
      date: 1_767_000_000,
      chat: { id: 5551, type: "private" },
      from: { id: 42, is_bot: false, first_name: "Ana" },
      text,
    },
  }).replaceAll("'", "''");

  sql(`
    insert into public.organizations (id, slug, legal_name, display_name)
    values ('${organizationId}', 'tg-campaign-${suffix}', 'Campaign fixture', 'Campaign fixture');
    insert into public.telegram_bot_connections (
      id, organization_id, telegram_bot_id, display_name, token_encrypted, token_last4, status
    ) values (
      '${connectionId}', '${organizationId}', '${botId}', 'Campaign fixture',
      decode('deadbeef', 'hex'), 'beef', 'active'
    );
    insert into public.channel_sessions (
      id, organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
      display_name, waha_session_name, engine, webhook_secret_encrypted, status, metadata
    ) values (
      '${sessionId}', '${organizationId}', 'telegram', '${connectionId}', '${botId}',
      'Campaign fixture', 'telegram-campaign-${suffix}', null, decode('00', 'hex'),
      'WORKING', '{"telegram":{"integration_mode":"managed"}}'
    );
    insert into public.webhook_events_log (
      organization_id, channel_session_id, provider, raw_body, status, valid_signature
    ) values (
      '${organizationId}', '${sessionId}', 'telegram', '${body}', 'received', false
    );
    update public.webhook_events_log set valid_signature=true
     where organization_id='${organizationId}' and channel_session_id='${sessionId}';
  `);

  const archiveId = sql(`select id::text from public.webhook_events_log
    where organization_id='${organizationId}' and channel_session_id='${sessionId}'`).trim();
  const eventId = sql(`select id::text from public.event_log
    where organization_id='${organizationId}' and event_type='channel.update_received'
      and entity_kind='webhook_event' and entity_id='${archiveId}'`).trim();
  if (!archiveId || !eventId) throw new Error("telegram_campaign_fixture_missing_event_or_archive");

  sql(`update public.event_log set status='processing', claim_token='${tokenA}'
    where id='${eventId}' and organization_id='${organizationId}' and status='pending'`);
  return { organizationId, sessionId, archiveId, eventId, tokenA, tokenB, botId, text };
}

function ingest(f: ReturnType<typeof fixture>, token = f.tokenA) {
  return JSON.parse(
    sql(`select public.fn_telegram_ingest_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '42', '5551', '15', '${f.text.replaceAll("'", "''")}',
    to_timestamp(1767000000), 'Ana'
  )::text`),
  ) as { message_id: string; contact_id: string; conversation_id: string };
}

function configureCampaigns(f: ReturnType<typeof fixture>, campaigns: unknown, gate = "allowlist") {
  const json = JSON.stringify(campaigns).replaceAll("'", "''");
  sql(`update public.organizations
    set settings=coalesce(settings, '{}'::jsonb) || jsonb_build_object('campanhas_whatsapp', '${json}'::jsonb)
    where id='${f.organizationId}';
    update public.channel_sessions
    set metadata=coalesce(metadata, '{}'::jsonb) || jsonb_build_object('ai_gate', '${gate}')
    where id='${f.sessionId}' and organization_id='${f.organizationId}';`);
}

function applyCampaign(
  f: ReturnType<typeof fixture>,
  message: ReturnType<typeof ingest>,
  token = f.tokenA,
  organizationId = f.organizationId,
) {
  return sql(`select public.fn_telegram_entry_campaign_claimed(
    '${f.eventId}', '${token}', '${organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${message.message_id}', '${message.contact_id}', '${message.conversation_id}'
  )::text`);
}

function createAgent(organizationId: string, agentId = randomUUID()) {
  sql(`insert into public.ai_agents (id, organization_id, name, system_prompt)
    values ('${agentId}', '${organizationId}', 'Campaign fixture agent', 'Test prompt');`);
  return agentId;
}

function moveConversationToAnotherSession(
  f: ReturnType<typeof fixture>,
  message: ReturnType<typeof ingest>,
) {
  const connectionId = randomUUID();
  const sessionId = randomUUID();
  const botId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const suffix = randomUUID().replaceAll("-", "");
  sql(`
    insert into public.telegram_bot_connections (
      id, organization_id, telegram_bot_id, display_name, token_encrypted, token_last4, status
    ) values (
      '${connectionId}', '${f.organizationId}', '${botId}', 'Second campaign session',
      decode('deadbeef', 'hex'), 'beef', 'active'
    );
    insert into public.channel_sessions (
      id, organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
      display_name, waha_session_name, engine, webhook_secret_encrypted, status, metadata
    ) values (
      '${sessionId}', '${f.organizationId}', 'telegram', '${connectionId}', '${botId}',
      'Second campaign session', 'telegram-campaign-second-${suffix}', null, decode('00', 'hex'),
      'WORKING', '{"telegram":{"integration_mode":"managed"}}'
    );
    update public.conversations
       set channel_session_id='${sessionId}'
     where id='${message.conversation_id}' and organization_id='${f.organizationId}';
  `);
  return sessionId;
}

describe("Telegram entry-campaign authorization under an event claim", () => {
  it("does not grant campaign authorization to a contact marked personal under the row lock", () => {
    const f = fixture();
    const message = ingest(f);
    configureCampaigns(f, [
      { id: "personal-match", match: { tipo: "contains", valor: "marketing" } },
    ]);
    sql(`update public.contacts set is_personal=true
      where id='${message.contact_id}' and organization_id='${f.organizationId}';`);

    expect(JSON.parse(applyCampaign(f, message))).toMatchObject({
      status: "personal_contact",
      authorization_result: "not_attempted",
    });
    expect(
      sql(`select count(*) from public.contacts
        where id='${message.contact_id}' and organization_id='${f.organizationId}'
          and is_personal is true and ai_authorized_at is null;`).trim(),
    ).toBe("1");
  });

  it("matches with the canonical accent/case rules, selects the first scoped campaign, and replays one receipt", () => {
    const f = fixture("Quero\u00a0detalhes de MÁRKETING para imóveis");
    const message = ingest(f);
    const agentId = createAgent(f.organizationId);
    const otherSessionId = randomUUID();
    configureCampaigns(f, [
      {
        id: "wrong-session",
        match: { tipo: "contains", valor: "marketing" },
        channel_session_id: otherSessionId,
      },
      { id: "first-match", match: { tipo: "contains", valor: "marketing" }, agent_id: agentId },
      { id: "second-match", match: { tipo: "starts_with", valor: "quero detalhes" } },
    ]);

    expect(JSON.parse(applyCampaign(f, message))).toMatchObject({
      status: "matched",
      campaign_id: "first-match",
      candidate_agent_id: agentId,
      authorization_result: "granted",
      agent_result: "set",
      replayed: false,
    });
    expect(JSON.parse(applyCampaign(f, message))).toMatchObject({
      campaign_id: "first-match",
      authorization_result: "granted",
      agent_result: "set",
      replayed: true,
    });
    expect(
      sql(`select ai_authorized_reason from public.contacts
      where id='${message.contact_id}' and organization_id='${f.organizationId}'`),
    ).toBe("campanha:first-match");
    expect(
      sql(`select campaign_entry_agent_id::text from public.conversations
      where id='${message.conversation_id}' and organization_id='${f.organizationId}'`),
    ).toBe(agentId);
    expect(
      sql(`select count(*) from public.telegram_entry_campaign_receipts
      where organization_id='${f.organizationId}' and event_id='${f.eventId}'`),
    ).toBe("1");
  });

  it("recusa o claimant antigo antes de qualquer efeito e permite que B aplique o match", () => {
    const f = fixture();
    const message = ingest(f);
    configureCampaigns(f, [{ id: "campaign", match: { tipo: "contains", valor: "marketing" } }]);
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    expect(() => applyCampaign(f, message, f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(
      sql(`select ai_authorized_at::text from public.contacts
      where id='${message.contact_id}' and organization_id='${f.organizationId}'`),
    ).toBe("");
    expect(
      sql(`select count(*) from public.telegram_entry_campaign_receipts
      where organization_id='${f.organizationId}' and event_id='${f.eventId}'`),
    ).toBe("0");

    expect(JSON.parse(applyCampaign(f, message, f.tokenB))).toMatchObject({
      status: "matched",
      authorization_result: "granted",
      replayed: false,
    });
  });

  it("deixa B retomar o receipt de A sem permitir replay com o token antigo", () => {
    const f = fixture();
    const message = ingest(f);
    configureCampaigns(f, [{ id: "campaign", match: { tipo: "contains", valor: "marketing" } }]);
    expect(JSON.parse(applyCampaign(f, message))).toMatchObject({
      status: "matched",
      replayed: false,
    });
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    expect(() => applyCampaign(f, message, f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(JSON.parse(applyCampaign(f, message, f.tokenB))).toMatchObject({
      status: "matched",
      campaign_id: "campaign",
      authorization_result: "granted",
      replayed: true,
    });
    expect(
      sql(`select count(*) from public.telegram_entry_campaign_receipts
      where organization_id='${f.organizationId}' and event_id='${f.eventId}'`),
    ).toBe("1");
  });

  it("recusa conversa reatribuída a outra sessão e não grava receipt", () => {
    const f = fixture();
    const message = ingest(f);
    configureCampaigns(f, [{ id: "campaign", match: { tipo: "contains", valor: "marketing" } }]);
    moveConversationToAnotherSession(f, message);

    expect(() => applyCampaign(f, message)).toThrow(
      /telegram_entry_campaign_message_scope_mismatch/,
    );
    expect(
      sql(`select count(*) from public.telegram_entry_campaign_receipts
      where organization_id='${f.organizationId}' and event_id='${f.eventId}'`),
    ).toBe("0");
    expect(
      sql(`select ai_authorized_at::text from public.contacts
      where id='${message.contact_id}' and organization_id='${f.organizationId}'`),
    ).toBe("");
  });

  it.each([
    {
      gate: "open",
      campaigns: [{ id: "c", match: { tipo: "contains", valor: "marketing" } }],
      expected: "gate_open",
    },
    {
      gate: "allowlist",
      campaigns: [{ id: "c", match: { tipo: "contains", valor: "financeiro" } }],
      expected: "no_match",
    },
    {
      gate: "allowlist",
      campaigns: [{ id: "bad", match: { tipo: "regex", valor: "marketing" } }],
      expected: "no_match",
    },
  ])(
    "grava receipt sem autorizar quando o resultado é $expected",
    ({ gate, campaigns, expected }) => {
      const f = fixture();
      const message = ingest(f);
      configureCampaigns(f, campaigns, gate);

      expect(JSON.parse(applyCampaign(f, message))).toMatchObject({
        status: expected,
        authorization_result: "not_attempted",
        replayed: false,
      });
      expect(
        sql(`select ai_authorized_at::text from public.contacts
      where id='${message.contact_id}' and organization_id='${f.organizationId}'`),
      ).toBe("");
      expect(JSON.parse(applyCampaign(f, message))).toMatchObject({
        status: expected,
        replayed: true,
      });
    },
  );

  it("limita a leitura às primeiras 100 campanhas e mantém autorização sem agente de outro tenant", () => {
    const limited = fixture();
    const limitedMessage = ingest(limited);
    const campaigns: unknown[] = Array.from({ length: 100 }, (_, index) => ({
      id: `invalid-${index}`,
      match: { tipo: "regex", valor: "marketing" },
    }));
    campaigns.push({ id: "101st", match: { tipo: "contains", valor: "marketing" } });
    configureCampaigns(limited, campaigns);
    expect(JSON.parse(applyCampaign(limited, limitedMessage))).toMatchObject({
      status: "no_match",
      authorization_result: "not_attempted",
      agent_result: "not_requested",
    });

    const utf16 = fixture();
    const utf16Message = ingest(utf16);
    configureCampaigns(utf16, [
      {
        id: `${"😀".repeat(33)}`,
        match: { tipo: "contains", valor: "marketing" },
      },
    ]);
    expect(JSON.parse(applyCampaign(utf16, utf16Message))).toMatchObject({
      status: "no_match",
      authorization_result: "not_attempted",
    });

    for (const extra of [{ label: "😀".repeat(61) }, { segmento: "😀".repeat(33) }]) {
      const f = fixture();
      const message = ingest(f);
      configureCampaigns(f, [
        {
          id: "campaign",
          match: { tipo: "contains", valor: "marketing" },
          ...extra,
        },
      ]);
      expect(JSON.parse(applyCampaign(f, message))).toMatchObject({
        status: "no_match",
        authorization_result: "not_attempted",
      });
    }

    const overlongMatch = `${"😀".repeat(200)} marketing`;
    const matchValue = fixture(overlongMatch);
    const matchValueMessage = ingest(matchValue);
    configureCampaigns(matchValue, [
      { id: "campaign", match: { tipo: "contains", valor: overlongMatch } },
    ]);
    expect(JSON.parse(applyCampaign(matchValue, matchValueMessage))).toMatchObject({
      status: "no_match",
      authorization_result: "not_attempted",
    });

    const nonDecomposing = fixture("Quero detalhes de MØRKETING para imóveis");
    const nonDecomposingMessage = ingest(nonDecomposing);
    configureCampaigns(nonDecomposing, [
      { id: "campaign", match: { tipo: "contains", valor: "marketing" } },
    ]);
    expect(JSON.parse(applyCampaign(nonDecomposing, nonDecomposingMessage))).toMatchObject({
      status: "no_match",
      authorization_result: "not_attempted",
    });

    const nonDecomposingMatch = fixture("Quero detalhes de marketing para imóveis");
    const nonDecomposingMatchMessage = ingest(nonDecomposingMatch);
    configureCampaigns(nonDecomposingMatch, [
      { id: "campaign", match: { tipo: "contains", valor: "MØRKETING" } },
    ]);
    expect(
      JSON.parse(applyCampaign(nonDecomposingMatch, nonDecomposingMatchMessage)),
    ).toMatchObject({
      status: "no_match",
      authorization_result: "not_attempted",
    });

    const f = fixture();
    const message = ingest(f);
    const foreign = fixture("mensagem de outro tenant");
    const foreignAgent = createAgent(foreign.organizationId);
    configureCampaigns(f, [
      {
        id: "foreign-agent",
        match: { tipo: "contains", valor: "marketing" },
        agent_id: foreignAgent,
      },
    ]);
    expect(JSON.parse(applyCampaign(f, message))).toMatchObject({
      status: "matched",
      authorization_result: "granted",
      agent_result: "unavailable",
    });
    expect(
      sql(`select campaign_entry_agent_id::text from public.conversations
      where id='${message.conversation_id}' and organization_id='${f.organizationId}'`),
    ).toBe("");
    expect(
      sql(`select ai_authorized_reason from public.contacts
      where id='${message.contact_id}' and organization_id='${f.organizationId}'`),
    ).toBe("campanha:foreign-agent");
  });

  it("preserva autorização anterior, mas mantém a regra atual de agente ao haver ai_opt_out", () => {
    const already = fixture();
    const alreadyMessage = ingest(already);
    const preservedAgent = createAgent(already.organizationId);
    configureCampaigns(already, [
      { id: "campaign", match: { tipo: "contains", valor: "marketing" }, agent_id: preservedAgent },
    ]);
    sql(`update public.contacts set ai_authorized_at=now(), ai_authorized_reason='retomada_manual'
      where id='${alreadyMessage.contact_id}' and organization_id='${already.organizationId}'`);
    expect(JSON.parse(applyCampaign(already, alreadyMessage))).toMatchObject({
      status: "already_authorized",
      authorization_result: "not_attempted",
      agent_result: "not_requested",
    });
    expect(
      sql(`select campaign_entry_agent_id::text from public.conversations
      where id='${alreadyMessage.conversation_id}'`),
    ).toBe("");
    expect(
      sql(
        `select ai_authorized_reason from public.contacts where id='${alreadyMessage.contact_id}'`,
      ),
    ).toBe("retomada_manual");

    const optedOut = fixture();
    const optedOutMessage = ingest(optedOut);
    const optedOutAgent = createAgent(optedOut.organizationId);
    configureCampaigns(optedOut, [
      { id: "campaign", match: { tipo: "contains", valor: "marketing" }, agent_id: optedOutAgent },
    ]);
    sql(`update public.contacts set ai_opt_out=true
      where id='${optedOutMessage.contact_id}' and organization_id='${optedOut.organizationId}'`);
    expect(JSON.parse(applyCampaign(optedOut, optedOutMessage))).toMatchObject({
      status: "matched",
      authorization_result: "opted_out",
      agent_result: "set",
    });
    expect(
      sql(`select ai_authorized_at::text from public.contacts
      where id='${optedOutMessage.contact_id}' and organization_id='${optedOut.organizationId}'`),
    ).toBe("");
    expect(
      sql(`select campaign_entry_agent_id::text from public.conversations
      where id='${optedOutMessage.conversation_id}'`),
    ).toBe(optedOutAgent);
  });

  it("faz rollback conjunto de autorização/agente/receipt e permite retry após falha no segundo efeito", () => {
    const f = fixture();
    const message = ingest(f);
    const agentId = createAgent(f.organizationId);
    configureCampaigns(f, [
      { id: "campaign", match: { tipo: "contains", valor: "marketing" }, agent_id: agentId },
    ]);
    sql(`create or replace function public.fn_test_telegram_campaign_agent_reject()
      returns trigger language plpgsql as $$ begin
        raise exception 'telegram_campaign_agent_rejected';
      end; $$;
      create trigger trg_test_telegram_campaign_agent_reject
        before update of campaign_entry_agent_id on public.conversations
        for each row execute function public.fn_test_telegram_campaign_agent_reject();`);

    expect(() => applyCampaign(f, message)).toThrow(/telegram_campaign_agent_rejected/);
    expect(
      sql(`select ai_authorized_at::text from public.contacts
      where id='${message.contact_id}' and organization_id='${f.organizationId}'`),
    ).toBe("");
    expect(
      sql(`select count(*) from public.telegram_entry_campaign_receipts
      where organization_id='${f.organizationId}' and event_id='${f.eventId}'`),
    ).toBe("0");

    sql(`drop trigger trg_test_telegram_campaign_agent_reject on public.conversations;
      drop function public.fn_test_telegram_campaign_agent_reject();`);
    expect(JSON.parse(applyCampaign(f, message))).toMatchObject({
      status: "matched",
      authorization_result: "granted",
      agent_result: "set",
    });
  });
});
