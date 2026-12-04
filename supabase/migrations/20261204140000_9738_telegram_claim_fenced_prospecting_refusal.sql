-- manifest: Applies Telegram prospecting refusals under the active event claim and resumes canonical lead/follow-up effects without changing STOP semantics.

create table if not exists public.telegram_prospecting_refusals (
  organization_id uuid not null,
  event_id uuid not null,
  archive_id uuid not null,
  channel_session_id uuid not null,
  message_id uuid not null,
  contact_id uuid not null,
  conversation_id uuid not null,
  campaign_id text not null,
  consent_changed boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (organization_id, event_id)
);

alter table public.telegram_prospecting_refusals enable row level security;
revoke all on public.telegram_prospecting_refusals from public, anon, authenticated, service_role;

comment on table public.telegram_prospecting_refusals is
  'Idempotency receipt for an eligible Telegram marketing refusal. Stores only scoped IDs and campaign, never message text.';

create table if not exists public.telegram_prospecting_refusal_lead_closures (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  event_id uuid not null,
  archive_id uuid not null,
  channel_session_id uuid not null,
  message_id uuid not null,
  contact_id uuid not null,
  conversation_id uuid not null,
  campaign_id text not null,
  lead_id uuid not null,
  from_stage_id uuid not null,
  to_stage_id uuid not null,
  position_in_stage numeric not null,
  lost_reason text not null,
  effects_completed boolean not null default false,
  created_at timestamptz not null default now(),
  effects_completed_at timestamptz,
  unique (organization_id, event_id, lead_id)
);

create index if not exists telegram_prospecting_refusal_lead_pending_idx
  on public.telegram_prospecting_refusal_lead_closures (organization_id, event_id, lead_id)
  where effects_completed is false;

alter table public.telegram_prospecting_refusal_lead_closures enable row level security;
revoke all on public.telegram_prospecting_refusal_lead_closures from public, anon, authenticated, service_role;

comment on table public.telegram_prospecting_refusal_lead_closures is
  'Recoverable Telegram prospecting-refusal lead closure plan, unique per event and lead.';

