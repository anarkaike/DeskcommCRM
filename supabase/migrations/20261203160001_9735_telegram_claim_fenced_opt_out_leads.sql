-- manifest: Persists a recoverable Telegram STOP lead closure plan and finalizes recurrence, timeline, and audit under the current claim.

begin;

create table if not exists public.telegram_opt_out_lead_closures (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  event_id uuid not null,
  archive_id uuid not null,
  channel_session_id uuid not null,
  message_id uuid not null,
  contact_id uuid not null,
  conversation_id uuid not null,
  lead_id uuid not null,
  from_stage_id uuid not null,
  to_stage_id uuid not null,
  position_in_stage numeric not null,
  lost_reason text not null check (lost_reason = 'opted_out_of_messages'),
  effects_completed boolean not null default false,
  created_at timestamptz not null default now(),
  effects_completed_at timestamptz,
  unique (organization_id, event_id, lead_id)
);

create index if not exists telegram_opt_out_lead_closures_pending_idx
  on public.telegram_opt_out_lead_closures (organization_id, event_id, lead_id)
  where effects_completed is false;

alter table public.telegram_opt_out_lead_closures enable row level security;
revoke all on public.telegram_opt_out_lead_closures from public, anon, authenticated;
revoke all on public.telegram_opt_out_lead_closures from service_role;
grant select on public.telegram_opt_out_lead_closures to service_role;

comment on table public.telegram_opt_out_lead_closures is
  'Minimal per-event receipt for a prepared STOP lead closure. Stores IDs and stage plan only; pending effects are resumed under a later event claim.';

create unique index if not exists crm_lead_activities_telegram_event_close_unique
  on public.crm_lead_activities (
    organization_id,
    lead_id,
    type,
    (metadata ->> 'telegram_event_id')
  )
  where type = 'demand_closed'
    and metadata ? 'telegram_event_id';

create unique index if not exists api_audit_telegram_lead_lost_event_unique
  on public.api_audit_log (
    organization_id,
    resource_type,
    resource_id,
    (metadata ->> 'telegram_event_id')
  )
  where action = 'lead.lost'
    and resource_type = 'crm_lead'
    and metadata ? 'telegram_event_id';

