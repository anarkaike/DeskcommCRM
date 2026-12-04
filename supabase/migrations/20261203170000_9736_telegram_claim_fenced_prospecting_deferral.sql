-- manifest: Applies Telegram prospecting deferral (task, audit, lead activity, and prospecting follow-up cancellation) under one event claim.

begin;

create table if not exists public.telegram_prospecting_deferrals (
  organization_id uuid not null,
  event_id uuid not null,
  contact_id uuid not null,
  conversation_id uuid not null,
  task_id uuid,
  task_skipped_reason text check (task_skipped_reason is null or task_skipped_reason in ('already_open_task', 'no_responsible')),
  cancelled_enrollments integer not null default 0,
  created_at timestamptz not null default now(),
  primary key (organization_id, event_id)
);

alter table public.telegram_prospecting_deferrals enable row level security;
revoke all on public.telegram_prospecting_deferrals from public, anon, authenticated, service_role;
grant select on public.telegram_prospecting_deferrals to service_role;

create unique index if not exists crm_lead_activities_telegram_task_created_unique
  on public.crm_lead_activities (
    organization_id,
    lead_id,
    type,
    (metadata ->> 'telegram_event_id')
  )
  where type = 'task_created' and metadata ? 'telegram_event_id';

create unique index if not exists api_audit_telegram_task_created_unique
  on public.api_audit_log (
    organization_id,
    resource_type,
    resource_id,
    (metadata ->> 'telegram_event_id')
  )
  where action = 'crm_task.created'
    and resource_type = 'crm_task'
    and metadata ? 'telegram_event_id';