create or replace function public.fn_telegram_prospecting_refusal_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
  v_body jsonb;
  v_message_external_id text;
  v_message_metadata jsonb;
  v_campaign_id text;
  v_consent jsonb;
  v_marketing jsonb;
  v_new_marketing jsonb;
  v_changed boolean := false;
  v_now timestamptz := clock_timestamp();
  v_receipt public.telegram_prospecting_refusals;
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  select e.payload into v_payload
    from public.event_log e
   where e.id = p_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event'
     and e.entity_id = p_archive_id;
  if not found
     or v_payload ->> 'provider' is distinct from 'telegram'
     or v_payload ->> 'channel_session_id' is distinct from p_channel_session_id::text
     or v_payload ->> 'webhook_event_id' is distinct from p_archive_id::text then
    raise exception 'telegram_prospecting_refusal_event_scope_mismatch' using errcode = '23503';
  end if;

  select w.raw_body::jsonb into v_body
    from public.webhook_events_log w
   where w.id = p_archive_id
     and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id
     and w.provider = 'telegram'
     and w.status = 'processed'
     and w.valid_signature is true
     and w.raw_body is not null;
  if not found then
    raise exception 'telegram_prospecting_refusal_archive_not_processed' using errcode = '40001';
  end if;

  select m.external_id, m.metadata into v_message_external_id, v_message_metadata
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id
     and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id
     and c.channel = 'telegram'
    join public.channel_sessions s
      on s.id = m.channel_session_id
     and s.organization_id = m.organization_id
     and s.provider = 'telegram'
   where m.id = p_message_id
     and m.organization_id = p_organization_id
     and m.conversation_id = p_conversation_id
     and m.channel_session_id = p_channel_session_id
     and m.contact_id = p_contact_id
     and m.direction = 'inbound'
     and m.type = 'text'
     and m.body = v_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_body #>> '{message,chat,id}';
  if not found
     or v_message_metadata is null
     or v_body #>> '{message,message_id}' is distinct from split_part(v_message_external_id, ':', 4) then
    raise exception 'telegram_prospecting_refusal_message_scope_mismatch' using errcode = '23503';
  end if;

  select case
    when jsonb_typeof(c.metadata -> 'prospecting_campaign_id') = 'string'
      then nullif(btrim(c.metadata ->> 'prospecting_campaign_id'), '')
    else null
  end
    into v_campaign_id
    from public.conversations c
   where c.id = p_conversation_id
     and c.organization_id = p_organization_id
     and c.contact_id = p_contact_id
     and c.channel = 'telegram';
  if v_campaign_id is null then
    return jsonb_build_object('status', 'not_applicable');
  end if;

  select * into v_receipt
    from public.telegram_prospecting_refusals r
   where r.organization_id = p_organization_id
     and r.event_id = p_event_id
   for update;
  if found then
    if v_receipt.archive_id is distinct from p_archive_id
       or v_receipt.channel_session_id is distinct from p_channel_session_id
       or v_receipt.message_id is distinct from p_message_id
       or v_receipt.contact_id is distinct from p_contact_id
       or v_receipt.conversation_id is distinct from p_conversation_id
       or v_receipt.campaign_id is distinct from v_campaign_id then
      raise exception 'telegram_prospecting_refusal_receipt_scope_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object('status', 'applied', 'campaign_id', v_receipt.campaign_id);
  end if;

  if not exists (
    select 1 from public.crm_leads l
     where l.organization_id = p_organization_id
       and l.contact_id = p_contact_id
       and l.source = 'prospecting'
       and l.status = 'open'
  ) and not exists (
    select 1 from public.prospecting_candidates pc
     where pc.organization_id = p_organization_id
       and pc.contact_id = p_contact_id
       and pc.status in ('sending', 'sent')
       and pc.attempted_at >= v_now - interval '30 days'
  ) then
    return jsonb_build_object('status', 'not_applicable');
  end if;

  perform public.fn_service_lock(p_organization_id, p_contact_id);
  select c.consent into v_consent
    from public.contacts c
   where c.id = p_contact_id
     and c.organization_id = p_organization_id
     and c.is_anonymized is not true
   for update;
  if not found then
    return jsonb_build_object('status', 'not_applicable');
  end if;

  v_consent := coalesce(v_consent, '{}'::jsonb);
  v_marketing := v_consent -> 'marketing';
  if coalesce(v_marketing ->> 'granted' = 'false', false)
     or coalesce(nullif(v_marketing ->> 'declined_at', '') is not null, false) then
    if v_marketing ->> 'motivo' is distinct from 'sem_interesse' then
      return jsonb_build_object('status', 'not_applicable');
    end if;
  else
    v_new_marketing := jsonb_build_object(
      'granted', false,
      'declined_at', v_now,
      'motivo', 'sem_interesse',
      'origem', 'conversa_de_prospeccao',
      'anterior', case when jsonb_typeof(v_marketing) = 'object' then v_marketing else 'null'::jsonb end
    );
    update public.contacts
       set consent = v_consent || jsonb_build_object('marketing', v_new_marketing)
     where id = p_contact_id
       and organization_id = p_organization_id;
    v_changed := true;

    insert into public.api_audit_log (
      organization_id, action, resource_type, resource_id, request_id, metadata
    ) values (
      p_organization_id,
      'lgpd.consent_changed',
      'contact',
      p_contact_id,
      p_event_id::text,
      jsonb_build_object(
        'contact_id', p_contact_id,
        'finalidade', 'marketing',
        'consentimento', 'recusado',
        'motivo', 'sem_interesse',
        'origem', 'conversa_de_prospeccao',
        'conversation_id', p_conversation_id,
        'prospecting_campaign_id', v_campaign_id,
        'telegram_event_id', p_event_id
      )
    );
  end if;

  insert into public.telegram_prospecting_refusals (
    organization_id, event_id, archive_id, channel_session_id, message_id,
    contact_id, conversation_id, campaign_id, consent_changed
  ) values (
    p_organization_id, p_event_id, p_archive_id, p_channel_session_id, p_message_id,
    p_contact_id, p_conversation_id, v_campaign_id, v_changed
  );

  return jsonb_build_object('status', 'applied', 'campaign_id', v_campaign_id);
end;
$$;

revoke all on function public.fn_telegram_prospecting_refusal_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_prospecting_refusal_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid)
  to service_role;