create or replace function public.fn_telegram_opt_out_lead_claimed(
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
  v_event_payload jsonb;
  v_archive_body jsonb;
  v_message_external_id text;
  v_message_metadata jsonb;
  v_lead public.crm_leads;
  v_closure public.telegram_opt_out_lead_closures;
begin
  perform public.fn_event_log_assert_claim(
    p_event_id, p_claim_token, p_organization_id
  );

  select e.payload into v_event_payload
    from public.event_log e
   where e.id = p_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event'
     and e.entity_id = p_archive_id;
  if not found
     or v_event_payload ->> 'provider' is distinct from 'telegram'
     or v_event_payload ->> 'channel_session_id' is distinct from p_channel_session_id::text
     or v_event_payload ->> 'webhook_event_id' is distinct from p_archive_id::text then
    raise exception 'telegram_event_scope_mismatch' using errcode = '23503';
  end if;

  select w.raw_body::jsonb into v_archive_body
    from public.webhook_events_log w
   where w.id = p_archive_id
     and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id
     and w.provider = 'telegram'
     and w.status = 'processed'
     and w.valid_signature is true
     and w.raw_body is not null;
  if not found then
    raise exception 'telegram_archive_not_processed' using errcode = '40001';
  end if;

  select m.external_id, m.metadata into v_message_external_id, v_message_metadata
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id
     and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id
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
     and m.body = v_archive_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_archive_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_archive_body #>> '{message,chat,id}';
  if not found
     or v_message_metadata is null
     or v_archive_body #>> '{message,message_id}' is distinct from split_part(
       v_message_external_id, ':', 4
     ) then
    raise exception 'telegram_opt_out_message_scope_mismatch' using errcode = '23503';
  end if;

  if not exists (
    select 1
      from public.contacts c
      join public.api_audit_log a
        on a.organization_id = c.organization_id
       and a.resource_type = 'contact'
       and a.resource_id = c.id
       and a.action = 'contact.blocked'
       and a.metadata ->> 'telegram_event_id' = p_event_id::text
     where c.organization_id = p_organization_id
       and c.id = p_contact_id
       and c.is_blocked is true
  ) then
    raise exception 'telegram_opt_out_not_applied' using errcode = '23503';
  end if;

  select * into v_closure
    from public.telegram_opt_out_lead_closures r
   where r.organization_id = p_organization_id
     and r.event_id = p_event_id
     and r.lead_id = p_lead_id
     and r.contact_id = p_contact_id;
  if found then
    return jsonb_build_object(
      'status', case when v_closure.effects_completed then 'completed' else 'resume' end,
      'closure_id', v_closure.id,
      'effects_completed', v_closure.effects_completed
    );
  end if;

  select l.* into v_lead
    from public.crm_leads l
   where l.organization_id = p_organization_id
     and l.id = p_lead_id
     and l.contact_id = p_contact_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_lead.status <> 'open' then
    return jsonb_build_object('status', 'not_open');
  end if;
  if v_lead.stage_id is distinct from p_expected_stage_id
     or v_lead.updated_at is distinct from p_expected_updated_at then
    raise exception 'telegram_lead_claimed_plan_stale' using errcode = '40001';
  end if;
  if p_lost_reason is distinct from 'opted_out_of_messages'
     or not exists (
       select 1
         from public.crm_stages s
        where s.organization_id = p_organization_id
          and s.id = p_to_stage_id
          and s.pipeline_id = v_lead.pipeline_id
          and s.is_lost is true
          and s.is_archived is false
     ) then
    raise exception 'telegram_lead_claimed_plan_invalid' using errcode = '23503';
  end if;

  update public.crm_leads
     set stage_id = p_to_stage_id,
         position_in_stage = p_position_in_stage,
         lost_reason = p_lost_reason,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and id = p_lead_id
     and contact_id = p_contact_id
     and status = 'open'
     and stage_id = p_expected_stage_id
     and updated_at = p_expected_updated_at;
  if not found then
    raise exception 'telegram_lead_claimed_plan_stale' using errcode = '40001';
  end if;

  insert into public.telegram_opt_out_lead_closures (
    organization_id,
    event_id,
    archive_id,
    channel_session_id,
    message_id,
    contact_id,
    conversation_id,
    lead_id,
    from_stage_id,
    to_stage_id,
    position_in_stage,
    lost_reason
  ) values (
    p_organization_id,
    p_event_id,
    p_archive_id,
    p_channel_session_id,
    p_message_id,
    p_contact_id,
    p_conversation_id,
    p_lead_id,
    p_expected_stage_id,
    p_to_stage_id,
    p_position_in_stage,
    p_lost_reason
  )
  returning * into v_closure;

  return jsonb_build_object(
    'status', 'closed',
    'closure_id', v_closure.id,
    'effects_completed', false
  );
end;
$$;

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
declare
  v_closure public.telegram_opt_out_lead_closures;
