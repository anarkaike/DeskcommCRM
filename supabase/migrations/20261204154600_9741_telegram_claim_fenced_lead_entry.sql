-- manifest: Decide reabertura ou nascimento de lead Telegram sob claim, com recibo, timeline e evento na mesma transacao.

create table if not exists public.telegram_lead_entry_receipts (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  event_id uuid not null references public.event_log(id) on delete cascade,
  archive_id uuid not null references public.webhook_events_log(id) on delete cascade,
  channel_session_id uuid not null references public.channel_sessions(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  lead_id uuid,
  outcome text not null check (outcome in ('created', 'reopened', 'already_open')),
  from_stage_id uuid,
  to_stage_id uuid,
  closed_at timestamptz,
  lost_reason text,
  reopen_days integer,
  created_at timestamptz not null default now(),
  primary key (organization_id, event_id),
  check (
    (outcome = 'reopened' and lead_id is not null and to_stage_id is not null and reopen_days is not null)
    or outcome <> 'reopened'
  )
);

alter table public.telegram_lead_entry_receipts enable row level security;
revoke all on public.telegram_lead_entry_receipts from public, anon, authenticated, service_role;

comment on table public.telegram_lead_entry_receipts is
  'Minimal Telegram event receipt for claim-fenced lead creation/reopening and replay.';

create or replace function public.fn_telegram_lead_entry_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_pipeline_id uuid,
  p_entry_stage_id uuid,
  p_title text,
  p_source text,
  p_source_metadata jsonb,
  p_tags text[],
  p_activity_payload jsonb,
  p_activity_reason text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_body jsonb;
  v_bot_id text;
  v_message_external_id text;
  v_message_metadata jsonb;
  v_contact_blocked boolean;
  v_contact_personal boolean;
  v_existing public.telegram_lead_entry_receipts;
  v_lead_id uuid;
  v_outcome text;
  v_days integer;
  v_closed_at timestamptz;
  v_lost_reason text;
  v_lost_from_stage_id uuid;
  v_lost_stage_id uuid;
  v_lost_updated_at timestamptz;
  v_return_stage_id uuid;
  v_activity_payload jsonb;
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
    raise exception 'telegram_lead_event_scope_mismatch' using errcode = '23503';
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
  if not found then
    raise exception 'telegram_lead_archive_not_processed' using errcode = '40001';
  end if;
  if jsonb_typeof(v_body) is distinct from 'object'
     or jsonb_typeof(v_body -> 'message') is distinct from 'object'
     or v_body #>> '{message,chat,type}' is distinct from 'private'
     or v_body #> '{message,from,is_bot}' = 'true'::jsonb then
    raise exception 'telegram_lead_archive_message_invalid' using errcode = '23503';
  end if;

  select s.telegram_bot_id into v_bot_id
    from public.channel_sessions s
   where s.id = p_channel_session_id
     and s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and s.archived_at is null
   for share;
  if not found or nullif(v_bot_id, '') is null then
    raise exception 'telegram_lead_session_mismatch' using errcode = '23503';
  end if;

  select m.external_id, m.metadata into v_message_external_id, v_message_metadata
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id
     and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id
     and c.channel = 'telegram'
     and c.channel_session_id = p_channel_session_id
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
     and m.metadata ->> 'telegram_chat_id' = v_body #>> '{message,chat,id}'
     and m.external_id = 'tg:' || v_bot_id || ':'
       || (v_body #>> '{message,chat,id}') || ':'
       || (v_body #>> '{message,message_id}')
   for share of m, c;
  if not found
     or v_message_metadata is null
     or v_body #>> '{message,message_id}' is distinct from split_part(
       v_message_external_id, ':', 4
     ) then
    raise exception 'telegram_lead_message_scope_mismatch' using errcode = '23503';
  end if;

  select * into v_existing
    from public.telegram_lead_entry_receipts r
   where r.organization_id = p_organization_id
     and r.event_id = p_event_id;
  if found then
    if v_existing.archive_id <> p_archive_id
       or v_existing.channel_session_id <> p_channel_session_id
       or v_existing.message_id <> p_message_id
       or v_existing.contact_id <> p_contact_id
       or v_existing.conversation_id <> p_conversation_id then
      raise exception 'telegram_lead_receipt_scope_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object(
      'status', v_existing.outcome,
      'lead_id', v_existing.lead_id,
      'from_stage_id', v_existing.from_stage_id,
      'to_stage_id', v_existing.to_stage_id,
      'reopen_days', v_existing.reopen_days,
      'replayed', true
    );
  end if;

  select c.is_blocked, c.is_personal into v_contact_blocked, v_contact_personal
    from public.contacts c
   where c.id = p_contact_id
     and c.organization_id = p_organization_id
     and c.is_anonymized is false
     and c.is_merged_into is null
   for update;
  if not found then
    raise exception 'telegram_lead_contact_mismatch' using errcode = '23503';
  end if;
  if v_contact_blocked or v_contact_personal then
    raise exception 'telegram_lead_contact_ineligible' using errcode = '42501';
  end if;

  -- Same lock namespace as fn_nascer_lead_da_conversa. It covers existing,
  -- related, reopen, and create decisions before any branch is chosen.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_organization_id::text || ':' || p_contact_id::text, 0)
  );

  select l.id into v_lead_id
    from public.crm_leads l
   where l.organization_id = p_organization_id
     and l.contact_id = p_contact_id
     and l.status = 'open'
   order by l.created_at, l.id
   limit 1;
  if v_lead_id is null then
    select l.id into v_lead_id
      from public.crm_lead_links k
      join public.crm_leads l
        on l.id = k.lead_id
       and l.organization_id = k.organization_id
     where k.organization_id = p_organization_id
       and k.target_kind = 'contact'
       and k.link_kind = 'related'
       and k.target_id = p_contact_id
       and l.status = 'open'
     order by l.created_at, l.id
     limit 1;
  end if;

  if v_lead_id is not null then
    v_outcome := 'already_open';
  else
    if nullif(btrim(p_title), '') is null
       or nullif(btrim(p_source), '') is null
       or jsonb_typeof(coalesce(p_source_metadata, '{}'::jsonb)) is distinct from 'object'
       or jsonb_typeof(coalesce(p_activity_payload, '{}'::jsonb)) is distinct from 'object'
       or coalesce(p_activity_reason, '') = '' then
      raise exception 'telegram_lead_plan_invalid' using errcode = '22023';
    end if;
    if not exists (
      select 1 from public.crm_pipelines p
       where p.id = p_pipeline_id
         and p.organization_id = p_organization_id
         and p.is_archived is false
    ) or not exists (
      select 1 from public.crm_stages s
       where s.id = p_entry_stage_id
         and s.organization_id = p_organization_id
         and s.pipeline_id = p_pipeline_id
         and s.is_archived is false
         and s.is_won is false
         and s.is_lost is false
    ) then
      raise exception 'telegram_lead_plan_stale' using errcode = '40001';
    end if;

    select case
             when (p.settings ->> 'reabrir_perdido_dias') ~ '^[0-9]+$'
              and (p.settings ->> 'reabrir_perdido_dias')::integer between 1 and 3650
             then (p.settings ->> 'reabrir_perdido_dias')::integer
             else null
           end
      into v_days
      from public.crm_pipelines p
     where p.id = p_pipeline_id
       and p.organization_id = p_organization_id
       and p.is_archived is false
       and coalesce(p.settings ->> 'reabertura', '') <> 'novo_negocio';

    if v_days is not null then
      select l.id, l.stage_id, l.lost_from_stage_id, l.lost_reason,
             l.closed_at, l.updated_at
        into v_lead_id, v_lost_stage_id, v_lost_from_stage_id,
             v_lost_reason, v_closed_at, v_lost_updated_at
        from public.crm_leads l
       where l.organization_id = p_organization_id
         and l.contact_id = p_contact_id
         and l.pipeline_id = p_pipeline_id
         and l.status = 'lost'
       order by l.closed_at desc nulls last, l.id desc
       limit 1
       for update;

      if found and v_closed_at is not null
         and v_closed_at >= clock_timestamp() - make_interval(days => v_days) then
        select s.id into v_return_stage_id
          from public.crm_stages s
         where s.id = v_lost_from_stage_id
           and s.organization_id = p_organization_id
           and s.pipeline_id = p_pipeline_id
           and s.is_archived is false
           and s.is_won is false
           and s.is_lost is false;
        v_return_stage_id := coalesce(v_return_stage_id, p_entry_stage_id);

        update public.crm_leads l
           set stage_id = v_return_stage_id,
               updated_at = clock_timestamp()
         where l.organization_id = p_organization_id
           and l.id = v_lead_id
           and l.contact_id = p_contact_id
           and l.pipeline_id = p_pipeline_id
           and l.status = 'lost'
           and l.updated_at = v_lost_updated_at;
        if not found then
          raise exception 'telegram_lead_reopen_plan_stale' using errcode = '40001';
        end if;

        v_outcome := 'reopened';
        v_activity_payload := jsonb_build_object(
          'conversation_id', p_conversation_id,
          'etapa_da_perda', coalesce(v_lost_from_stage_id, v_lost_stage_id),
          'etapa_de_volta', v_return_stage_id,
          'perdido_em', v_closed_at,
          'lost_reason', v_lost_reason,
          'janela_dias', v_days
        );
        insert into public.crm_lead_activities (
          organization_id, lead_id, contact_id, source_module, source_id,
          type, payload, metadata, actor_kind, actor_agent_id,
          performed_by_user_id, reason, evidence
        ) values (
          p_organization_id, v_lead_id, p_contact_id, 'canal.ingest',
          p_conversation_id, 'lead_reopened', v_activity_payload,
          jsonb_build_object('telegram_event_id', p_event_id), 'system', null,
          null,
          format('negócio perdido reaberto pela mensagem do contato (dentro da janela de %s dias)', v_days),
          null
        );
    end if;
  end if;

  if v_outcome is null then
    v_lead_id := public.fn_nascer_lead_da_mensagem(
      p_organization_id, p_contact_id, p_pipeline_id, p_entry_stage_id,
      btrim(p_title), btrim(p_source),
      coalesce(p_source_metadata, '{}'::jsonb), coalesce(p_tags, '{}'::text[]),
      p_message_id, p_conversation_id
    );
    if v_lead_id is null then
      -- A canonical function may return NULL for a lead inserted by a writer
      -- that does not use our lock. Never fall through to a second creation.
      select l.id into v_lead_id
        from public.crm_leads l
       where l.organization_id = p_organization_id
         and l.contact_id = p_contact_id
         and l.status = 'open'
       order by l.created_at, l.id
       limit 1;
      if v_lead_id is null then
        select l.id into v_lead_id
          from public.crm_lead_links k
          join public.crm_leads l
            on l.id = k.lead_id
           and l.organization_id = k.organization_id
         where k.organization_id = p_organization_id
           and k.target_kind = 'contact'
           and k.link_kind = 'related'
           and k.target_id = p_contact_id
           and l.status = 'open'
         order by l.created_at, l.id
         limit 1;
      end if;
      if v_lead_id is null then
        raise exception 'telegram_lead_creation_state_stale' using errcode = '40001';
      end if;
      v_outcome := 'already_open';
    else
      v_outcome := 'created';
      insert into public.crm_lead_activities (
        organization_id, lead_id, contact_id, source_module, source_id,
        type, payload, metadata, actor_kind, actor_agent_id,
        performed_by_user_id, reason, evidence
      ) values (
        p_organization_id, v_lead_id, p_contact_id, 'canal.ingest',
        p_conversation_id, 'lead_created',
        coalesce(p_activity_payload, '{}'::jsonb)
          || jsonb_build_object('conversation_id', p_conversation_id),
        jsonb_build_object('telegram_event_id', p_event_id), 'system', null,
        null, btrim(p_activity_reason), null
      );
    end if;
  end if;
  end if;

  insert into public.telegram_lead_entry_receipts (
    organization_id, event_id, archive_id, channel_session_id, message_id,
    contact_id, conversation_id, lead_id, outcome, from_stage_id,
    to_stage_id, closed_at, lost_reason, reopen_days
  ) values (
    p_organization_id, p_event_id, p_archive_id, p_channel_session_id,
    p_message_id, p_contact_id, p_conversation_id, v_lead_id, v_outcome,
    case when v_outcome = 'reopened' then coalesce(v_lost_from_stage_id, v_lost_stage_id) end,
    case when v_outcome = 'reopened' then v_return_stage_id
         when v_outcome = 'created' then p_entry_stage_id end,
    case when v_outcome = 'reopened' then v_closed_at end,
    case when v_outcome = 'reopened' then v_lost_reason end,
    case when v_outcome = 'reopened' then v_days end
  );

  return jsonb_build_object(
    'status', v_outcome,
    'lead_id', v_lead_id,
    'from_stage_id', case when v_outcome = 'reopened' then coalesce(v_lost_from_stage_id, v_lost_stage_id) end,
    'to_stage_id', case when v_outcome = 'reopened' then v_return_stage_id
                        when v_outcome = 'created' then p_entry_stage_id end,
    'reopen_days', case when v_outcome = 'reopened' then v_days end,
    'replayed', false
  );
end;
$$;

revoke all on function public.fn_telegram_lead_entry_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, text, jsonb, text[], jsonb, text
) from public, anon, authenticated;
grant execute on function public.fn_telegram_lead_entry_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, text, jsonb, text[], jsonb, text
) to service_role;

comment on function public.fn_telegram_lead_entry_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, text, jsonb, text[], jsonb, text
) is 'Atomically decides an existing, reopened, or newly created Telegram lead under the active event claim; timeline, trigger events, and replay receipt share the transaction.';

notify pgrst, 'reload schema';