create or replace function public.fn_telegram_claimed_lead_closure_effects(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_lead_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_from_stage_id uuid,
  p_to_stage_id uuid,
  p_lost_reason text,
  p_timeline_reason text,
  p_activity_extra jsonb,
  p_audit_extra jsonb
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  update public.recurring_entries
     set is_active = false,
         desativada_pela_perda = true,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and crm_lead_id = p_lead_id
     and is_active is true;

  insert into public.crm_lead_activities (
    organization_id, lead_id, contact_id, source_module, source_id, type,
    payload, metadata, actor_kind, actor_agent_id, performed_by_user_id, reason, evidence
  ) values (
    p_organization_id,
    p_lead_id,
    p_contact_id,
    'crm',
    p_lead_id,
    'demand_closed',
    jsonb_build_object(
      'conversation_id', p_conversation_id,
      'desfecho', 'lost',
      'from_stage_id', p_from_stage_id,
      'to_stage_id', p_to_stage_id
    ) || coalesce(p_activity_extra, '{}'::jsonb),
    jsonb_build_object('telegram_event_id', p_event_id),
    'system', null, null, p_timeline_reason, null
  ) on conflict (
    organization_id, lead_id, type, (metadata ->> 'telegram_event_id')
  ) where type = 'demand_closed'
    and metadata ? 'telegram_event_id' do nothing;

  insert into public.api_audit_log (
    organization_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    p_organization_id,
    'lead.lost',
    'crm_lead',
    p_lead_id,
    p_event_id::text,
    jsonb_build_object(
      'actor_type', 'webhook_source',
      'actor_id', 'canal-inbound',
      'from_stage_id', p_from_stage_id,
      'to_stage_id', p_to_stage_id,
      'lost_reason', p_lost_reason,
      'telegram_event_id', p_event_id
    ) || coalesce(p_audit_extra, '{}'::jsonb)
  ) on conflict (
    organization_id, resource_type, resource_id, (metadata ->> 'telegram_event_id')
  ) where action = 'lead.lost'
    and resource_type = 'crm_lead'
    and metadata ? 'telegram_event_id' do nothing;
end;
$$;

revoke all on function public.fn_telegram_claimed_lead_closure_effects(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, text, jsonb, jsonb)
  from public, anon, authenticated, service_role;

create or replace function public.fn_telegram_opt_out_lead_effects_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_closure_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_closure public.telegram_opt_out_lead_closures;
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);
  select * into v_closure from public.telegram_opt_out_lead_closures r
   where r.id = p_closure_id and r.organization_id = p_organization_id and r.event_id = p_event_id
   for update;
  if not found then raise exception 'telegram_lead_closure_not_found' using errcode = '23503'; end if;
  if v_closure.effects_completed then return jsonb_build_object('status', 'already_completed'); end if;

  perform public.fn_telegram_claimed_lead_closure_effects(
    p_event_id, p_claim_token, p_organization_id, v_closure.lead_id,
    v_closure.contact_id, v_closure.conversation_id, v_closure.from_stage_id,
    v_closure.to_stage_id, v_closure.lost_reason,
    'O cliente pediu para não receber mais mensagens', '{}'::jsonb, '{}'::jsonb
  );
  update public.telegram_opt_out_lead_closures
     set effects_completed = true, effects_completed_at = clock_timestamp()
   where id = p_closure_id and organization_id = p_organization_id and event_id = p_event_id;
  return jsonb_build_object('status', 'completed');
end;
$$;

