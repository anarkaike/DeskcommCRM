import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

function fixture(
  input: {
    firstName?: string;
    username?: string;
    text?: string;
    chatType?: string;
  } = {},
) {
  const suffix = randomUUID().replaceAll("-", "");
  const organizationId = randomUUID();
  const connectionId = randomUUID();
  const sessionId = randomUUID();
  const tokenA = randomUUID();
  const tokenB = randomUUID();
  const botId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const updateId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const body = JSON.stringify({
    update_id: Number(updateId),
    message: {
      message_id: 15,
      date: 1_767_000_000,
      chat: { id: 5551, type: input.chatType ?? "private" },
      from: {
        id: 42,
        is_bot: false,
        first_name: input.firstName ?? "Ana",
        ...(input.username ? { username: input.username } : {}),
      },
      text: input.text ?? "mensagem de fencing",
    },
  }).replaceAll("'", "''");

  sql(`
    insert into public.organizations (id, slug, legal_name, display_name)
    values ('${organizationId}', 'tg-fence-${suffix}', 'Telegram fence', 'Telegram fence');

    insert into public.telegram_bot_connections (
      id, organization_id, telegram_bot_id, display_name,
      token_encrypted, token_last4, status
    ) values (
      '${connectionId}', '${organizationId}', '${botId}', 'Fence fixture',
      decode('deadbeef', 'hex'), 'beef', 'active'
    );

    insert into public.channel_sessions (
      id, organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
      display_name, waha_session_name, engine, webhook_secret_encrypted,
      status, metadata
    ) values (
      '${sessionId}', '${organizationId}', 'telegram', '${connectionId}', '${botId}',
      'Fence fixture', 'telegram-fence-${suffix}', null, decode('00', 'hex'),
      'WORKING', '{"telegram":{"integration_mode":"managed"}}'
    );

    insert into public.webhook_events_log (
      organization_id, channel_session_id, provider, raw_body,
      status, valid_signature
    ) values (
      '${organizationId}', '${sessionId}', 'telegram', '${body}',
      'received', false
    );
    update public.webhook_events_log
       set valid_signature = true
     where organization_id = '${organizationId}' and channel_session_id = '${sessionId}';
  `);

  const archiveId = sql(`select id::text from public.webhook_events_log
    where organization_id='${organizationId}' and channel_session_id='${sessionId}'`).trim();
  const eventId = sql(`select id::text from public.event_log
    where organization_id='${organizationId}' and event_type='channel.update_received'
      and entity_kind='webhook_event' and entity_id='${archiveId}'`).trim();
  if (!archiveId || !eventId) throw new Error("telegram_claim_fixture_missing_event_or_archive");

  sql(`update public.event_log
    set status='processing', claim_token='${tokenA}'
    where id='${eventId}' and organization_id='${organizationId}' and status='pending'`);

  const displayName = input.firstName?.trim() ? input.firstName : (input.username ?? "Ana");
  return {
    organizationId,
    sessionId,
    archiveId,
    eventId,
    tokenA,
    tokenB,
    botId,
    displayName,
    text: input.text ?? "mensagem de fencing",
  };
}

function ingest(f: ReturnType<typeof fixture>, token: string, displayName = f.displayName): string {
  return sql(`select public.fn_telegram_ingest_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '42', '5551', '15', '${f.text.replaceAll("'", "''")}',
    to_timestamp(1767000000), '${displayName}'
  )::text`);
}

function applyOptOut(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
): string {
  return sql(`select public.fn_telegram_opt_out_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}'
  )::text`);
}

function closeOptOutDemands(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
): string {
  return sql(`select public.fn_telegram_opt_out_demands_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}'
  )::text`);
}