begin
  perform public.fn_event_log_assert_claim(
    p_event_id, p_claim_token, p_organization_id
  );

  select * into v_closure
    from public.telegram_opt_out_lead_closures r
   where r.id = p_closure_id
     and r.organization_id = p_organization_id
     and r.event_id = p_event_id
   for update;
  if not found then
    raise exception 'telegram_lead_closure_not_found' using errcode = '23503';
  end if;
  if v_closure.effects_completed then
    return jsonb_build_object('status', 'already_completed');
  end if;

  -- The canonical lost-lead recurrence behavior is idempotent deactivation.
  update public.recurring_entries
     set is_active = false,
         desativada_pela_perda = true,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and crm_lead_id = v_closure.lead_id
     and is_active is true;

  insert into public.crm_lead_activities (
    organization_id,
    lead_id,
    contact_id,
    source_module,
    source_id,
    type,
    payload,
    metadata,
    actor_kind,
    actor_agent_id,
    performed_by_user_id,
    reason,
    evidence
  ) values (
    p_organization_id,
    v_closure.lead_id,
    v_closure.contact_id,
    'crm',
    v_closure.lead_id,
    'demand_closed',
    jsonb_build_object(
      'conversation_id', v_closure.conversation_id,
      'desfecho', 'lost',
      'from_stage_id', v_closure.from_stage_id,
      'to_stage_id', v_closure.to_stage_id
    ),
    jsonb_build_object('telegram_event_id', p_event_id),
    'system',
    null,
    null,
    'O cliente pediu para não receber mais mensagens',
    null
  )
  on conflict (
    organization_id,
    lead_id,
    type,
    (metadata ->> 'telegram_event_id')
  ) where type = 'demand_closed'
    and metadata ? 'telegram_event_id'
    do nothing;

  insert into public.api_audit_log (
    organization_id,
    action,
    resource_type,
    resource_id,
    request_id,
    metadata
  ) values (
    p_organization_id,
    'lead.lost',
    'crm_lead',
    v_closure.lead_id,
    p_event_id::text,
    jsonb_build_object(
      'actor_type', 'webhook_source',
      'actor_id', 'canal-inbound',
      'from_stage_id', v_closure.from_stage_id,
      'to_stage_id', v_closure.to_stage_id,
      'lost_reason', v_closure.lost_reason,
      'telegram_event_id', p_event_id
    )
  )
  on conflict (
    organization_id,
    resource_type,
    resource_id,
    (metadata ->> 'telegram_event_id')
  ) where action = 'lead.lost'
    and resource_type = 'crm_lead'
    and metadata ? 'telegram_event_id'
    do nothing;

  update public.telegram_opt_out_lead_closures
     set effects_completed = true,
         effects_completed_at = clock_timestamp()
   where id = p_closure_id
     and organization_id = p_organization_id
     and event_id = p_event_id;

  return jsonb_build_object('status', 'completed');
end;
$$;

create or replace function public.fn_telegram_opt_out_lead_closures_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_lead_id uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows jsonb;
begin
  perform public.fn_event_log_assert_claim(
    p_event_id, p_claim_token, p_organization_id
  );

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'closure_id', r.id,
        'lead_id', r.lead_id,
        'contact_id', r.contact_id,
        'conversation_id', r.conversation_id,
        'from_stage_id', r.from_stage_id,
        'to_stage_id', r.to_stage_id,
        'position_in_stage', r.position_in_stage,
        'lost_reason', r.lost_reason,
        'effects_completed', r.effects_completed
      ) order by r.lead_id
    ),
    '[]'::jsonb
  ) into v_rows
    from public.telegram_opt_out_lead_closures r
   where r.organization_id = p_organization_id
     and r.event_id = p_event_id
     and r.effects_completed is false
     and (p_lead_id is null or r.lead_id = p_lead_id);

  return v_rows;
end;
$$;

revoke all on function public.fn_telegram_opt_out_lead_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, numeric, text
) from public, anon, authenticated;
grant execute on function public.fn_telegram_opt_out_lead_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, numeric, text
) to service_role;

revoke all on function public.fn_telegram_opt_out_lead_effects_claimed(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_opt_out_lead_effects_claimed(uuid, uuid, uuid, uuid)
  to service_role;
revoke all on function public.fn_telegram_opt_out_lead_closures_claimed(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_opt_out_lead_closures_claimed(uuid, uuid, uuid, uuid)
  to service_role;

comment on function public.fn_telegram_opt_out_lead_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, timestamptz, uuid, numeric, text
) is
  'Applies a domain-prepared Telegram STOP loss-stage plan under the event claim and persists a minimal event/lead receipt atomically for recovery.';
comment on function public.fn_telegram_opt_out_lead_effects_claimed(uuid, uuid, uuid, uuid) is
  'Resumes recurrence deactivation, lead timeline, and audit atomically under the event claim, then marks the per-event lead receipt complete.';
comment on function public.fn_telegram_opt_out_lead_closures_claimed(uuid, uuid, uuid, uuid) is
  'Lists pending minimal Telegram STOP lead closure receipts under the current event claim for deterministic replay.';

notify pgrst, 'reload schema';

commit;