revoke all on function public.fn_telegram_opt_out_lead_effects_claimed(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_opt_out_lead_effects_claimed(uuid, uuid, uuid, uuid)
  to service_role;

create or replace function public.fn_telegram_prospecting_refusal_lead_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_lead_id uuid,
  p_expected_stage_id uuid,
  p_expected_updated_at timestamptz,
  p_to_stage_id uuid,
  p_position_in_stage numeric,
  p_lost_reason text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_receipt public.telegram_prospecting_refusals;
  v_lead public.crm_leads;
  v_closure public.telegram_prospecting_refusal_lead_closures;
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);
  select * into v_receipt from public.telegram_prospecting_refusals r
   where r.organization_id = p_organization_id and r.event_id = p_event_id
     and r.archive_id = p_archive_id and r.channel_session_id = p_channel_session_id
     and r.message_id = p_message_id and r.contact_id = p_contact_id
     and r.conversation_id = p_conversation_id
   for update;
  if not found then raise exception 'telegram_prospecting_refusal_receipt_not_found' using errcode = '23503'; end if;

  select * into v_closure from public.telegram_prospecting_refusal_lead_closures r
   where r.organization_id = p_organization_id and r.event_id = p_event_id
     and r.lead_id = p_lead_id and r.contact_id = p_contact_id
     and r.conversation_id = p_conversation_id;
  if found then
    return jsonb_build_object('status', case when v_closure.effects_completed then 'completed' else 'resume' end,
      'closure_id', v_closure.id, 'effects_completed', v_closure.effects_completed);
  end if;

  select * into v_lead from public.crm_leads l
   where l.organization_id = p_organization_id and l.id = p_lead_id
     and l.contact_id = p_contact_id and l.source = 'prospecting'
   for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_lead.status <> 'open' then return jsonb_build_object('status', 'not_open'); end if;
  if v_lead.stage_id is distinct from p_expected_stage_id
     or v_lead.updated_at is distinct from p_expected_updated_at then
    raise exception 'telegram_prospecting_refusal_lead_plan_stale' using errcode = '40001';
  end if;
  if nullif(btrim(p_lost_reason), '') is null
     or not exists (
       select 1 from public.crm_stages s
        where s.organization_id = p_organization_id and s.id = p_to_stage_id
          and s.pipeline_id = v_lead.pipeline_id and s.is_lost is true and s.is_archived is false
     ) then
    raise exception 'telegram_prospecting_refusal_lead_plan_invalid' using errcode = '23503';
  end if;

  update public.crm_leads
     set stage_id = p_to_stage_id,
         position_in_stage = p_position_in_stage,
         lost_reason = p_lost_reason,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id and id = p_lead_id
     and contact_id = p_contact_id and source = 'prospecting'
     and status = 'open' and stage_id = p_expected_stage_id
     and updated_at = p_expected_updated_at;
  if not found then raise exception 'telegram_prospecting_refusal_lead_plan_stale' using errcode = '40001'; end if;

  insert into public.telegram_prospecting_refusal_lead_closures (
    organization_id, event_id, archive_id, channel_session_id, message_id,
    contact_id, conversation_id, campaign_id, lead_id, from_stage_id,
    to_stage_id, position_in_stage, lost_reason
  ) values (
    p_organization_id, p_event_id, p_archive_id, p_channel_session_id, p_message_id,
    p_contact_id, p_conversation_id, v_receipt.campaign_id, p_lead_id,
    p_expected_stage_id, p_to_stage_id, p_position_in_stage, p_lost_reason
  ) returning * into v_closure;
  return jsonb_build_object('status', 'closed', 'closure_id', v_closure.id, 'effects_completed', false);
end;
$$;

revoke all on function public.fn_telegram_prospecting_refusal_lead_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, numeric, text)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_prospecting_refusal_lead_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, numeric, text)
  to service_role;

create or replace function public.fn_telegram_prospecting_refusal_lead_effects_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_closure_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_closure public.telegram_prospecting_refusal_lead_closures;
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);
  select * into v_closure from public.telegram_prospecting_refusal_lead_closures r
   where r.id = p_closure_id and r.organization_id = p_organization_id and r.event_id = p_event_id
   for update;
  if not found then raise exception 'telegram_prospecting_refusal_closure_not_found' using errcode = '23503'; end if;
  if v_closure.effects_completed then return jsonb_build_object('status', 'already_completed'); end if;

  perform public.fn_telegram_claimed_lead_closure_effects(
    p_event_id, p_claim_token, p_organization_id, v_closure.lead_id,
    v_closure.contact_id, v_closure.conversation_id, v_closure.from_stage_id,
    v_closure.to_stage_id, v_closure.lost_reason,
    'O cliente disse que não tem interesse',
    jsonb_build_object('motivo', 'sem_interesse', 'origem', 'conversa_de_prospeccao',
      'conversation_id', v_closure.conversation_id,
      'prospecting_campaign_id', v_closure.campaign_id),
    jsonb_build_object('motivo', 'sem_interesse', 'origem', 'conversa_de_prospeccao',
      'conversation_id', v_closure.conversation_id,
      'prospecting_campaign_id', v_closure.campaign_id)
  );
  update public.telegram_prospecting_refusal_lead_closures
     set effects_completed = true, effects_completed_at = clock_timestamp()
   where id = p_closure_id and organization_id = p_organization_id and event_id = p_event_id;
  return jsonb_build_object('status', 'completed');
