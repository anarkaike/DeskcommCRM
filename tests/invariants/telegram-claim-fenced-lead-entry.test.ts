import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

function fixture(text = "mensagem Telegram lead") {
  const suffix = randomUUID().replaceAll("-", "");
  const organizationId = randomUUID();
  const connectionId = randomUUID();
  const sessionId = randomUUID();
  const tokenA = randomUUID();
  const tokenB = randomUUID();
  const botId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const body = JSON.stringify({
    update_id: Date.now(),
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
    values ('${organizationId}', 'tg-lead-${suffix}', 'Telegram lead', 'Telegram lead');
    insert into public.telegram_bot_connections (
      id, organization_id, telegram_bot_id, display_name,
      token_encrypted, token_last4, status
    ) values (
      '${connectionId}', '${organizationId}', '${botId}', 'Lead fixture',
      decode('deadbeef', 'hex'), 'beef', 'active'
    );
    insert into public.channel_sessions (
      id, organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
      display_name, waha_session_name, engine, webhook_secret_encrypted,
      status, metadata
    ) values (
      '${sessionId}', '${organizationId}', 'telegram', '${connectionId}', '${botId}',
      'Lead fixture', 'telegram-lead-${suffix}', null, decode('00', 'hex'),
      'WORKING', '{"telegram":{"integration_mode":"managed"}}'
    );
    insert into public.webhook_events_log (
      organization_id, channel_session_id, provider, raw_body,
      status, valid_signature
    ) values (
      '${organizationId}', '${sessionId}', 'telegram', '${body}', 'received', false
    );
    update public.webhook_events_log set valid_signature = true
     where organization_id = '${organizationId}' and channel_session_id = '${sessionId}';
  `);

  const archiveId = sql(`select id::text from public.webhook_events_log
    where organization_id='${organizationId}' and channel_session_id='${sessionId}'`).trim();
  const eventId = sql(`select id::text from public.event_log
    where organization_id='${organizationId}' and event_type='channel.update_received'
      and entity_kind='webhook_event' and entity_id='${archiveId}'`).trim();
  sql(`update public.event_log set status='processing', claim_token='${tokenA}'
    where id='${eventId}' and organization_id='${organizationId}' and status='pending'`);
  const ingest = JSON.parse(
    sql(`select public.fn_telegram_ingest_claimed(
    '${eventId}', '${tokenA}', '${organizationId}', '${archiveId}', '${sessionId}',
    '42', '5551', '15', '${text.replaceAll("'", "''")}',
    to_timestamp(1767000000), 'Ana'
  )::text`),
  ) as { message_id: string; contact_id: string; conversation_id: string };
  return {
    organizationId,
    sessionId,
    archiveId,
    eventId,
    tokenA,
    tokenB,
    botId,
    text,
    ...ingest,
  };
}

function destination(f: ReturnType<typeof fixture>, reopenDays: number | null = null) {
  const pipelineId = randomUUID();
  const stageId = randomUUID();
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const settings = reopenDays === null ? "{}" : `{"reabrir_perdido_dias":${reopenDays}}`;
  sql(`
    insert into public.crm_pipelines (id, organization_id, name, slug, settings)
    values ('${pipelineId}', '${f.organizationId}', 'Telegram entry', 'tg-entry-${suffix}', '${settings}');
    insert into public.crm_stages (id, organization_id, pipeline_id, name, slug, position)
    values ('${stageId}', '${f.organizationId}', '${pipelineId}', 'Entrada', 'entrada-${suffix}', 1);
  `);
  return { pipelineId, stageId };
}

function enterLead(
  f: ReturnType<typeof fixture>,
  d: ReturnType<typeof destination>,
  token = f.tokenA,
): string {
  return sql(`select public.fn_telegram_lead_entry_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}',
    '${f.sessionId}', '${f.message_id}', '${f.contact_id}', '${f.conversation_id}',
    '${d.pipelineId}', '${d.stageId}', 'Lead Telegram', 'telegram', '{}'::jsonb,
    '{}'::text[], '{"cliente":false}'::jsonb, 'mensagem recebida pelo Telegram'
  )::text`);
}

describe("Telegram P05.1: nascimento e reabertura de lead sob claim", () => {
  it("recusa claim antiga sem escrita e replay de B devolve o recibo sem duplicar atividade", () => {
    const f = fixture();
    const d = destination(f);
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
        'leads', (select count(*) from public.crm_leads where organization_id='${f.organizationId}'),
        'activities', (select count(*) from public.crm_lead_activities where organization_id='${f.organizationId}'),
        'receipts', (select count(*) from public.telegram_lead_entry_receipts where organization_id='${f.organizationId}'),
        'created_events', (select count(*) from public.event_log where organization_id='${f.organizationId}' and event_type='lead.created')
      )::text`),
      );
    const before = snapshot();
    expect(() => enterLead(f, d, f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(snapshot()).toEqual(before);

    const created = JSON.parse(enterLead(f, d, f.tokenB));
    expect(created).toMatchObject({ status: "created", replayed: false });
    const afterCreate = snapshot();
    expect(afterCreate).toMatchObject({ leads: 1, activities: 1, receipts: 1, created_events: 1 });
    expect(JSON.parse(enterLead(f, d, f.tokenB))).toMatchObject({
      status: "created",
      lead_id: created.lead_id,
      replayed: true,
    });
    expect(snapshot()).toEqual(afterCreate);
  });

  it("reabre o perdido mais recente na janela, conserva o motivo e registra timeline/evento uma vez", () => {
    const f = fixture();
    const d = destination(f, 30);
    const lostStageId = randomUUID();
    const lostLeadId = randomUUID();
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    sql(`
      insert into public.crm_stages (id, organization_id, pipeline_id, name, slug, position, is_lost)
      values ('${lostStageId}', '${f.organizationId}', '${d.pipelineId}', 'Perdida', 'perdida-${suffix}', 2, true);
      insert into public.crm_leads (id, organization_id, pipeline_id, stage_id, contact_id, title)
      values ('${lostLeadId}', '${f.organizationId}', '${d.pipelineId}', '${d.stageId}', '${f.contact_id}', 'Lead anterior');
      update public.crm_leads set stage_id='${lostStageId}', lost_reason='other'
       where id='${lostLeadId}' and organization_id='${f.organizationId}';
    `);

    const reopened = JSON.parse(enterLead(f, d));
    expect(reopened).toMatchObject({ status: "reopened", lead_id: lostLeadId, replayed: false });
    expect(
      sql(`select status || ':' || stage_id::text || ':' || lost_reason
      from public.crm_leads where id='${lostLeadId}' and organization_id='${f.organizationId}'`),
    ).toBe(`open:${d.stageId}:other`);
    expect(
      sql(`select count(*) from public.crm_lead_activities
      where organization_id='${f.organizationId}' and lead_id='${lostLeadId}'
        and type='lead_reopened' and metadata->>'telegram_event_id'='${f.eventId}'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.event_log
      where organization_id='${f.organizationId}' and event_type='lead.reopened'
        and entity_id='${lostLeadId}'`),
    ).toBe("1");
    expect(JSON.parse(enterLead(f, d))).toMatchObject({
      status: "reopened",
      lead_id: lostLeadId,
      replayed: true,
    });
    expect(
      sql(`select count(*) from public.crm_lead_activities
      where organization_id='${f.organizationId}' and lead_id='${lostLeadId}'
        and type='lead_reopened' and metadata->>'telegram_event_id'='${f.eventId}'`),
    ).toBe("1");
  });

  it("desfaz lead, evento e receipt se a timeline falhar no mesmo commit", () => {
    const f = fixture();
    const d = destination(f);
    sql(`
      create or replace function public.fn_test_telegram_lead_activity_reject()
      returns trigger language plpgsql as $$
      begin
        raise exception 'telegram_lead_activity_rejected';
      end;
      $$;
      create trigger trg_test_telegram_lead_activity_reject
        before insert on public.crm_lead_activities
        for each row execute function public.fn_test_telegram_lead_activity_reject();
    `);

    expect(() => enterLead(f, d)).toThrow(/telegram_lead_activity_rejected/);
    expect(
      sql(`select (select count(*) from public.crm_leads where organization_id='${f.organizationId}')
        || ':' || (select count(*) from public.crm_lead_activities where organization_id='${f.organizationId}')
        || ':' || (select count(*) from public.telegram_lead_entry_receipts where organization_id='${f.organizationId}')
        || ':' || (select count(*) from public.event_log where organization_id='${f.organizationId}' and event_type='lead.created')`),
    ).toBe("0:0:0:0");

    sql(`drop trigger trg_test_telegram_lead_activity_reject on public.crm_lead_activities;
      drop function public.fn_test_telegram_lead_activity_reject();`);
    expect(JSON.parse(enterLead(f, d))).toMatchObject({ status: "created", replayed: false });
  });
});
