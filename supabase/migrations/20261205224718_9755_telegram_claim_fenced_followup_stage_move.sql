-- manifest: Shared transactional stage writer for generic and claimed Telegram follow-up moves, with ordered durable finance intents for terminal transitions.

create table if not exists public.crm_lead_stage_finance_intents (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  lead_id uuid not null references public.crm_leads(id) on delete cascade,
  transition_key text not null,
  request_id text not null,
  pipeline_id uuid,
  from_stage_id uuid not null,
  to_stage_id uuid not null,
  destination_is_won boolean not null,
  destination_is_lost boolean not null,
  recurring_value_cents bigint,
  recurring_months integer,
  lead_created_at timestamptz,
  owner_user_id uuid,
  service_origin text not null,
  status text not null default 'pending'
    check (status in ('pending', 'running', 'done', 'dead')),
  attempts smallint not null default 0 check (attempts >= 0),
  run_after timestamptz not null default now(),
  locked_by uuid,
  locked_at timestamptz,
  claim_token uuid,
  last_error text,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint crm_lead_stage_finance_intents_terminal_ck
    check (destination_is_won or destination_is_lost),
  constraint crm_lead_stage_finance_intents_claim_ck
    check (
      (status = 'running' and locked_by is not null and locked_at is not null and claim_token is not null)
      or (status <> 'running' and locked_by is null and locked_at is null and claim_token is null)
    )
);

create unique index if not exists crm_lead_stage_finance_intents_transition_uidx
  on public.crm_lead_stage_finance_intents (organization_id, transition_key);
create index if not exists crm_lead_stage_finance_intents_pending_idx
  on public.crm_lead_stage_finance_intents (run_after, created_at, id)
  where status = 'pending';

alter table public.crm_lead_stage_finance_intents enable row level security;
revoke all on public.crm_lead_stage_finance_intents from public, anon, authenticated;
grant select, insert, update, delete on public.crm_lead_stage_finance_intents to service_role;

create or replace function public.fn_claim_crm_lead_stage_finance_intents(
  p_worker_id uuid,
  p_limit integer default 10
) returns setof public.crm_lead_stage_finance_intents
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.crm_lead_stage_finance_intents%rowtype;
begin
  if p_worker_id is null or p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'lead_stage_finance_claim_input_invalid' using errcode = '22023';
  end if;

  for v_row in
    select i.*
      from public.crm_lead_stage_finance_intents i
     where ((i.status = 'pending' and i.run_after <= now())
        or (i.status = 'running' and i.locked_at < now() - interval '2 minutes'))
       and not exists (
         select 1 from public.crm_lead_stage_finance_intents older
          where older.organization_id = i.organization_id
            and older.lead_id = i.lead_id
            and older.id <> i.id
            and older.status in ('pending', 'running')
            and (older.created_at, older.id) < (i.created_at, i.id)
       )
     order by i.created_at, i.id
     limit p_limit
     for update of i skip locked
  loop
    update public.crm_lead_stage_finance_intents
       set status = 'running', attempts = attempts + 1,
           locked_by = p_worker_id, locked_at = now(),
           claim_token = gen_random_uuid(), last_error = null
     where id = v_row.id
     returning * into v_row;
    return next v_row;
  end loop;
end;
$$;