end;
$$;

revoke all on function public.fn_telegram_prospecting_refusal_lead_effects_claimed(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_prospecting_refusal_lead_effects_claimed(uuid, uuid, uuid, uuid)
  to service_role;

create or replace function public.fn_telegram_prospecting_refusal_lead_closures_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_lead_id uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);
  if not exists (select 1 from public.telegram_prospecting_refusals r
    where r.organization_id = p_organization_id and r.event_id = p_event_id) then
    raise exception 'telegram_prospecting_refusal_receipt_not_found' using errcode = '23503';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'closure_id', r.id, 'lead_id', r.lead_id, 'lost_reason', r.lost_reason,
      'effects_completed', r.effects_completed) order by r.lead_id)
      from public.telegram_prospecting_refusal_lead_closures r
     where r.organization_id = p_organization_id and r.event_id = p_event_id
       and r.effects_completed is false and (p_lead_id is null or r.lead_id = p_lead_id)
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.fn_telegram_prospecting_refusal_lead_closures_claimed(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_prospecting_refusal_lead_closures_claimed(uuid, uuid, uuid, uuid)
  to service_role;

create or replace function public.fn_telegram_prospecting_refusal_followups_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_receipt public.telegram_prospecting_refusals;
  v_enrollment record;
  v_count integer := 0;
  v_now timestamptz := clock_timestamp();
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);
  select * into v_receipt from public.telegram_prospecting_refusals r
   where r.organization_id = p_organization_id and r.event_id = p_event_id
     and r.archive_id = p_archive_id and r.channel_session_id = p_channel_session_id
     and r.message_id = p_message_id and r.contact_id = p_contact_id
     and r.conversation_id = p_conversation_id
   for update;
  if not found then raise exception 'telegram_prospecting_refusal_receipt_not_found' using errcode = '23503'; end if;

  for v_enrollment in
    select e.id, e.status, e.current_node_id
      from public.followup_enrollments e
      join public.conversations c
        on c.id = e.conversation_id
       and c.organization_id = e.organization_id
       and c.contact_id = p_contact_id
     where e.organization_id = p_organization_id
       and e.contact_id = p_contact_id
       and e.conversation_id is not null
       and e.status in ('active', 'waiting_reply', 'paused_handoff', 'dormente', 'coletando', 'paused_manual')
       and (e.conversation_id = p_conversation_id
         or (jsonb_typeof(c.metadata -> 'prospecting_campaign_id') = 'string'
           and btrim(c.metadata ->> 'prospecting_campaign_id') <> ''))
     for update of e
  loop
    update public.followup_enrollments
       set status = 'cancelled',
           outcome = 'opted_out',
           cancel_reason = 'sem_interesse',
           next_eval_at = null,
           claimed_until = null,
           completed_at = v_now,
           updated_at = v_now
     where organization_id = p_organization_id
       and id = v_enrollment.id
       and status in ('active', 'waiting_reply', 'paused_handoff', 'dormente', 'coletando', 'paused_manual');
    if found then
      insert into public.followup_enrollment_events (
        organization_id, enrollment_id, node_id, event_type, payload, idempotency_key
      ) values (
        p_organization_id, v_enrollment.id, v_enrollment.current_node_id,
        'cancelled_sem_interesse',
        jsonb_build_object('reason', 'sem_interesse', 'previous_status', v_enrollment.status,
          'telegram_event_id', p_event_id),
        'telegram:sem-interesse:' || p_event_id::text || ':' || v_enrollment.id::text
      ) on conflict (enrollment_id, idempotency_key) do nothing;
      v_count := v_count + 1;
    end if;
  end loop;
  return jsonb_build_object('status', 'cancelled', 'count', v_count);
end;
$$;

revoke all on function public.fn_telegram_prospecting_refusal_followups_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_prospecting_refusal_followups_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid)
  to service_role;

comment on function public.fn_telegram_prospecting_refusal_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid) is
  'Applies an eligible Telegram prospecting marketing refusal under the current event claim, preserving other consent purposes.';

notify pgrst, 'reload schema';