function createLeadFixture(f: ReturnType<typeof fixture>, contactId: string) {
  const pipelineId = randomUUID();
  const sourceStageId = randomUUID();
  const lostStageId = randomUUID();
  const leadId = randomUUID();
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  sql(`
    insert into public.crm_pipelines (id, organization_id, name, slug)
    values ('${pipelineId}', '${f.organizationId}', 'Telegram fixture', 'tg-${suffix}');
    insert into public.crm_stages (id, organization_id, pipeline_id, name, slug, position)
    values
      ('${sourceStageId}', '${f.organizationId}', '${pipelineId}', 'Aberta', 'aberta-${suffix}', 1),
      ('${lostStageId}', '${f.organizationId}', '${pipelineId}', 'Perdida', 'perdida-${suffix}', 2);
    update public.crm_stages set is_lost = true
     where id = '${lostStageId}' and organization_id = '${f.organizationId}';
    insert into public.crm_leads (
      id, organization_id, pipeline_id, stage_id, contact_id, title
    ) values (
      '${leadId}', '${f.organizationId}', '${pipelineId}', '${sourceStageId}', '${contactId}',
      'Telegram STOP fixture'
    );
  `);
  const lead = JSON.parse(
    sql(`select json_build_object(
    'stage_id', stage_id, 'updated_at', updated_at
  )::text from public.crm_leads where id='${leadId}' and organization_id='${f.organizationId}'`),
  );
  return { pipelineId, sourceStageId, lostStageId, leadId, expectedUpdatedAt: lead.updated_at };
}

function closeOptOutLead(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  lead: ReturnType<typeof createLeadFixture>,
): string {
  return sql(`select public.fn_telegram_opt_out_lead_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}', '${lead.leadId}',
    '${lead.sourceStageId}', '${String(lead.expectedUpdatedAt).replaceAll("'", "''")}',
    '${lead.lostStageId}', -1, 'opted_out_of_messages'
  )::text`);
}

function pendingOptOutLeadClosures(
  f: ReturnType<typeof fixture>,
  token: string,
  leadId: string,
): string {
  return sql(`select public.fn_telegram_opt_out_lead_closures_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${leadId}'
  )::text`);
}

function applyOptOutLeadEffects(
  f: ReturnType<typeof fixture>,
  token: string,
  closureId: string,
): string {
  return sql(`select public.fn_telegram_opt_out_lead_effects_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${closureId}'
  )::text`);
}

function applyProspectingRefusal(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
): string {
  return sql(`select public.fn_telegram_prospecting_refusal_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}'
  )::text`);
}

function closeProspectingLead(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  lead: ReturnType<typeof createLeadFixture>,
): string {
  return sql(`select public.fn_telegram_prospecting_refusal_lead_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}', '${lead.leadId}',
    '${lead.sourceStageId}', '${String(lead.expectedUpdatedAt).replaceAll("'", "''")}',
    '${lead.lostStageId}', -1, 'other'
  )::text`);
}

function pendingProspectingClosures(f: ReturnType<typeof fixture>, token: string): string {
  return sql(`select public.fn_telegram_prospecting_refusal_lead_closures_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', null
  )::text`);
}

function applyProspectingLeadEffects(
  f: ReturnType<typeof fixture>,
  token: string,
  closureId: string,
): string {
  return sql(`select public.fn_telegram_prospecting_refusal_lead_effects_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${closureId}'
  )::text`);
}

function cancelProspectingFollowups(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
): string {
  return sql(`select public.fn_telegram_prospecting_refusal_followups_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}'
  )::text`);
}

function ignore(f: ReturnType<typeof fixture>, token: string): string {
  return sql(`select public.fn_telegram_ignore_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}'
  )::text`);
}

function settle(f: ReturnType<typeof fixture>, token: string): string {
  return sql(`with settled as (
    update public.event_log set status='done', claim_token=null, updated_at=now()
    where id='${f.eventId}' and organization_id='${f.organizationId}'
      and status='processing' and claim_token='${token}'
    returning id
  ) select count(*) from settled`);
}