create or replace function public.fn_finish_crm_lead_stage_finance_intent(
  p_intent_id uuid,
  p_claim_token uuid
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  update public.crm_lead_stage_finance_intents
     set status = 'done', completed_at = now(), locked_by = null,
         locked_at = null, claim_token = null, last_error = null
   where id = p_intent_id and status = 'running' and claim_token = p_claim_token;
  get diagnostics v_rows = row_count;
  return v_rows = 1;
end;
$$;

create or replace function public.fn_retry_crm_lead_stage_finance_intent(
  p_intent_id uuid,
  p_claim_token uuid,
  p_error text
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
  v_status text;
begin
  update public.crm_lead_stage_finance_intents
     set status = case when attempts >= 8 then 'dead' else 'pending' end,
         run_after = now() + make_interval(secs => least(3600, 15 * power(2, least(attempts, 8))::integer)),
         locked_by = null, locked_at = null, claim_token = null,
         last_error = left(coalesce(p_error, 'unknown'), 500)
   where id = p_intent_id and status = 'running' and claim_token = p_claim_token
   returning status into v_status;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then return 'claim_lost'; end if;
  return v_status;
end;
$$;

revoke all on function public.fn_claim_crm_lead_stage_finance_intents(uuid, integer) from public, anon, authenticated;
grant execute on function public.fn_claim_crm_lead_stage_finance_intents(uuid, integer) to service_role;
revoke all on function public.fn_finish_crm_lead_stage_finance_intent(uuid, uuid) from public, anon, authenticated;
grant execute on function public.fn_finish_crm_lead_stage_finance_intent(uuid, uuid) to service_role;
revoke all on function public.fn_retry_crm_lead_stage_finance_intent(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.fn_retry_crm_lead_stage_finance_intent(uuid, uuid, text) to service_role;

create or replace function public.fn_crm_lead_stage_transition_write(
  p_organization_id uuid,
  p_lead_id uuid,
  p_expected_updated_at timestamptz,
  p_from_stage_id uuid,
  p_to_stage_id uuid,
  p_position_in_stage numeric,
  p_lost_reason text,
  p_won_reason text,
  p_service_origin text,
  p_request_id text,
  p_actor_metadata jsonb,
  p_activity jsonb,
  p_event_id uuid default null,
  p_claim_token uuid default null
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_lead public.crm_leads%rowtype;
  v_from public.crm_stages%rowtype;
  v_to public.crm_stages%rowtype;
  v_event_id uuid;
  v_activity_error text;
  v_event_error text;
  v_headers jsonb;
  v_transition_key text;
begin
  if p_organization_id is null or p_lead_id is null
     or p_expected_updated_at is null or p_from_stage_id is null
     or p_to_stage_id is null or p_position_in_stage is null
     or p_request_id is null or p_actor_metadata is null
     or p_activity is null
     or ((p_event_id is null) <> (p_claim_token is null)) then
    raise exception 'lead_stage_transition_input_invalid' using errcode = '22023';
  end if;

  if p_event_id is not null then
    -- Called only by the service-role Telegram wrapper. The claim row remains
    -- locked until the outer wrapper commits the lead, event, activity, and
    -- follow-up receipt together.
    perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);
  end if;

  select l.* into v_lead
    from public.crm_leads l
   where l.id = p_lead_id
     and l.organization_id = p_organization_id
     and l.stage_id = p_from_stage_id
     and l.updated_at = p_expected_updated_at
   for update;
  if not found then
    raise exception 'lead_stage_changed_concurrent' using errcode = 'PT409';
  end if;

  select s.* into v_from
    from public.crm_stages s
   where s.id = p_from_stage_id
     and s.organization_id = p_organization_id
     and s.pipeline_id = v_lead.pipeline_id
     and s.is_archived is not true;
  if not found then
    raise exception 'stage_not_found' using errcode = '23503';
  end if;

  select s.* into v_to
    from public.crm_stages s
   where s.id = p_to_stage_id
     and s.organization_id = p_organization_id
     and s.pipeline_id = v_lead.pipeline_id
     and s.is_archived is not true;
  if not found then
    raise exception 'stage_pipeline_mismatch' using errcode = '23503';
  end if;

  if coalesce(p_actor_metadata ->> 'actor_operation_mode', '') = 'assisted' then
    begin
      v_headers := coalesce(nullif(current_setting('request.headers', true), '')::jsonb, '{}'::jsonb);
    exception when others then
      v_headers := '{}'::jsonb;
    end;
    perform set_config(
      'request.headers',
      jsonb_set(v_headers, '{x-actor-operation-mode}', '"assisted"'::jsonb, true)::text,
      true
    );
  end if;

  if p_lost_reason is null then
    update public.crm_leads
       set stage_id = p_to_stage_id,
           position_in_stage = p_position_in_stage,
           updated_at = clock_timestamp(),
           won_reason = coalesce(nullif(btrim(p_won_reason), ''), won_reason)
     where id = p_lead_id
       and organization_id = p_organization_id
       and stage_id = p_from_stage_id
       and updated_at = p_expected_updated_at
    returning * into v_lead;
  else
    update public.crm_leads
       set stage_id = p_to_stage_id,
           position_in_stage = p_position_in_stage,
           lost_reason = p_lost_reason,
           updated_at = clock_timestamp(),
           won_reason = coalesce(nullif(btrim(p_won_reason), ''), won_reason)
     where id = p_lead_id
       and organization_id = p_organization_id
       and stage_id = p_from_stage_id
       and updated_at = p_expected_updated_at
    returning * into v_lead;
  end if;
  if not found then
    raise exception 'lead_stage_changed_concurrent' using errcode = 'PT409';
  end if;

  if p_from_stage_id <> p_to_stage_id and (v_to.is_won or v_to.is_lost) then
    v_transition_key := coalesce('event:' || p_event_id::text, 'request:' || p_request_id);
    insert into public.crm_lead_stage_finance_intents (
      organization_id, lead_id, transition_key, request_id, pipeline_id,
      from_stage_id, to_stage_id, destination_is_won, destination_is_lost,
      recurring_value_cents, recurring_months, lead_created_at, owner_user_id,
      service_origin
    ) values (
      p_organization_id, p_lead_id, v_transition_key, p_request_id, v_lead.pipeline_id,
      p_from_stage_id, p_to_stage_id, v_to.is_won, v_to.is_lost,
      v_lead.recurring_value_cents, v_lead.recurring_months, v_lead.created_at,
      v_lead.owner_user_id, p_service_origin
    ) on conflict (organization_id, transition_key) do nothing;
  end if;

  begin
    v_event_id := public.emit_event(
      'lead.stage_changed', 'crm_lead', p_lead_id,
      jsonb_build_object(
        'service_origin', p_service_origin,
        'pipeline_id', v_lead.pipeline_id,
        'from_stage_id', p_from_stage_id,
        'to_stage_id', p_to_stage_id,
        'position_in_stage', p_position_in_stage,
        'status', v_lead.status,
        'finance_snapshot_version', 1,
        'recurring_value_cents', v_lead.recurring_value_cents,
        'recurring_months', v_lead.recurring_months,
        'created_at', v_lead.created_at,
        'owner_user_id', v_lead.owner_user_id,
        'destination_is_won', v_to.is_won,
        'destination_is_lost', v_to.is_lost
      ),
      jsonb_build_object('request_id', p_request_id) || p_actor_metadata,
      p_organization_id
    );
  exception when others then
    if p_event_id is not null then raise; end if;
    get stacked diagnostics v_event_error = message_text;
  end;

  if p_activity ->> 'organization_id' is distinct from p_organization_id::text
     or p_activity ->> 'lead_id' is distinct from p_lead_id::text
     or p_activity ->> 'type' is distinct from 'stage_changed' then
    raise exception 'lead_stage_transition_activity_invalid' using errcode = '22023';
  end if;

  begin
    insert into public.crm_lead_activities (
      organization_id, lead_id, contact_id, source_module, source_id,
      type, actor_kind, actor_agent_id, performed_by_user_id, reason,
      evidence, payload, metadata
    ) values (
      p_organization_id, p_lead_id,
      nullif(p_activity ->> 'contact_id', '')::uuid,
      p_activity ->> 'source_module',
      nullif(p_activity ->> 'source_id', '')::uuid,
      'stage_changed', p_activity ->> 'actor_kind',
      nullif(p_activity ->> 'actor_agent_id', '')::uuid,
      nullif(p_activity ->> 'performed_by_user_id', '')::uuid,
      p_activity ->> 'reason',
      p_activity -> 'evidence',
      coalesce(p_activity -> 'payload', '{}'::jsonb),
      coalesce(p_activity -> 'metadata', '{}'::jsonb)
    );
  exception when others then
    if p_event_id is not null then raise; end if;
    get stacked diagnostics v_activity_error = message_text;
  end;

  select l.* into v_lead
    from public.crm_leads l
   where l.id = p_lead_id and l.organization_id = p_organization_id;

  return jsonb_build_object(
    'lead', to_jsonb(v_lead),
    'stage_event_id', v_event_id,
    'event_error', v_event_error,
    'activity_error', v_activity_error
  );
end;
$$;

revoke all on function public.fn_crm_lead_stage_transition_write(
  uuid, uuid, timestamptz, uuid, uuid, numeric, text, text, text, text, jsonb, jsonb, uuid, uuid
) from public, anon, authenticated;
grant execute on function public.fn_crm_lead_stage_transition_write(
  uuid, uuid, timestamptz, uuid, uuid, numeric, text, text, text, text, jsonb, jsonb, uuid, uuid
) to service_role;

create or replace function public.fn_telegram_followup_move_stage_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_from_stage_id uuid,
  p_to_stage_id uuid,
  p_enrollment_id uuid,
  p_revision bigint,
  p_idempotency_key text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_body jsonb;
  v_message public.messages%rowtype;
  v_enrollment public.followup_enrollments%rowtype;
  v_existing public.followup_enrollment_events%rowtype;
  v_lead public.crm_leads%rowtype;
  v_failure public.followup_enrollment_events%rowtype;
  v_from public.crm_stages%rowtype;
  v_to public.crm_stages%rowtype;
  v_pipeline_settings jsonb;
  v_won_reason text;
  v_won_reason_allowed boolean;
  v_position numeric;
  v_stage_event_id uuid;
  v_transition jsonb;
  v_reason text;
begin
  if p_event_id is null or p_claim_token is null or p_organization_id is null
     or p_archive_id is null or p_channel_session_id is null
     or p_message_id is null or p_contact_id is null or p_conversation_id is null
     or p_from_stage_id is null
     or p_to_stage_id is null or p_enrollment_id is null or p_revision is null
     or p_revision < 1 or p_idempotency_key is distinct from
       ('reactivity:' || p_event_id::text || ':' || p_enrollment_id::text || ':move_to_stage') then
    raise exception 'telegram_followup_stage_move_input_invalid' using errcode = '22023';
  end if;

  -- Row lock held through the lead mutation, receipt, event, timeline and audit.
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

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
    raise exception 'telegram_followup_stage_move_event_scope_mismatch' using errcode = '23503';
  end if;

  select w.raw_body::jsonb into v_body
    from public.webhook_events_log w
   where w.id = p_archive_id
     and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id
     and w.provider = 'telegram'
     and w.status = 'processed'
     and w.valid_signature is true
     and w.raw_body is not null
   for share;
  if not found
     or jsonb_typeof(v_body) is distinct from 'object'
     or v_body #>> '{message,chat,type}' is distinct from 'private'
     or v_body #> '{message,from,is_bot}' = 'true'::jsonb then
    raise exception 'telegram_followup_stage_move_archive_invalid' using errcode = '23503';
  end if;

  select m.* into v_message
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id and c.channel = 'telegram'
    join public.channel_sessions s
      on s.id = m.channel_session_id and s.organization_id = m.organization_id
     and s.provider = 'telegram'
   where m.id = p_message_id and m.organization_id = p_organization_id
     and m.conversation_id = p_conversation_id and m.channel_session_id = p_channel_session_id
     and m.contact_id = p_contact_id and m.direction = 'inbound' and m.type = 'text'
     and m.body = v_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_body #>> '{message,chat,id}'
     and m.external_id = 'tg:' || s.telegram_bot_id || ':'
       || (v_body #>> '{message,chat,id}') || ':' || (v_body #>> '{message,message_id}')
   for update of m;
  if not found then
    raise exception 'telegram_followup_stage_move_message_invalid' using errcode = '23503';
  end if;

  select fe.* into v_existing
    from public.followup_enrollment_events fe
   where fe.organization_id = p_organization_id
     and fe.enrollment_id = p_enrollment_id
     and fe.idempotency_key = p_idempotency_key
   for update;
  if found then
    if v_existing.event_type is distinct from 'move_to_stage_on_reply'
       or v_existing.payload ->> 'from_stage_id' is distinct from p_from_stage_id::text
       or v_existing.payload ->> 'to_stage_id' is distinct from p_to_stage_id::text then
      raise exception 'telegram_followup_stage_move_replay_conflict' using errcode = 'PT409';
    end if;
    return jsonb_build_object(
      'status', 'already_applied',
      'lead_id', v_existing.payload ->> 'lead_id',
      'stage_event_id', v_existing.payload ->> 'stage_event_id'
    );
  end if;

  select fe.* into v_failure
    from public.followup_enrollment_events fe
   where fe.organization_id = p_organization_id
     and fe.enrollment_id = p_enrollment_id
     and fe.idempotency_key = p_idempotency_key || ':falha'
   for update;
  if found then
    if v_failure.event_type is distinct from 'move_to_stage_on_reply_failed'
       or v_failure.payload ->> 'de_stage_id' is distinct from p_from_stage_id::text
       or v_failure.payload ->> 'para_stage_id' is distinct from p_to_stage_id::text then
      raise exception 'telegram_followup_stage_move_failure_replay_conflict' using errcode = 'PT409';
    end if;
    return jsonb_build_object(
      'status', 'rejected',
      'reason', v_failure.payload ->> 'motivo'
    );
  end if;

  select e.* into v_enrollment
    from public.followup_enrollments e
   where e.id = p_enrollment_id
     and e.organization_id = p_organization_id
     and e.contact_id = p_contact_id
     and e.conversation_id = p_conversation_id
   for update;
  if not found or v_enrollment.revision is distinct from p_revision
     or v_enrollment.status not in ('active', 'waiting_reply') then
    raise exception 'telegram_followup_stage_move_enrollment_stale' using errcode = 'PT409';
  end if;

  select l.* into v_lead
    from public.crm_leads l
   where l.organization_id = p_organization_id
     and l.contact_id = p_contact_id
     and l.stage_id = p_from_stage_id
     and l.status = 'open'
   order by l.created_at desc, l.id
   limit 1
   for update;
  if not found then
    -- The selected card may have left the source stage between enrollment and
    -- this reply. Record the terminal refusal inside this same claim so replay
    -- cannot create a second receipt or move a different card.
    insert into public.followup_enrollment_events (
      organization_id, enrollment_id, node_id, event_type, payload, idempotency_key
    ) values (
      p_organization_id, p_enrollment_id, v_enrollment.current_node_id,
      'move_to_stage_on_reply_failed',
      jsonb_build_object(
        'de_stage_id', p_from_stage_id,
        'para_stage_id', p_to_stage_id,
        'motivo', 'sem_negocio_na_etapa'
      ),
      p_idempotency_key || ':falha'
    );
    return jsonb_build_object('status', 'rejected', 'reason', 'sem_negocio_na_etapa');
  end if;

  select s.* into v_from
    from public.crm_stages s
   where s.id = p_from_stage_id
     and s.organization_id = p_organization_id
     and s.pipeline_id = v_lead.pipeline_id
     and s.is_archived is not true;
  if not found then
    raise exception 'stage_not_found' using errcode = '23503';
  end if;

  select s.* into v_to
    from public.crm_stages s
   where s.id = p_to_stage_id
     and s.organization_id = p_organization_id
     and s.pipeline_id = v_lead.pipeline_id
     and s.is_archived is not true;
  if not found then
    raise exception 'stage_pipeline_mismatch' using errcode = '23503';
  end if;

  select p.settings into v_pipeline_settings
    from public.crm_pipelines p
   where p.id = v_lead.pipeline_id
     and p.organization_id = p_organization_id;

  -- Follow-up stage movement has no user-supplied reason. Preserve the same
  -- per-pipeline win-reason policy as moveLeadHandler; recurring value is not
  -- a proxy for a business reason.
  v_won_reason := nullif(btrim(v_lead.won_reason), '');
  if v_to.is_won and coalesce(jsonb_typeof(v_pipeline_settings -> 'won_reasons'), '') = 'array'
     and jsonb_array_length(v_pipeline_settings -> 'won_reasons') > 0
     and v_won_reason is not null then
    select exists (
      select 1
        from jsonb_array_elements(v_pipeline_settings -> 'won_reasons') as item(value)
       where jsonb_typeof(item.value) = 'string'
         and item.value #>> '{}' = v_won_reason
    ) into v_won_reason_allowed;
    if not v_won_reason_allowed then
      raise exception 'won_reason_invalid' using errcode = '23514';
    end if;
  end if;
  if v_to.is_won
     and coalesce((v_pipeline_settings ->> 'won_reason_required')::boolean, false)
     and v_won_reason is null then
    raise exception 'won_reason_required' using errcode = '23514';
  end if;

  -- The existing lost-reason trigger enforces requiredness and vocabulary.
  if v_to.is_lost and coalesce(v_lead.lost_reason, '') = '' then
    raise exception 'lost_reason_required' using errcode = '23514';
  end if;

  select coalesce(min(l.position_in_stage) - 1000, 1000)
    into v_position
    from public.crm_leads l
   where l.organization_id = p_organization_id
     and l.stage_id = p_to_stage_id
     and l.status = 'open'
     and l.id <> v_lead.id;

  v_reason := 'Movido de ' || v_from.name || ' para ' || v_to.name;
  select public.fn_crm_lead_stage_transition_write(
    p_organization_id,
    v_lead.id,
    v_lead.updated_at,
    p_from_stage_id,
    p_to_stage_id,
    v_position,
    null,
    null,
    'telegram_webhook',
    'followup:' || p_enrollment_id::text,
    jsonb_build_object(
      'actor_type', 'webhook_source',
      'actor_id', 'followup:' || p_enrollment_id::text,
      'actor_kind', 'system'
    ),
    jsonb_build_object(
      'organization_id', p_organization_id,
      'lead_id', v_lead.id,
      'contact_id', p_contact_id,
      'source_module', 'crm',
      'source_id', v_lead.id,
      'type', 'stage_changed',
      'actor_kind', 'system',
      'reason', v_reason,
      'payload', jsonb_build_object(
        'from_stage_id', p_from_stage_id,
        'to_stage_id', p_to_stage_id,
        'pipeline_id', v_lead.pipeline_id
      )
    ),
    p_event_id,
    p_claim_token
  ) into v_transition;
  v_stage_event_id := nullif(v_transition ->> 'stage_event_id', '')::uuid;

  select l.* into v_lead
    from public.crm_leads l
   where l.id = v_lead.id and l.organization_id = p_organization_id;

  insert into public.followup_enrollment_events (
    organization_id, enrollment_id, node_id, event_type, payload, idempotency_key
  ) values (
    p_organization_id,
    p_enrollment_id,
    v_enrollment.current_node_id,
    'move_to_stage_on_reply',
    jsonb_build_object(
      'from_stage_id', p_from_stage_id,
      'to_stage_id', p_to_stage_id,
      'stage_event_id', v_stage_event_id,
      'lead_id', v_lead.id
    ),
    p_idempotency_key
  );

  insert into public.api_audit_log (
    organization_id, actor_user_id, actor_api_token_id, acting_as_platform_admin,
    actor_ip, actor_user_agent, action, resource_type, resource_id,
    request_id, bypassed_rls, metadata
  ) values (
    p_organization_id, null, null, false, null, null, 'lead.moved',
    'crm_lead', v_lead.id, 'followup:' || p_enrollment_id::text, false,
    jsonb_build_object(
      'from_stage_id', p_from_stage_id,
      'to_stage_id', p_to_stage_id,
      'position_in_stage', v_position,
      'actor_type', 'webhook_source',
      'actor_id', 'followup:' || p_enrollment_id::text
    )
  );

  return jsonb_build_object(
    'status', 'applied',
    'lead_id', v_lead.id,
    'stage_event_id', v_stage_event_id,
    'position_in_stage', v_position,
    'status_after', v_lead.status
  );
end;
$$;

revoke all on function public.fn_telegram_followup_move_stage_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, bigint, text
) from public, anon, authenticated;
grant execute on function public.fn_telegram_followup_move_stage_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, bigint, text
) to service_role;

notify pgrst, 'reload schema';