create or replace function public.fn_telegram_prospecting_defer_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_lead_id uuid,
  p_assignee_id uuid,
  p_due_at timestamptz,
  p_title text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
  v_body jsonb;
  v_existing public.telegram_prospecting_deferrals;
  v_task_id uuid;
  v_skipped text;
  v_cancelled integer := 0;
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  select e.payload into v_payload
    from public.event_log e
   where e.id = p_event_id and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event' and e.entity_id = p_archive_id;
  if not found or v_payload ->> 'provider' is distinct from 'telegram'
     or v_payload ->> 'channel_session_id' is distinct from p_channel_session_id::text
     or v_payload ->> 'webhook_event_id' is distinct from p_archive_id::text then
    raise exception 'telegram_event_scope_mismatch' using errcode = '23503';
  end if;

  select w.raw_body::jsonb into v_body
    from public.webhook_events_log w
   where w.id = p_archive_id and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id and w.provider = 'telegram'
     and w.status = 'processed' and w.valid_signature is true and w.raw_body is not null;
  if not found then
    raise exception 'telegram_archive_not_processed' using errcode = '40001';
  end if;

  if not exists (
    select 1
      from public.messages m
      join public.conversations c on c.id = m.conversation_id and c.organization_id = m.organization_id
      join public.channel_sessions s on s.id = m.channel_session_id and s.organization_id = m.organization_id
     where m.id = p_message_id and m.organization_id = p_organization_id
       and m.conversation_id = p_conversation_id and m.channel_session_id = p_channel_session_id
       and m.contact_id = p_contact_id and c.contact_id = p_contact_id
       and s.provider = 'telegram' and m.direction = 'inbound' and m.type = 'text'
       and m.body = v_body #>> '{message,text}'
       and m.metadata ->> 'telegram_user_id' = v_body #>> '{message,from,id}'
       and m.metadata ->> 'telegram_chat_id' = v_body #>> '{message,chat,id}'
       and v_body #>> '{message,message_id}' = split_part(m.external_id, ':', 4)
  ) then
    raise exception 'telegram_defer_message_scope_mismatch' using errcode = '23503';
  end if;

  if p_title is null or length(btrim(p_title)) = 0 or length(btrim(p_title)) > 500 then
    raise exception 'telegram_defer_title_invalid' using errcode = '22023';
  end if;
  select * into v_existing from public.telegram_prospecting_deferrals d
   where d.organization_id = p_organization_id and d.event_id = p_event_id;
  if found then
    if v_existing.contact_id is distinct from p_contact_id
       or v_existing.conversation_id is distinct from p_conversation_id then
      raise exception 'telegram_defer_replay_scope_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object('status', 'replayed', 'task_id', v_existing.task_id,
      'task_skipped_reason', v_existing.task_skipped_reason,
      'cancelled_enrollments', v_existing.cancelled_enrollments);
  end if;

  if not exists (
    select 1 from public.contacts c where c.organization_id = p_organization_id and c.id = p_contact_id
  ) then
    raise exception 'telegram_defer_contact_mismatch' using errcode = '23503';
  end if;
  if p_lead_id is not null and not exists (
    select 1 from public.crm_leads l where l.organization_id = p_organization_id and l.id = p_lead_id
      and l.contact_id = p_contact_id and l.source = 'prospecting' and l.status = 'open'
  ) then
    raise exception 'telegram_defer_lead_mismatch' using errcode = '23503';
  end if;
  if p_assignee_id is not null and not exists (
    select 1 from public.user_organizations u where u.organization_id = p_organization_id
      and u.user_id = p_assignee_id and u.revoked_at is null and u.role <> 'viewer'
  ) then
    raise exception 'telegram_defer_assignee_invalid' using errcode = '23503';
  end if;
  if not exists (
    select 1 from public.conversations c where c.organization_id = p_organization_id
      and c.id = p_conversation_id and c.contact_id = p_contact_id
      and (
        (jsonb_typeof(c.metadata->'prospecting_campaign_id') = 'string'
          and btrim(c.metadata->>'prospecting_campaign_id') <> '')
        or p_lead_id is not null
      )
  ) then
    raise exception 'telegram_defer_not_prospecting' using errcode = '23503';
  end if;

  -- Preserve the legacy rule: an already-open task for this contact/assignee suppresses a new one.
  if p_assignee_id is null then
    v_skipped := 'no_responsible';
  else
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      p_organization_id::text || ':' || p_contact_id::text || ':' || p_assignee_id::text, 0));
    select t.id into v_task_id from public.crm_tasks t
     where t.organization_id = p_organization_id and t.contact_id = p_contact_id
       and t.assigned_to = p_assignee_id and t.status in ('pending', 'in_progress')
     order by t.created_at, t.id limit 1 for update;
  end if;

  if v_task_id is null and v_skipped is null then
    insert into public.crm_tasks (
      organization_id, title, due_date, priority, status, lead_id, contact_id, assigned_to, created_by
    ) values (
      p_organization_id, btrim(p_title), p_due_at, 'medium', 'pending', p_lead_id, p_contact_id, p_assignee_id, null
    ) returning id into v_task_id;

    insert into public.api_audit_log (
      organization_id, action, resource_type, resource_id, request_id, metadata
    ) values (
      p_organization_id, 'crm_task.created', 'crm_task', v_task_id, p_event_id::text,
      jsonb_build_object('origem', 'prospeccao:adiamento', 'contact_id', p_contact_id,
        'lead_id', p_lead_id, 'assigned_to', p_assignee_id, 'prioridade', 'medium',
        'telegram_event_id', p_event_id)
    ) on conflict (
      organization_id, resource_type, resource_id, (metadata ->> 'telegram_event_id')
    ) where action = 'crm_task.created' and resource_type = 'crm_task'
      and metadata ? 'telegram_event_id' do nothing;

    if p_lead_id is not null then
      insert into public.crm_lead_activities (
        organization_id, lead_id, contact_id, source_module, source_id, type, payload,
        metadata, actor_kind, reason
      ) values (
        p_organization_id, p_lead_id, p_contact_id, 'tarefas', v_task_id, 'task_created',
        jsonb_build_object('due_date', p_due_at, 'priority', 'medium'),
        jsonb_build_object('telegram_event_id', p_event_id), 'system', btrim(p_title)
      ) on conflict (
        organization_id, lead_id, type, (metadata ->> 'telegram_event_id')
      ) where type = 'task_created' and metadata ? 'telegram_event_id' do nothing;
    end if;

    -- Durable push intent: event_log is the existing outbox and is committed with the task.
    perform public.emit_event(
      'crm_task.created',
      'crm_task',
      v_task_id,
      jsonb_build_object('task_id', v_task_id, 'to_user_id', p_assignee_id),
      '{}'::jsonb,
      p_organization_id
    );
  elsif v_task_id is not null then
    v_skipped := 'already_open_task';
  end if;

  -- Match encerrarFollowupsDaProspeccao: current conversation or explicit campaign marker only.
  with cancelaveis as (
    select e.id, e.current_node_id, e.status
      from public.followup_enrollments e
      join public.conversations c on c.organization_id = e.organization_id and c.id = e.conversation_id
     where e.organization_id = p_organization_id and e.contact_id = p_contact_id
       and e.status in ('active','waiting_reply','paused_handoff','dormente','coletando','paused_manual')
       and e.conversation_id is not null
       and (
         e.conversation_id = p_conversation_id
         or (jsonb_typeof(c.metadata->'prospecting_campaign_id') = 'string'
           and btrim(c.metadata->>'prospecting_campaign_id') <> '')
       )
     for update of e
  ), encerradas as (
    update public.followup_enrollments e
       set status = 'cancelled', outcome = 'opted_out', cancel_reason = 'sem_interesse',
           next_eval_at = null, claimed_until = null, completed_at = clock_timestamp(), updated_at = clock_timestamp()
      from cancelaveis x
     where e.organization_id = p_organization_id and e.id = x.id
       and e.status in ('active','waiting_reply','paused_handoff','dormente','coletando','paused_manual')
     returning e.id, e.current_node_id, x.status as previous_status
  ), eventos as (
    insert into public.followup_enrollment_events (
      organization_id, enrollment_id, node_id, event_type, payload, idempotency_key
    ) select p_organization_id, x.id, x.current_node_id, 'cancelled_sem_interesse',
      jsonb_build_object('reason', 'sem_interesse', 'previous_status', x.previous_status),
      'telegram:' || p_event_id::text
      from encerradas x
    on conflict (enrollment_id, idempotency_key) where idempotency_key is not null do nothing
    returning enrollment_id
  ) select count(*) into v_cancelled from encerradas;

  insert into public.telegram_prospecting_deferrals (
    organization_id, event_id, contact_id, conversation_id, task_id, task_skipped_reason, cancelled_enrollments
  ) values (
    p_organization_id, p_event_id, p_contact_id, p_conversation_id,
    case when v_skipped is null then v_task_id else null end, v_skipped, v_cancelled
  );

  return jsonb_build_object('status', 'applied', 'task_id', case when v_skipped is null then v_task_id else null end,
    'task_skipped_reason', v_skipped, 'cancelled_enrollments', v_cancelled);
end;
$$;

revoke all on function public.fn_telegram_prospecting_defer_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,timestamptz,text)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_prospecting_defer_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,timestamptz,text)
  to service_role;
comment on function public.fn_telegram_prospecting_defer_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,timestamptz,text) is
  'Applies prospecting deferral task, audit, lead activity, and explicitly scoped follow-up cancellation atomically under the current Telegram event claim.';

notify pgrst, 'reload schema';
commit;