describe("Telegram P05.1: cada write core exige o claim vigente", () => {
  it("rejeita A após reclaim, preserva o snapshot e aceita B", () => {
    const f = fixture();
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'contacts', (select count(*) from public.contacts where organization_id='${f.organizationId}'),
          'conversations', (select count(*) from public.conversations where organization_id='${f.organizationId}'),
          'messages', (select count(*) from public.messages where organization_id='${f.organizationId}'),
          'archive', (select status from public.webhook_events_log where id='${f.archiveId}'),
          'event', (select json_build_object(
            'status', e.status, 'claim_token', e.claim_token, 'consumed_by', e.consumed_by,
            'updated_at', e.updated_at
          ) from public.event_log e where e.id='${f.eventId}')
        )::text`),
      );
    const beforeStaleAttempt = snapshot();

    expect(() => ingest(f, f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(snapshot()).toEqual(beforeStaleAttempt);

    expect(JSON.parse(ingest(f, f.tokenB))).toMatchObject({ status: "ingested" });
    expect(
      sql(`select count(*) from public.messages where organization_id='${f.organizationId}'
        and external_id='tg:${f.botId}:5551:15'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.messages where organization_id='${f.organizationId}'
        and body='mensagem de fencing'`),
    ).toBe("1");
    expect(settle(f, f.tokenB)).toBe("1");
    expect(
      sql(`select status || ':' || coalesce(claim_token::text,'cleared')
      from public.event_log where id='${f.eventId}'`),
    ).toBe("done:cleared");
    expect(sql(`select status from public.webhook_events_log where id='${f.archiveId}'`)).toBe(
      "processed",
    );
  });

  it("a mesma regra SQL de trim usa o fallback username para NBSP", () => {
    const f = fixture({ firstName: "\u00a0", username: "ana" });

    expect(JSON.parse(ingest(f, f.tokenA, "ana"))).toMatchObject({ status: "ingested" });
    expect(
      sql(`select display_name from public.contacts where organization_id='${f.organizationId}'`),
    ).toBe("ana");
    expect(settle(f, f.tokenA)).toBe("1");
  });

  it("cerca STOP depois do reclaim: A não bloqueia, B aplica e replay não duplica auditoria", () => {
    const f = fixture({ text: "STOP" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    expect(ingested).toMatchObject({ status: "ingested" });

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const recovered = JSON.parse(ingest(f, f.tokenB));
    expect(recovered).toMatchObject({
      status: "duplicate",
      message_id: ingested.message_id,
      contact_id: ingested.contact_id,
    });

    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'contact', (select json_build_object(
            'is_blocked', is_blocked, 'blocked_reason', blocked_reason, 'blocked_at', blocked_at
          ) from public.contacts where id='${ingested.contact_id}' and organization_id='${f.organizationId}'),
          'audits', (select count(*) from public.api_audit_log
            where organization_id='${f.organizationId}' and resource_id='${ingested.contact_id}'
              and action='contact.blocked' and metadata->>'telegram_event_id'='${f.eventId}')
        )::text`),
      );

    const beforeStaleAttempt = snapshot();
    expect(() => applyOptOut(f, f.tokenA, ingested.message_id, ingested.contact_id)).toThrow(
      /event_log_claim_lost/,
    );
    expect(snapshot()).toEqual(beforeStaleAttempt);

    expect(
      JSON.parse(applyOptOut(f, f.tokenB, recovered.message_id, recovered.contact_id)),
    ).toEqual({ status: "blocked" });
    const afterBlock = snapshot();
    expect(afterBlock.contact).toMatchObject({ is_blocked: true, blocked_reason: "stop_keyword" });
    expect(afterBlock.audits).toBe(1);
    expect(JSON.parse(applyOptOut(f, f.tokenB, ingested.message_id, ingested.contact_id))).toEqual({
      status: "already_applied",
    });
    expect(snapshot()).toEqual(afterBlock);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("fecha demanda pelo contrato canônico e recusa a claim antiga sem alterar snapshot", () => {
    const f = fixture({ text: "STOP" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    expect(ingested).toMatchObject({ status: "ingested" });
    const demandId = sql(`select id::text from public.demandas
      where organization_id='${f.organizationId}' and contact_id='${ingested.contact_id}'
        and fechada_em is null order by created_at desc limit 1`).trim();
    expect(demandId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(JSON.parse(applyOptOut(f, f.tokenA, ingested.message_id, ingested.contact_id))).toEqual({
      status: "blocked",
    });

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'demand', (select json_build_object(
            'revision', revision, 'desfecho', desfecho, 'fechada_em', fechada_em,
            'estado', estado, 'proximo_passo', proximo_passo
          ) from public.demandas where id='${demandId}' and organization_id='${f.organizationId}'),
          'audits', (select count(*) from public.api_audit_log
            where organization_id='${f.organizationId}' and resource_id='${demandId}'
              and action='demanda.encerrada' and metadata->>'telegram_event_id'='${f.eventId}'),
          'claim', (select claim_token from public.event_log where id='${f.eventId}')
        )::text`),
      );
    const beforeStaleAttempt = snapshot();

    expect(() => closeOptOutDemands(f, f.tokenA, ingested.message_id, ingested.contact_id)).toThrow(
      /event_log_claim_lost/,
    );
    expect(snapshot()).toEqual(beforeStaleAttempt);

    expect(
      JSON.parse(closeOptOutDemands(f, f.tokenB, ingested.message_id, ingested.contact_id)),
    ).toEqual({ status: "closed", closed_count: 1 });
    const afterClose = snapshot();
    expect(afterClose.demand).toMatchObject({
      desfecho: "encerrada_pelo_cliente",
      estado: "encerrada",
    });
    expect(afterClose.demand.fechada_em).not.toBeNull();
    expect(afterClose.audits).toBe(1);
    expect(
      JSON.parse(closeOptOutDemands(f, f.tokenB, ingested.message_id, ingested.contact_id)),
    ).toEqual({ status: "already_applied", closed_count: 0 });
    expect(snapshot()).toEqual(afterClose);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("retoma recibo do lead após crash e conclui efeitos uma vez sob claim B", () => {
    const f = fixture({ text: "STOP" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    expect(ingested).toMatchObject({ status: "ingested" });
    expect(JSON.parse(applyOptOut(f, f.tokenA, ingested.message_id, ingested.contact_id))).toEqual({
      status: "blocked",
    });
    const lead = createLeadFixture(f, ingested.contact_id);
    const closed = JSON.parse(
      closeOptOutLead(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        lead,
      ),
    );
    expect(closed).toMatchObject({ status: "closed", effects_completed: false });

    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'lead', (select json_build_object(
            'stage_id', stage_id, 'status', status, 'lost_reason', lost_reason,
            'position_in_stage', position_in_stage, 'updated_at', updated_at
          ) from public.crm_leads where id='${lead.leadId}' and organization_id='${f.organizationId}'),
          'receipt', (select json_build_object(
            'id', id, 'effects_completed', effects_completed, 'to_stage_id', to_stage_id
          ) from public.telegram_opt_out_lead_closures
          where organization_id='${f.organizationId}' and event_id='${f.eventId}' and lead_id='${lead.leadId}'),
          'activities', (select count(*) from public.crm_lead_activities
            where organization_id='${f.organizationId}' and lead_id='${lead.leadId}'
              and type='demand_closed' and metadata->>'telegram_event_id'='${f.eventId}'),
          'audits', (select count(*) from public.api_audit_log
            where organization_id='${f.organizationId}' and resource_id='${lead.leadId}'
              and action='lead.lost' and metadata->>'telegram_event_id'='${f.eventId}')
        )::text`),
      );
    const afterCloseBeforeEffects = snapshot();
    expect(afterCloseBeforeEffects.lead).toMatchObject({
      stage_id: lead.lostStageId,
      status: "lost",
      lost_reason: "opted_out_of_messages",
    });
    expect(afterCloseBeforeEffects.receipt.effects_completed).toBe(false);
    expect(afterCloseBeforeEffects.activities).toBe(0);
    expect(afterCloseBeforeEffects.audits).toBe(0);

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    const pending = JSON.parse(pendingOptOutLeadClosures(f, f.tokenB, lead.leadId));
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ closure_id: closed.closure_id, lead_id: lead.leadId });
    expect(JSON.parse(applyOptOutLeadEffects(f, f.tokenB, closed.closure_id))).toEqual({
      status: "completed",
    });
    const afterEffects = snapshot();
    expect(afterEffects.receipt.effects_completed).toBe(true);
    expect(afterEffects.activities).toBe(1);
    expect(afterEffects.audits).toBe(1);

    expect(JSON.parse(applyOptOutLeadEffects(f, f.tokenB, closed.closure_id))).toEqual({
      status: "already_completed",
    });
    expect(
      JSON.parse(
        closeOptOutLead(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          lead,
        ),
      ),
    ).toMatchObject({ status: "completed", closure_id: closed.closure_id });
    expect(snapshot()).toEqual(afterEffects);
    expect(() => applyOptOutLeadEffects(f, f.tokenA, closed.closure_id)).toThrow(
      /event_log_claim_lost/,
    );
    expect(snapshot()).toEqual(afterEffects);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("aplica recusa de marketing elegível sob claim, preserva consentimentos e retoma o lead", () => {
    const f = fixture({ text: "não tenho interesse" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    expect(ingested).toMatchObject({ status: "ingested" });
    const campaignId = randomUUID();
    sql(`update public.conversations
      set metadata = metadata || jsonb_build_object('prospecting_campaign_id', '${campaignId}')
      where id='${ingested.conversation_id}' and organization_id='${f.organizationId}'`);
    const lead = createLeadFixture(f, ingested.contact_id);
    sql(`update public.crm_leads set source='prospecting'
      where id='${lead.leadId}' and organization_id='${f.organizationId}'`);
    lead.expectedUpdatedAt = sql(`select updated_at::text from public.crm_leads
      where id='${lead.leadId}' and organization_id='${f.organizationId}'`).trim();

    const consentSnapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
        'consent', consent,
        'audits', (select count(*) from public.api_audit_log
          where organization_id='${f.organizationId}' and resource_id='${ingested.contact_id}'
            and action='lgpd.consent_changed' and metadata->>'telegram_event_id'='${f.eventId}')
      )::text from public.contacts where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`),
      );
    const before = consentSnapshot();

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    expect(() =>
      applyProspectingRefusal(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
      ),
    ).toThrow(/event_log_claim_lost/);
    expect(consentSnapshot()).toEqual(before);

    expect(
      JSON.parse(
        applyProspectingRefusal(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "applied", campaign_id: campaignId });
    const applied = consentSnapshot();
    expect(applied.consent.marketing).toMatchObject({
      granted: false,
      motivo: "sem_interesse",
      origem: "conversa_de_prospeccao",
    });
    expect(applied.consent.transactional).toEqual(before.consent.transactional);
    expect(applied.consent.profiling).toEqual(before.consent.profiling);
    expect(applied.audits).toBe(1);
    expect(
      sql(`select metadata::text from public.api_audit_log
        where organization_id='${f.organizationId}' and resource_id='${ingested.contact_id}'
          and action='lgpd.consent_changed' and metadata->>'telegram_event_id'='${f.eventId}'`),
    ).not.toContain("não tenho interesse");
    expect(
      JSON.parse(
        applyProspectingRefusal(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "applied", campaign_id: campaignId });
    expect(consentSnapshot()).toEqual(applied);

    const closed = JSON.parse(
      closeProspectingLead(
        f,
        f.tokenB,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        lead,
      ),
    );
    expect(closed).toMatchObject({ status: "closed", effects_completed: false });
    expect(JSON.parse(pendingProspectingClosures(f, f.tokenB))).toMatchObject([
      { closure_id: closed.closure_id, lead_id: lead.leadId },
    ]);
    expect(JSON.parse(applyProspectingLeadEffects(f, f.tokenB, closed.closure_id))).toEqual({
      status: "completed",
    });
    expect(JSON.parse(applyProspectingLeadEffects(f, f.tokenB, closed.closure_id))).toEqual({
      status: "already_completed",
    });
    expect(
      sql(`select count(*) from public.crm_lead_activities
        where organization_id='${f.organizationId}' and lead_id='${lead.leadId}'
          and type='demand_closed' and metadata->>'telegram_event_id'='${f.eventId}'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.api_audit_log
        where organization_id='${f.organizationId}' and resource_id='${lead.leadId}'
          and action='lead.lost' and metadata->>'telegram_event_id'='${f.eventId}'`),
    ).toBe("1");
    expect(
      JSON.parse(
        cancelProspectingFollowups(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "cancelled", count: 0 });
    expect(() => applyProspectingLeadEffects(f, f.tokenA, closed.closure_id)).toThrow(
      /event_log_claim_lost/,
    );
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("não grava consentimento sem marcador da campanha ou sem lead/janela recente", () => {
    const f = fixture({ text: "não tenho interesse" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const before = sql(`select consent::text from public.contacts
      where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`);
    const args = (token: string) =>
      `'${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}', ` +
      `'${ingested.message_id}', '${ingested.contact_id}', '${ingested.conversation_id}'`;

    expect(
      JSON.parse(
        sql(`select public.fn_telegram_prospecting_refusal_claimed(${args(f.tokenA)})::text`),
      ),
    ).toEqual({
      status: "not_applicable",
    });
    sql(`update public.conversations
      set metadata = metadata || jsonb_build_object('prospecting_campaign_id', 123)
      where id='${ingested.conversation_id}' and organization_id='${f.organizationId}'`);
    expect(
      JSON.parse(
        sql(`select public.fn_telegram_prospecting_refusal_claimed(${args(f.tokenA)})::text`),
      ),
    ).toEqual({
      status: "not_applicable",
    });
    sql(`update public.conversations
      set metadata = metadata || jsonb_build_object('prospecting_campaign_id', '${randomUUID()}')
      where id='${ingested.conversation_id}' and organization_id='${f.organizationId}'`);
    expect(
      JSON.parse(
        sql(`select public.fn_telegram_prospecting_refusal_claimed(${args(f.tokenA)})::text`),
      ),
    ).toEqual({
      status: "not_applicable",
    });
    expect(
      sql(`select consent::text from public.contacts
        where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`),
    ).toBe(before);
    expect(
      sql(`select count(*) from public.api_audit_log
        where organization_id='${f.organizationId}' and resource_id='${ingested.contact_id}'
          and action='lgpd.consent_changed' and metadata->>'telegram_event_id'='${f.eventId}'`),
    ).toBe("0");
    expect(settle(f, f.tokenA)).toBe("1");
  });

  it("retoma decisão ignored sob B e não aceita settle obsoleto de A", () => {
    const f = fixture({ chatType: "group" });
    expect(JSON.parse(ignore(f, f.tokenA))).toEqual({
      status: "ignored",
      reason: "telegram_chat_type_unsupported",
    });

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    const beforeStaleAttempt = sql(`select status || ':' || error_message
      from public.webhook_events_log where id='${f.archiveId}'`);
    expect(() => ignore(f, f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(
      sql(`select status || ':' || error_message
      from public.webhook_events_log where id='${f.archiveId}'`),
    ).toBe(beforeStaleAttempt);
    expect(JSON.parse(ignore(f, f.tokenB))).toEqual({
      status: "ignored",
      reason: "telegram_chat_type_unsupported",
    });
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("recusa replay processed se a mensagem gravada não corresponder ao arquivo", () => {
    const f = fixture();
    const original = JSON.parse(ingest(f, f.tokenA));
    sql(`update public.messages set body='conteudo divergente'
      where id='${original.message_id}' and organization_id='${f.organizationId}'`);
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const snapshot = sql(`select
      (select status || ':' || coalesce(error_message,'') from public.webhook_events_log where id='${f.archiveId}')
      || ':' || (select body from public.messages where id='${original.message_id}')`);
    expect(() => ingest(f, f.tokenB)).toThrow(
      /telegram_processed_archive_message_missing_or_mismatched/,
    );
    expect(
      sql(`select
        (select status || ':' || coalesce(error_message,'') from public.webhook_events_log where id='${f.archiveId}')
        || ':' || (select body from public.messages where id='${original.message_id}')`),
    ).toBe(snapshot);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("recusa retry ignored se o motivo terminal arquivado divergir", () => {
    const f = fixture({ chatType: "group" });
    expect(JSON.parse(ignore(f, f.tokenA))).toMatchObject({ status: "ignored" });
    sql(`update public.webhook_events_log set error_message='motivo alterado'
      where id='${f.archiveId}' and organization_id='${f.organizationId}'`);
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const before = sql(`select status || ':' || error_message
      from public.webhook_events_log where id='${f.archiveId}'`);
    expect(() => ignore(f, f.tokenB)).toThrow(/telegram_ignored_archive_reason_mismatch/);
    expect(
      sql(`select status || ':' || error_message
      from public.webhook_events_log where id='${f.archiveId}'`),
    ).toBe(before);
    expect(settle(f, f.tokenB)).toBe("1");
  });
});
