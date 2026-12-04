-- manifest: Use PT409 for stale Telegram claim/archive/plan conflicts so PostgREST does not retry the same immutable RPC arguments indefinitely; preserve local stale-demand recovery for both SQLSTATEs.

create or replace function public.fn_event_log_assert_claim(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1
    from public.event_log e
   where e.id = p_event_id
     and e.organization_id = p_organization_id
     and e.status = 'processing'
     and e.claim_token = p_claim_token
   for update;

  if not found then
    raise exception 'event_log_claim_lost' using errcode = 'PT409';
  end if;
end;
$$;

create or replace function public.fn_telegram_ingest_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_user_id text,
  p_chat_id text,
  p_message_id text,
  p_text text,
  p_sent_at timestamptz,
  p_display_name text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_archive_body jsonb;
  v_archive_status text;
  v_bot_id text;
  v_connection_id uuid;
  v_contact_id uuid;
  v_conversation_id uuid;
  v_message_id uuid;
  v_external_id text;
  v_result text := 'ingested';
  v_trim_chars text := E' \t\n\r\f' || chr(11) || chr(160) || chr(5760)
    || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196)
    || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201)
    || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287)
    || chr(12288) || chr(65279);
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

  select w.raw_body::jsonb, w.status into v_archive_body, v_archive_status
    from public.webhook_events_log w
   where w.id = p_archive_id
     and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id
     and w.provider = 'telegram'
     and w.status in ('received', 'processed')
     and w.valid_signature is true
     and w.raw_body is not null
   for update;
  if not found then
    raise exception 'telegram_archive_not_accepted' using errcode = 'PT409';
  end if;

  if jsonb_typeof(v_archive_body) is distinct from 'object'
     or jsonb_typeof(v_archive_body -> 'message') is distinct from 'object'
     or v_archive_body #>> '{message,chat,type}' is distinct from 'private'
     or v_archive_body #> '{message,from,is_bot}' = 'true'::jsonb
     or nullif(btrim(v_archive_body #>> '{message,text}', v_trim_chars), '') is null then
    raise exception 'telegram_message_not_supported' using errcode = '22023';
  end if;

  select s.telegram_bot_id, s.telegram_bot_connection_id
    into v_bot_id, v_connection_id
    from public.channel_sessions s
   where s.id = p_channel_session_id
     and s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and s.archived_at is null
   for share;
  if not found or v_bot_id is null or v_connection_id is null then
    raise exception 'telegram_session_unavailable' using errcode = '23503';
  end if;

  perform 1
    from public.telegram_bot_connections c
   where c.id = v_connection_id
     and c.organization_id = p_organization_id
     and c.telegram_bot_id = v_bot_id
     and c.status = 'active'
     and c.deleted_at is null
   for share;
  if not found then
    raise exception 'telegram_connection_inactive' using errcode = 'PT409';
  end if;

  if p_user_id is null or p_user_id !~ '^[0-9]{1,20}$'
     or p_chat_id is null or p_chat_id !~ '^-?[0-9]{1,20}$'
     or p_message_id is null or p_message_id !~ '^[0-9]{1,20}$'
     or p_text is null or p_sent_at is null then
    raise exception 'telegram_message_contract_invalid' using errcode = '22023';
  end if;

  if v_archive_body #>> '{message,from,id}' is distinct from p_user_id
     or v_archive_body #>> '{message,chat,id}' is distinct from p_chat_id
     or v_archive_body #>> '{message,message_id}' is distinct from p_message_id
     or v_archive_body #>> '{message,text}' is distinct from p_text then
    raise exception 'telegram_message_does_not_match_archive' using errcode = '22023';
  end if;

  if jsonb_typeof(v_archive_body #> '{message,date}') = 'number'
     and date_trunc('milliseconds', p_sent_at) is distinct from
         date_trunc('milliseconds', to_timestamp((v_archive_body #>> '{message,date}')::double precision)) then
    raise exception 'telegram_message_timestamp_does_not_match_archive' using errcode = '22023';
  end if;

  if p_display_name is distinct from (
    case
      when (jsonb_typeof(v_archive_body #> '{message,from,first_name}') = 'string'
            and btrim(v_archive_body #>> '{message,from,first_name}', v_trim_chars) <> '')
        or (jsonb_typeof(v_archive_body #> '{message,from,last_name}') = 'string'
            and btrim(v_archive_body #>> '{message,from,last_name}', v_trim_chars) <> '')
      then concat_ws(
        ' ',
        case when jsonb_typeof(v_archive_body #> '{message,from,first_name}') = 'string'
                   and btrim(v_archive_body #>> '{message,from,first_name}', v_trim_chars) <> ''
             then v_archive_body #>> '{message,from,first_name}' end,
        case when jsonb_typeof(v_archive_body #> '{message,from,last_name}') = 'string'
                   and btrim(v_archive_body #>> '{message,from,last_name}', v_trim_chars) <> ''
             then v_archive_body #>> '{message,from,last_name}' end
      )
      when jsonb_typeof(v_archive_body #> '{message,from,username}') = 'string'
           and btrim(v_archive_body #>> '{message,from,username}', v_trim_chars) <> ''
      then v_archive_body #>> '{message,from,username}'
      else null
    end
  ) then
    raise exception 'telegram_message_display_name_does_not_match_archive' using errcode = '22023';
  end if;

  v_external_id := 'tg:' || v_bot_id || ':' || p_chat_id || ':' || p_message_id;

  -- A prior valid claim may commit the core message and archive status, then
  -- lose its lease before post-ingest effects. The next claim must resume from
  -- that committed message without reopening or mutating the processed archive.
  if v_archive_status = 'processed' then
    select m.id, m.contact_id, m.conversation_id
      into v_message_id, v_contact_id, v_conversation_id
      from public.messages m
     where m.organization_id = p_organization_id
       and m.channel_session_id = p_channel_session_id
       and m.external_id = v_external_id
       and m.direction = 'inbound'
       and m.type = 'text'
       and m.body = p_text
       and m.metadata ->> 'telegram_chat_id' = p_chat_id
       and m.metadata ->> 'telegram_user_id' = p_user_id;
    if not found then
      raise exception 'telegram_processed_archive_message_missing_or_mismatched' using errcode = '23503';
    end if;

    return jsonb_build_object(
      'status', 'duplicate',
      'contact_id', v_contact_id,
      'conversation_id', v_conversation_id,
      'message_id', v_message_id
    );
  end if;

  v_contact_id := public.fn_upsert_telegram_contact(
    p_organization_id,
    'telegram:' || v_bot_id || ':' || p_user_id,
    p_display_name
  );
  if v_contact_id is null then
    raise exception 'telegram_contact_upsert_empty' using errcode = '23502';
  end if;

  v_conversation_id := public.fn_upsert_telegram_conversation(
    p_organization_id,
    v_contact_id,
    p_channel_session_id,
    p_chat_id,
    false,
    null
  );
  if v_conversation_id is null then
    raise exception 'telegram_conversation_upsert_empty' using errcode = '23502';
  end if;

  -- The canonical unique constraint is scoped to the channel session. Force
  -- it now so a replay can return the existing message without deferring
  -- failure until after the surrounding transaction has escaped this handler.
  begin
    set constraints public.messages_org_session_external_id_unique immediate;
    insert into public.messages (
      organization_id,
      conversation_id,
      contact_id,
      channel_session_id,
      external_id,
      direction,
      sent_via,
      status,
      type,
      body,
      metadata,
      sent_at
    ) values (
      p_organization_id,
      v_conversation_id,
      v_contact_id,
      p_channel_session_id,
      v_external_id,
      'inbound',
      'external_device',
      'delivered',
      'text',
      p_text,
      jsonb_build_object('telegram_chat_id', p_chat_id, 'telegram_user_id', p_user_id),
      p_sent_at
    ) returning id into v_message_id;
  exception when unique_violation then
    select m.id into v_message_id
      from public.messages m
     where m.organization_id = p_organization_id
       and m.external_id = v_external_id;
    if not found then raise; end if;
    v_result := 'duplicate';
  end;

  if v_result = 'ingested' then
    perform public.fn_mark_conversation_message(
      v_conversation_id,
      'inbound',
      left(p_text, 200),
      p_sent_at
    );
  end if;

  update public.webhook_events_log
     set status = 'processed',
         valid_signature = true,
         error_message = null,
         processed_at = now()
   where id = p_archive_id
     and organization_id = p_organization_id
     and channel_session_id = p_channel_session_id
     and provider = 'telegram'
     and status = 'received'
     and valid_signature is true;
  if not found then
    raise exception 'telegram_archive_settle_lost' using errcode = 'PT409';
  end if;

  return jsonb_build_object(
    'status', v_result,
    'contact_id', v_contact_id,
    'conversation_id', v_conversation_id,
    'message_id', v_message_id
  );
end;
$$;

create or replace function public.fn_telegram_ignore_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_archive_body jsonb;
  v_archive_status text;
  v_archive_error text;
  v_reason text;
  v_trim_chars text := E' \t\n\r\f' || chr(11) || chr(160) || chr(5760)
    || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196)
    || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201)
    || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287)
    || chr(12288) || chr(65279);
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

  select w.raw_body::jsonb, w.status, w.error_message
    into v_archive_body, v_archive_status, v_archive_error
    from public.webhook_events_log w
   where w.id = p_archive_id
     and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id
     and w.provider = 'telegram'
     and w.status in ('received', 'ignored')
     and w.valid_signature is true
     and w.raw_body is not null
   for update;
  if not found then
    raise exception 'telegram_archive_not_accepted' using errcode = 'PT409';
  end if;

  if jsonb_typeof(v_archive_body) = 'object'
     and jsonb_typeof(v_archive_body -> 'message') = 'object'
     and v_archive_body #>> '{message,chat,type}' = 'private'
     and v_archive_body #> '{message,from,is_bot}' is distinct from 'true'::jsonb
     and nullif(btrim(v_archive_body #>> '{message,text}', v_trim_chars), '') is not null then
    raise exception 'telegram_supported_message_cannot_be_ignored' using errcode = '22023';
  end if;

  v_reason := case
    when jsonb_typeof(v_archive_body) is distinct from 'object'
      or jsonb_typeof(v_archive_body -> 'message') is distinct from 'object'
      then 'telegram_update_unsupported'
    when v_archive_body #>> '{message,chat,type}' is distinct from 'private'
      then 'telegram_chat_type_unsupported'
    when v_archive_body #> '{message,from,is_bot}' = 'true'::jsonb
      then 'telegram_bot_sender_unsupported'
    else 'telegram_message_text_unsupported'
  end;

  if v_archive_status = 'ignored' then
    if v_archive_error is distinct from v_reason then
      raise exception 'telegram_ignored_archive_reason_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object('status', 'ignored', 'reason', v_reason);
  end if;

  update public.webhook_events_log
     set status = 'ignored',
         valid_signature = true,
         error_message = v_reason,
         processed_at = now()
   where id = p_archive_id
     and organization_id = p_organization_id
     and channel_session_id = p_channel_session_id
     and provider = 'telegram'
     and status = 'received'
     and valid_signature is true;
  if not found then
    raise exception 'telegram_archive_settle_lost' using errcode = 'PT409';
  end if;

  return jsonb_build_object('status', 'ignored', 'reason', v_reason);
end;
$$;

create or replace function public.fn_telegram_opt_out_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_archive_body jsonb;
  v_message_metadata jsonb;
  v_message_external_id text;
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
    raise exception 'telegram_archive_not_processed' using errcode = 'PT409';
  end if;

  select m.external_id, m.metadata into v_message_external_id, v_message_metadata
    from public.messages m
    join public.channel_sessions s
      on s.id = m.channel_session_id
     and s.organization_id = m.organization_id
     and s.provider = 'telegram'
   where m.id = p_message_id
     and m.organization_id = p_organization_id
     and m.channel_session_id = p_channel_session_id
     and m.contact_id = p_contact_id
     and m.direction = 'inbound'
     and m.type = 'text'
     and m.metadata ->> 'telegram_user_id' = v_archive_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_archive_body #>> '{message,chat,id}';
  if not found
     or v_message_metadata is null
     or v_archive_body #>> '{message,message_id}' is distinct from split_part(
       v_message_external_id, ':', 4
     ) then
    raise exception 'telegram_opt_out_message_scope_mismatch' using errcode = '23503';
  end if;

  if exists (
    select 1
      from public.api_audit_log a
     where a.organization_id = p_organization_id
       and a.resource_type = 'contact'
       and a.resource_id = p_contact_id
       and a.action = 'contact.blocked'
       and a.metadata ->> 'telegram_event_id' = p_event_id::text
  ) then
    return jsonb_build_object('status', 'already_applied');
  end if;

  update public.contacts
     set is_blocked = true,
         blocked_reason = 'stop_keyword',
         blocked_at = now()
   where id = p_contact_id
     and organization_id = p_organization_id;
  if not found then
    raise exception 'telegram_opt_out_contact_missing' using errcode = '23503';
  end if;

  insert into public.api_audit_log (
    organization_id,
    action,
    resource_type,
    resource_id,
    request_id,
    metadata
  ) values (
    p_organization_id,
    'contact.blocked',
    'contact',
    p_contact_id,
    p_event_id::text,
    jsonb_build_object(
      'reason', 'stop_keyword',
      'contact_id', p_contact_id,
      'origem', 'telegram_webhook',
      'telegram_event_id', p_event_id
    )
  ) on conflict (
    organization_id,
    resource_id,
    (metadata ->> 'telegram_event_id')
  ) where action = 'contact.blocked'
    and resource_type = 'contact'
    and metadata ? 'telegram_event_id'
    do nothing;

  return jsonb_build_object('status', 'blocked');
end;
$$;

create or replace function public.fn_telegram_opt_out_demands_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid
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
  v_demand record;
  v_closed_count integer := 0;
  v_stale_count integer := 0;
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
    raise exception 'telegram_archive_not_processed' using errcode = 'PT409';
  end if;

  select m.external_id, m.metadata
    into v_message_external_id, v_message_metadata
    from public.messages m
    join public.channel_sessions s
      on s.id = m.channel_session_id
     and s.organization_id = m.organization_id
     and s.provider = 'telegram'
   where m.id = p_message_id
     and m.organization_id = p_organization_id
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

  -- The preceding claim-aware opt-out RPC is the canonical detector boundary.
  -- Its event-scoped audit proves this message was classified as STOP.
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

  for v_demand in
    select d.id, d.revision
      from public.demandas d
     where d.organization_id = p_organization_id
       and d.contact_id = p_contact_id
       and d.fechada_em is null
       and not exists (
         select 1
           from public.api_audit_log a
          where a.organization_id = p_organization_id
            and a.resource_type = 'demanda'
            and a.resource_id = d.id
            and a.action = 'demanda.encerrada'
            and a.metadata ->> 'telegram_event_id' = p_event_id::text
       )
     order by d.id
  loop
    begin
      -- Keep the canonical demand state machine and its activity insert. This
      -- nested call shares the event claim lock and transaction with the audit.
      perform public.fn_demanda_encerrar(
        p_organization_id,
        v_demand.id,
        v_demand.revision,
        'encerrada_pelo_cliente',
        null
      );

      insert into public.api_audit_log (
        organization_id,
        action,
        resource_type,
        resource_id,
        request_id,
        metadata
      ) values (
        p_organization_id,
        'demanda.encerrada',
        'demanda',
        v_demand.id,
        p_event_id::text,
        jsonb_build_object(
          'desfecho', 'encerrada_pelo_cliente',
          'contact_id', p_contact_id,
          'actor_type', 'webhook_source',
          'actor_id', 'canal-inbound',
          'telegram_event_id', p_event_id
        )
      ) on conflict (
        organization_id,
        resource_id,
        (metadata ->> 'telegram_event_id')
      ) where action = 'demanda.encerrada'
        and resource_type = 'demanda'
        and metadata ? 'telegram_event_id'
        do nothing;

      v_closed_count := v_closed_count + 1;
    exception when sqlstate '40001' or sqlstate 'PT409' then
      -- A concurrent canonical close/revision change is retried with a fresh
      -- event claim; other demands in this batch can still be completed now.
      v_stale_count := v_stale_count + 1;
    end;
  end loop;

  if v_stale_count > 0 then
    return jsonb_build_object(
      'status', 'retry',
      'closed_count', v_closed_count,
      'stale_count', v_stale_count
    );
  end if;
  if v_closed_count = 0 then
    return jsonb_build_object('status', 'already_applied', 'closed_count', 0);
  end if;
  return jsonb_build_object('status', 'closed', 'closed_count', v_closed_count);
end;
$$;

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
    raise exception 'telegram_archive_not_processed' using errcode = 'PT409';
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
    raise exception 'telegram_lead_claimed_plan_stale' using errcode = 'PT409';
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
    raise exception 'telegram_lead_claimed_plan_stale' using errcode = 'PT409';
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
    raise exception 'telegram_archive_not_processed' using errcode = 'PT409';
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

create or replace function public.fn_telegram_satisfaction_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_note smallint
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_archive_body jsonb;
  v_message record;
  v_existing public.telegram_satisfaction_captures;
  v_request public.satisfacao_do_atendimento;
  v_conversation public.conversations;
  v_demand public.demandas;
  v_other_outbound boolean;
  v_reclosed boolean := false;
  v_demand_closed boolean := false;
  v_episode_count integer;
  v_reason text;
  v_received_at timestamptz := clock_timestamp();
  v_rating_text text;
  v_parsed_note smallint;
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  select e.payload into v_event_payload
    from public.event_log e
   where e.id = p_event_id and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event' and e.entity_id = p_archive_id;
  if not found or v_event_payload ->> 'provider' is distinct from 'telegram'
     or v_event_payload ->> 'channel_session_id' is distinct from p_channel_session_id::text
     or v_event_payload ->> 'webhook_event_id' is distinct from p_archive_id::text then
    raise exception 'telegram_event_scope_mismatch' using errcode = '23503';
  end if;

  select w.raw_body::jsonb into v_archive_body
    from public.webhook_events_log w
   where w.id = p_archive_id and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id and w.provider = 'telegram'
     and w.status = 'processed' and w.valid_signature is true and w.raw_body is not null;
  if not found then
    raise exception 'telegram_archive_not_processed' using errcode = 'PT409';
  end if;

  select m.id, m.body, m.sent_at, m.service_revision, m.external_id, m.metadata
    into v_message
    from public.messages m
    join public.conversations c on c.id = m.conversation_id and c.organization_id = m.organization_id
    join public.channel_sessions s on s.id = m.channel_session_id and s.organization_id = m.organization_id
   where m.id = p_message_id and m.organization_id = p_organization_id
     and m.conversation_id = p_conversation_id and m.channel_session_id = p_channel_session_id
     and m.contact_id = p_contact_id and c.contact_id = p_contact_id
     and s.provider = 'telegram' and m.direction = 'inbound' and m.type = 'text'
     and m.body = v_archive_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_archive_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_archive_body #>> '{message,chat,id}'
     and v_archive_body #>> '{message,message_id}' = split_part(m.external_id, ':', 4);
  if not found then
    raise exception 'telegram_satisfaction_message_scope_mismatch' using errcode = '23503';
  end if;

  v_rating_text := regexp_replace(
    v_message.body,
    U&'[\+01F300-\+01FAFF\2600-\27BF\FE0F\2705\274C]',
    ' ',
    'g'
  );
  v_rating_text := regexp_replace(
    v_rating_text,
    '^(nota|minha nota( e| é)?)\s*[:-]?\s*',
    '',
    'i'
  );
  v_rating_text := btrim(regexp_replace(v_rating_text, U&'["\0027\201D\2019]', '', 'g'));
  if v_rating_text ~ '^[1-5]([.,!;:)\]]|\s*(de\s*)?5)?$' then
    v_parsed_note := substring(v_rating_text from '^([1-5])')::smallint;
  end if;
  if p_note is null or p_note < 1 or p_note > 5 or p_note is distinct from v_parsed_note then
    raise exception 'telegram_satisfaction_note_mismatch' using errcode = '22023';
  end if;

  perform public.fn_service_lock(p_organization_id, p_contact_id);
  select * into v_conversation
    from public.conversations c
   where c.organization_id = p_organization_id and c.id = p_conversation_id
     and c.contact_id = p_contact_id
   for no key update;
  if not found then
    raise exception 'telegram_satisfaction_conversation_mismatch' using errcode = '23503';
  end if;

  select * into v_existing
    from public.telegram_satisfaction_captures r
   where r.organization_id = p_organization_id and r.event_id = p_event_id;
  if found then
    if v_existing.message_id is distinct from p_message_id then
      raise exception 'telegram_satisfaction_replay_scope_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object(
      'status', case when v_existing.outcome = 'captured' then 'already_captured' else 'not_captured' end,
      'reason', v_existing.reason,
      'satisfaction_id', v_existing.satisfaction_id,
      'note', v_existing.note,
      'reclosed', v_existing.reclosed,
      'demand_closed', v_existing.demand_closed
    );
  end if;

  select * into v_request
    from public.satisfacao_do_atendimento s
   where s.organization_id = p_organization_id
     and s.conversation_id = p_conversation_id
     and s.status = 'aguardando'
   for update;

  if not found then
    v_reason := 'no_request';
  elsif v_request.expira_em < v_received_at then
    update public.satisfacao_do_atendimento set status = 'sem_nota'
     where id = v_request.id and organization_id = p_organization_id and status = 'aguardando';
    v_reason := 'expired';
  else
    select exists (
      select 1 from public.messages m
       where m.organization_id = p_organization_id
         and m.conversation_id = p_conversation_id
         and m.direction = 'outbound'
         and m.sent_at > v_request.perguntado_em
         and coalesce(m.metadata ->> 'pesquisa_de_satisfacao', 'false') <> 'true'
    ) into v_other_outbound;
    if v_other_outbound then
      update public.satisfacao_do_atendimento set status = 'sem_nota'
       where id = v_request.id and organization_id = p_organization_id and status = 'aguardando';
      v_reason := 'conversation_continued';
    else
      update public.satisfacao_do_atendimento
         set status = 'respondida', nota = p_note, respondido_em = v_received_at,
             mensagem_da_resposta_id = p_message_id
       where id = v_request.id and organization_id = p_organization_id and status = 'aguardando'
       returning * into v_request;
      if not found then
        v_reason := 'another_reply';
      end if;
    end if;
  end if;

  if v_reason is not null then
    insert into public.telegram_satisfaction_captures (
      organization_id, event_id, message_id, outcome, reason
    ) values (p_organization_id, p_event_id, p_message_id, 'not_captured', v_reason);
    return jsonb_build_object('status', 'not_captured', 'reason', v_reason);
  end if;

  -- Re-close only when the score message is the sole inbound message in the
  -- current service revision. Both canonical transitions share this savepoint:
  -- a stale close leaves the captured score intact and the conversation open.
  select count(*) into v_episode_count
    from public.messages m
   where m.organization_id = p_organization_id and m.conversation_id = p_conversation_id
     and m.service_revision = v_conversation.service_revision;
  if v_conversation.status not in ('closed', 'resolved', 'archived')
     and v_episode_count = 1
     and v_message.service_revision = v_conversation.service_revision then
    begin
      perform public.fn_service_status(
        p_organization_id, p_conversation_id, 'closed', v_conversation.service_revision
      );
      if v_conversation.current_demanda_id is not null then
        select * into v_demand from public.demandas d
         where d.organization_id = p_organization_id and d.id = v_conversation.current_demanda_id
         for no key update;
        if found and v_demand.fechada_em is null then
          perform public.fn_demanda_encerrar(
            p_organization_id, v_demand.id, v_demand.revision, 'nao_procede', null
          );
          insert into public.api_audit_log (
            organization_id, action, resource_type, resource_id, request_id, metadata
          ) values (
            p_organization_id, 'demanda.encerrada', 'demanda', v_demand.id, p_event_id::text,
            jsonb_build_object('desfecho', 'nao_procede', 'motivo', 'nota_da_pesquisa_de_satisfacao',
              'contact_id', p_contact_id, 'actor_type', 'system', 'actor_id', 'pesquisa-de-satisfacao',
              'telegram_event_id', p_event_id)
          ) on conflict (
            organization_id, resource_id, (metadata ->> 'telegram_event_id')
          ) where action = 'demanda.encerrada' and resource_type = 'demanda'
            and metadata ? 'telegram_event_id' do nothing;
          v_demand_closed := true;
        end if;
      end if;
      v_reclosed := true;
    exception when sqlstate 'PT409' then
      v_reclosed := false;
      v_demand_closed := false;
    end;
  end if;

  insert into public.api_audit_log (
    organization_id, action, resource_type, resource_id, request_id, metadata
  ) values (
    p_organization_id, 'satisfacao.nota_recebida', 'conversation', p_conversation_id, p_event_id::text,
    jsonb_build_object('pedido_id', v_request.id, 'message_id', p_message_id,
      'nota', p_note, 'reencerrada', v_reclosed, 'demanda_encerrada', v_demand_closed,
      'actor_type', 'system', 'actor_id', 'pesquisa-de-satisfacao', 'telegram_event_id', p_event_id)
  ) on conflict (
    organization_id, resource_id, (metadata ->> 'telegram_event_id')
  ) where action = 'satisfacao.nota_recebida' and resource_type = 'conversation'
    and metadata ? 'telegram_event_id' do nothing;

  insert into public.telegram_satisfaction_captures (
    organization_id, event_id, message_id, outcome, satisfaction_id, note, reclosed, demand_closed
  ) values (
    p_organization_id, p_event_id, p_message_id, 'captured', v_request.id, p_note,
    v_reclosed, v_demand_closed
  );

  return jsonb_build_object('status', 'captured', 'satisfaction_id', v_request.id,
    'note', p_note, 'reclosed', v_reclosed, 'demand_closed', v_demand_closed);
end;
$$;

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
    raise exception 'telegram_prospecting_refusal_archive_not_processed' using errcode = 'PT409';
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
    raise exception 'telegram_prospecting_refusal_lead_plan_stale' using errcode = 'PT409';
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
  if not found then raise exception 'telegram_prospecting_refusal_lead_plan_stale' using errcode = 'PT409'; end if;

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

create or replace function public.fn_telegram_origin_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_message_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_payload jsonb;
  v_body jsonb;
  v_text text;
  v_external_id text;
  v_bot_id text;
  v_session_phone text;
  v_first_inbound_message uuid;
  v_contact_created_at timestamptz;
  v_contact_is_personal boolean;
  v_contact_source text;
  v_contact_metadata jsonb;
  v_click_id uuid;
  v_click_contact_id uuid;
  v_click_utm jsonb;
  v_click_created_at timestamptz;
  v_page_match text[];
  v_page_utm jsonb := '{}'::jsonb;
  v_ref_match text[];
  v_ref text;
  v_candidate record;
  v_candidate_count integer := 0;
  v_utm jsonb := '{}'::jsonb;
  v_trim_chars text := E' \t\n\r\f' || chr(11) || chr(160) || chr(5760)
    || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196)
    || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201)
    || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287)
    || chr(12288) || chr(65279);
  v_key text;
  v_value text;
  v_decoded jsonb;
  v_origin jsonb;
  v_fbc text;
  v_source_before text;
  v_reverted_contact uuid;
  v_result jsonb;
  v_existing public.telegram_origin_receipts;
  v_outcome text := 'not_applicable';
  v_source_kind text;
  v_now timestamptz := clock_timestamp();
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
    raise exception 'telegram_origin_event_scope_mismatch' using errcode = '23503';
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
    raise exception 'telegram_origin_archive_not_processed' using errcode = 'PT409';
  end if;
  if jsonb_typeof(v_body) is distinct from 'object'
     or jsonb_typeof(v_body -> 'message') is distinct from 'object'
     or v_body #>> '{message,chat,type}' is distinct from 'private'
     or v_body #> '{message,from,is_bot}' = 'true'::jsonb then
    raise exception 'telegram_origin_archive_message_invalid' using errcode = '23503';
  end if;

  select s.phone_number, s.telegram_bot_id into v_session_phone, v_bot_id
    from public.channel_sessions s
   where s.id = p_channel_session_id
     and s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and s.archived_at is null
   for share;
  if not found then
    raise exception 'telegram_origin_session_mismatch' using errcode = '23503';
  end if;

  select m.external_id, m.body into v_external_id, v_text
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
     and m.metadata ->> 'telegram_chat_id' = v_body #>> '{message,chat,id}'
     and m.external_id = 'tg:' || v_bot_id || ':'
       || (v_body #>> '{message,chat,id}') || ':'
       || (v_body #>> '{message,message_id}')
   for share of m, c;
  if not found then
    raise exception 'telegram_origin_message_scope_mismatch' using errcode = '23503';
  end if;

  select * into v_existing
    from public.telegram_origin_receipts r
   where r.organization_id = p_organization_id
     and r.event_id = p_event_id;
  if found then
    if v_existing.archive_id <> p_archive_id
       or v_existing.channel_session_id <> p_channel_session_id
       or v_existing.message_id <> p_message_id
       or v_existing.contact_id <> p_contact_id then
      raise exception 'telegram_origin_receipt_scope_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object(
      'status', v_existing.outcome,
      'source_kind', v_existing.source_kind,
      'click_ref_id', v_existing.click_ref_id,
      'reverted_contact_id', v_existing.reverted_contact_id,
      'utm', v_existing.utm,
      'replayed', true
    );
  end if;

  -- Lock the contact before deciding whether this is the first inbound. This
  -- makes the personal-contact check terminal for every inbound message and
  -- serializes it with the lead-entry RPC, closing the race after the handler's
  -- earlier read even when the conversation already has history.
  select c.is_personal, c.created_at, c.source, c.source_metadata
    into v_contact_is_personal, v_contact_created_at, v_contact_source, v_contact_metadata
    from public.contacts c
   where c.id = p_contact_id
     and c.organization_id = p_organization_id
   for update;
  if not found then
    raise exception 'telegram_origin_contact_mismatch' using errcode = '23503';
  end if;

  -- Personal contacts must not receive attribution metadata. Persist a terminal
  -- receipt for every inbound so claim replay cannot retry the rejected effect.
  if v_contact_is_personal is true then
    insert into public.telegram_origin_receipts (
      organization_id, event_id, archive_id, channel_session_id, message_id, contact_id,
      outcome, source_kind, click_ref_id, reverted_contact_id, utm
    ) values (
      p_organization_id, p_event_id, p_archive_id, p_channel_session_id, p_message_id, p_contact_id,
      'personal_contact', null, null, null, '{}'::jsonb
    );

    return jsonb_build_object(
      'status', 'personal_contact',
      'source_kind', null,
      'click_ref_id', null,
      'reverted_contact_id', null,
      'utm', '{}'::jsonb,
      'replayed', false
    );
  end if;

  -- Pick exactly one first inbound row. The id tie-break prevents equal
  -- sent_at/created_at values from letting two messages both claim first touch.
  select m.id into v_first_inbound_message
    from public.messages m
   where m.organization_id = p_organization_id
     and m.contact_id = p_contact_id
     and m.direction = 'inbound'
   order by m.sent_at, m.created_at, m.id
   limit 1;
  if v_first_inbound_message is distinct from p_message_id then
    v_outcome := 'not_first_inbound';
  else
    v_page_match := regexp_match(v_text, E'\\[dk1:([A-Za-z0-9_-]+)\\]');
    if v_page_match is not null and length(v_page_match[1]) > 3400 then
      v_page_match := null;
    end if;
    if v_page_match is not null then
      begin
        v_decoded := convert_from(
          decode(
            translate(v_page_match[1], '-_', '+/')
              || repeat('=', (4 - length(v_page_match[1]) % 4) % 4),
            'base64'
          ),
          'UTF8'
        )::jsonb;
        if jsonb_typeof(v_decoded) = 'object' then
          for v_key, v_value in
            select key, value #>> '{}'
              from jsonb_each(v_decoded)
             where jsonb_typeof(value) = 'string'
          loop
            v_key := lower(btrim(v_key, v_trim_chars));
            v_value := btrim(v_value, v_trim_chars);
            if v_key in ('utm_source','utm_medium','utm_campaign','utm_term','utm_content',
                         'utm_adset','utm_ad','utm_placement','gclid') then
              v_value := left(v_value, 200);
            elsif v_key = 'fbclid' then
              if length(v_value) > 512 or v_value !~ '^[A-Za-z0-9._~-]+$' then
                v_value := '';
              end if;
            else
              v_value := '';
            end if;
            if v_value <> '' then
              v_page_utm := v_page_utm || jsonb_build_object(v_key, v_value);
            end if;
          end loop;
        end if;
      exception when others then
        v_page_utm := '{}'::jsonb;
      end;
    end if;

    if v_page_utm <> '{}'::jsonb then
      v_utm := v_page_utm;
      v_source_kind := 'marker';
    else
      v_ref_match := regexp_match(v_text, E'\\[ref:([2-9A-HJ-NP-Z]{6})\\]');
      v_ref := v_ref_match[1];
      if v_ref is not null then
        select r.id, r.contact_id, r.utm, r.created_at
          into v_click_id, v_click_contact_id, v_click_utm, v_click_created_at
          from public.meta_ads_click_refs r
         where r.organization_id = p_organization_id
           and r.token = v_ref
           and r.matched_at is null
         for update;
        if not found then
          v_outcome := 'ref_unmatched';
        else
          v_utm := coalesce(v_click_utm, '{}'::jsonb);
          if v_utm = '{}'::jsonb then
            v_outcome := 'ref_unmatched';
          else
            update public.meta_ads_click_refs
               set contact_id = p_contact_id,
                   matched_at = v_now
             where id = v_click_id
               and organization_id = p_organization_id
               and matched_at is null;
            if not found then
              raise exception 'telegram_origin_click_ref_claim_lost' using errcode = 'PT409';
            end if;
            v_source_kind := 'ref';
            v_outcome := 'applied';
            if v_click_contact_id is not null and v_click_contact_id <> p_contact_id then
              v_reverted_contact := v_click_contact_id;
            end if;
          end if;
        end if;
      else
        -- A page-origin inference is opt-in and only for a contact created after
        -- the click. The newest 20 eligible clicks define the UTM intersection.
        if coalesce((
          select (o.settings #> '{conversions,site_origin_by_click_time}') = 'true'::jsonb
            from public.organizations o where o.id = p_organization_id
        ), false)
        and v_contact_created_at is not null
        and v_contact_metadata ->> 'ad_platform' is null then
          for v_candidate in
            select r.id, r.utm, r.created_at, l.whatsapp_e164
              from public.meta_ads_click_refs r
              join public.ad_tracking_links l
                on l.id = r.tracking_link_id
               and l.organization_id = r.organization_id
             where r.organization_id = p_organization_id
               and r.tracking_link_id is not null
               and r.matched_at is null
               and r.contact_id is null
               and r.created_at >= v_now - interval '10 minutes'
             order by r.created_at desc
             limit 20
          loop
            if v_candidate.created_at <= v_contact_created_at
               and (nullif(regexp_replace(coalesce(v_session_phone, ''), '[^0-9]', '', 'g'), '') is null
                    or regexp_replace(coalesce(v_candidate.whatsapp_e164, ''), '[^0-9]', '', 'g')
                       = regexp_replace(v_session_phone, '[^0-9]', '', 'g')) then
              v_candidate_count := v_candidate_count + 1;
              if v_candidate_count = 1 then
                v_click_id := v_candidate.id;
                v_click_created_at := v_candidate.created_at;
                v_utm := coalesce(v_candidate.utm, '{}'::jsonb);
              else
                select coalesce(jsonb_object_agg(current.key, current.value), '{}'::jsonb)
                  into v_utm
                  from jsonb_each(v_utm) current
                 where v_candidate.utm -> current.key = current.value;
              end if;
            end if;
          end loop;

          if v_candidate_count > 0 then
            update public.meta_ads_click_refs
               set contact_id = p_contact_id
             where id = v_click_id
               and organization_id = p_organization_id
               and matched_at is null
               and contact_id is null;
            if found then
              v_source_kind := 'click_time';
              v_outcome := 'applied';
              v_source_before := v_contact_source;
              v_origin := jsonb_build_object(
                'ad_platform', 'site',
                'ad_source_id', null,
                'origem', 'site',
                'origem_capturada_em', v_now,
                'origem_inferida_por', 'horario',
                'origem_inferida_source_anterior', v_source_before
              ) || v_utm;
              perform public.fn_estampar_atribuicao_de_anuncio(
                p_organization_id, p_contact_id, 'site', v_origin
              );
            end if;
          end if;
        end if;
      end if;
    end if;

    if v_source_kind in ('marker','ref') and v_utm <> '{}'::jsonb then
      v_origin := jsonb_build_object(
        'ad_platform', 'site',
        'ad_source_id', null,
        'origem', 'site',
        'origem_capturada_em', v_now
      ) || v_utm;
      if v_utm ? 'fbclid' and length(v_utm ->> 'fbclid') <> 200 then
        v_fbc := 'fb.1.' || floor(extract(epoch from coalesce(v_click_created_at, v_now)) * 1000)::bigint::text
          || '.' || (v_utm ->> 'fbclid');
        v_origin := v_origin || jsonb_build_object('fbc', v_fbc);
      end if;
      if v_source_kind = 'marker' then
        v_origin := v_origin - 'fbc';
        if v_utm ? 'fbclid' and length(v_utm ->> 'fbclid') <> 200 then
          v_origin := v_origin || jsonb_build_object(
            'fbc', 'fb.1.' || floor(extract(epoch from v_now) * 1000)::bigint::text || '.' || (v_utm ->> 'fbclid')
          );
        end if;
      end if;
      perform public.fn_estampar_atribuicao_de_anuncio(
        p_organization_id, p_contact_id, 'site', v_origin
      );
      v_outcome := 'applied';
    end if;

    if v_reverted_contact is not null then
      select case
          when jsonb_typeof(c.source_metadata -> 'origem_inferida_source_anterior') = 'string'
            then c.source_metadata ->> 'origem_inferida_source_anterior'
          else null
        end
        into v_source_before
        from public.contacts c
       where c.id = v_reverted_contact
         and c.organization_id = p_organization_id
         and c.source_metadata ->> 'origem_inferida_por' = 'horario'
       for update;
      if found then
        v_source_before := coalesce(v_source_before, 'whatsapp');
        update public.contacts c
           set source = v_source_before,
               source_metadata = (
                 select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
                   from jsonb_each(coalesce(c.source_metadata, '{}'::jsonb)) e
                  where e.key not in ('ad_platform','ad_source_id','origem','origem_capturada_em',
                                      'origem_inferida_por','origem_inferida_source_anterior')
                    and e.key not like 'utm_%'
               )
         where c.id = v_reverted_contact
           and c.organization_id = p_organization_id
           and c.source_metadata ->> 'origem_inferida_por' = 'horario';

        update public.crm_leads l
           set source = v_source_before,
               source_metadata = (
                 select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
                   from jsonb_each(coalesce(l.source_metadata, '{}'::jsonb)) e
                  where e.key not in ('ad_platform','ad_source_id','origem','origem_capturada_em',
                                      'origem_inferida_por','origem_inferida_source_anterior')
                    and e.key not like 'utm_%'
               ),
               tags = array_remove(coalesce(l.tags, '{}'::text[]), 'Site')
         where l.organization_id = p_organization_id
           and l.contact_id = v_reverted_contact
           and l.source_metadata ->> 'origem_inferida_por' = 'horario';
      else
        v_reverted_contact := null;
      end if;
    end if;

    if v_outcome = 'not_applicable' and v_contact_metadata ->> 'ad_platform' is not null then
      v_outcome := 'already_attributed';
    end if;
  end if;

  -- A later inbound message must not produce any receipt or origin side effect.
  if v_outcome = 'not_first_inbound' then
    return jsonb_build_object(
      'status', v_outcome,
      'source_kind', null,
      'click_ref_id', null,
      'reverted_contact_id', null,
      'utm', '{}'::jsonb,
      'replayed', false
    );
  end if;

  insert into public.telegram_origin_receipts (
    organization_id, event_id, archive_id, channel_session_id, message_id, contact_id,
    outcome, source_kind, click_ref_id, reverted_contact_id, utm
  ) values (
    p_organization_id, p_event_id, p_archive_id, p_channel_session_id, p_message_id, p_contact_id,
    v_outcome, v_source_kind, v_click_id, v_reverted_contact, coalesce(v_utm, '{}'::jsonb)
  );

  return jsonb_build_object(
    'status', v_outcome,
    'source_kind', v_source_kind,
    'click_ref_id', v_click_id,
    'reverted_contact_id', v_reverted_contact,
    'utm', coalesce(v_utm, '{}'::jsonb),
    'replayed', false
  );
end;
$$;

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
    raise exception 'telegram_lead_archive_not_processed' using errcode = 'PT409';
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
      raise exception 'telegram_lead_plan_stale' using errcode = 'PT409';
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
          raise exception 'telegram_lead_reopen_plan_stale' using errcode = 'PT409';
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
        raise exception 'telegram_lead_creation_state_stale' using errcode = 'PT409';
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

create or replace function public.fn_telegram_entry_campaign_claimed(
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
  v_event_payload jsonb;
  v_body jsonb;
  v_text text;
  v_bot_id text;
  v_session_metadata jsonb;
  v_org_settings jsonb;
  v_contact_is_personal boolean;
  v_contact_authorized_at timestamptz;
  v_contact_ai_opt_out boolean;
  v_existing public.telegram_entry_campaign_receipts;
  v_campaign jsonb;
  v_campaigns jsonb;
  v_campaign_id text;
  v_match_type text;
  v_match_value text;
  v_normalized_text text;
  v_normalized_value text;
  v_candidate_agent_id uuid;
  v_agent_id uuid;
  v_agent_is_available boolean := false;
  v_outcome text;
  v_authorization_result text := 'not_attempted';
  v_agent_result text := 'not_requested';
  v_updated_contact uuid;
  v_updated_conversation uuid;
  v_current_conversation_agent uuid;
begin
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
    raise exception 'telegram_entry_campaign_event_scope_mismatch' using errcode = '23503';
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
    raise exception 'telegram_entry_campaign_archive_not_processed' using errcode = 'PT409';
  end if;
  if jsonb_typeof(v_body) is distinct from 'object'
     or jsonb_typeof(v_body -> 'message') is distinct from 'object'
     or v_body #>> '{message,chat,type}' is distinct from 'private'
     or v_body #> '{message,from,is_bot}' = 'true'::jsonb
     or jsonb_typeof(v_body #> '{message,text}') is distinct from 'string' then
    raise exception 'telegram_entry_campaign_archive_message_invalid' using errcode = '23503';
  end if;

  select s.telegram_bot_id, s.metadata into v_bot_id, v_session_metadata
    from public.channel_sessions s
   where s.id = p_channel_session_id
     and s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and s.archived_at is null
   for share;
  if not found or nullif(v_bot_id, '') is null then
    raise exception 'telegram_entry_campaign_session_mismatch' using errcode = '23503';
  end if;

  select m.body into v_text
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id
     and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id
     and c.channel = 'telegram'
     and c.channel_session_id = p_channel_session_id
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
   for share of m;
  if not found then
    raise exception 'telegram_entry_campaign_message_scope_mismatch' using errcode = '23503';
  end if;

  select * into v_existing
    from public.telegram_entry_campaign_receipts r
   where r.organization_id = p_organization_id
     and r.event_id = p_event_id;
  if found then
    if v_existing.archive_id <> p_archive_id
       or v_existing.channel_session_id <> p_channel_session_id
       or v_existing.message_id <> p_message_id
       or v_existing.contact_id <> p_contact_id
       or v_existing.conversation_id <> p_conversation_id then
      raise exception 'telegram_entry_campaign_receipt_scope_mismatch' using errcode = '23503';
    end if;
    return jsonb_build_object(
      'status', v_existing.outcome,
      'campaign_id', v_existing.campaign_id,
      'candidate_agent_id', v_existing.candidate_agent_id,
      'authorization_result', v_existing.authorization_result,
      'agent_result', v_existing.agent_result,
      'replayed', true
    );
  end if;

  select o.settings into v_org_settings
    from public.organizations o
   where o.id = p_organization_id
   for share;
  if not found then
    raise exception 'telegram_entry_campaign_organization_mismatch' using errcode = '23503';
  end if;

  select c.campaign_entry_agent_id into v_current_conversation_agent
    from public.conversations c
   where c.id = p_conversation_id
     and c.organization_id = p_organization_id
     and c.contact_id = p_contact_id
     and c.channel = 'telegram'
     and c.channel_session_id = p_channel_session_id
   for update;
  if not found then
    raise exception 'telegram_entry_campaign_conversation_mismatch' using errcode = '23503';
  end if;

  select c.is_personal, c.ai_authorized_at, c.ai_opt_out
    into v_contact_is_personal, v_contact_authorized_at, v_contact_ai_opt_out
    from public.contacts c
   where c.id = p_contact_id
     and c.organization_id = p_organization_id
   for update;
  if not found then
    raise exception 'telegram_entry_campaign_contact_mismatch' using errcode = '23503';
  end if;

  if v_contact_is_personal is true then
    v_outcome := 'personal_contact';
  elsif nullif(btrim(v_text), '') is null then
    v_outcome := 'empty_text';
  elsif v_session_metadata #>> '{ai_gate}' is distinct from 'allowlist' then
    v_outcome := 'gate_open';
  elsif v_contact_authorized_at is not null then
    v_outcome := 'already_authorized';
  else
    v_normalized_text := btrim(regexp_replace(
      lower(regexp_replace(normalize(v_text, NFD), U&'[\0300-\036F]', '', 'g')),
      U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+',
      ' ',
      'g'
    ));
    v_campaigns := v_org_settings -> 'campanhas_whatsapp';

    if jsonb_typeof(v_campaigns) = 'array' then
      for v_campaign in
        select c.value
          from jsonb_array_elements(v_campaigns) with ordinality as c(value, ord)
         where c.ord <= 100
         order by c.ord
      loop
        if jsonb_typeof(v_campaign) is distinct from 'object'
           or jsonb_typeof(v_campaign -> 'id') is distinct from 'string'
           or public.f_telegram_campaign_utf16_length(v_campaign ->> 'id', 64) not between 1 and 64
           or jsonb_typeof(v_campaign -> 'match') is distinct from 'object'
           or jsonb_typeof(v_campaign #> '{match,tipo}') is distinct from 'string'
           or v_campaign #>> '{match,tipo}' not in ('contains', 'starts_with')
           or jsonb_typeof(v_campaign #> '{match,valor}') is distinct from 'string'
           or public.f_telegram_campaign_utf16_length(v_campaign #>> '{match,valor}', 400) not between 3 and 400
           or (v_campaign ? 'label' and (
                 jsonb_typeof(v_campaign -> 'label') is distinct from 'string'
                 or public.f_telegram_campaign_utf16_length(v_campaign ->> 'label', 120) not between 1 and 120
               ))
           or (v_campaign ? 'segmento' and (
                 jsonb_typeof(v_campaign -> 'segmento') is distinct from 'string'
                 or public.f_telegram_campaign_utf16_length(v_campaign ->> 'segmento', 64) not between 1 and 64
               ))
           or (v_campaign ? 'agent_id' and (
                 jsonb_typeof(v_campaign -> 'agent_id') is distinct from 'string'
                 or (v_campaign ->> 'agent_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
               ))
           or (v_campaign ? 'channel_session_id' and (
                 jsonb_typeof(v_campaign -> 'channel_session_id') is distinct from 'string'
                 or (v_campaign ->> 'channel_session_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
               )) then
          continue;
        end if;

        if v_campaign ? 'channel_session_id'
           and (v_campaign ->> 'channel_session_id')::uuid <> p_channel_session_id then
          continue;
        end if;

        v_match_type := v_campaign #>> '{match,tipo}';
        v_match_value := v_campaign #>> '{match,valor}';
        v_normalized_value := btrim(regexp_replace(
          lower(regexp_replace(normalize(v_match_value, NFD), U&'[\0300-\036F]', '', 'g')),
          U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+',
          ' ',
          'g'
        ));
        if v_normalized_value = '' then
          continue;
        end if;

        if (v_match_type = 'starts_with' and left(v_normalized_text, length(v_normalized_value)) = v_normalized_value)
           or (v_match_type = 'contains' and position(v_normalized_value in v_normalized_text) > 0) then
          v_campaign_id := v_campaign ->> 'id';
          if v_campaign ? 'agent_id' then
            v_candidate_agent_id := (v_campaign ->> 'agent_id')::uuid;
          end if;
          exit;
        end if;
      end loop;
    end if;

    if v_campaign_id is null then
      v_outcome := 'no_match';
    else
      v_outcome := 'matched';
      if v_contact_ai_opt_out is false then
        update public.contacts
           set ai_authorized_at = clock_timestamp(),
               ai_authorized_reason = 'campanha:' || v_campaign_id
         where id = p_contact_id
           and organization_id = p_organization_id
           and ai_authorized_at is null
           and ai_opt_out is false
        returning id into v_updated_contact;
        if v_updated_contact is null then
          raise exception 'telegram_entry_campaign_authorization_state_stale' using errcode = 'PT409';
        end if;
        v_authorization_result := 'granted';
      else
        v_authorization_result := 'opted_out';
      end if;

      if v_candidate_agent_id is not null then
        select a.id into v_agent_id
          from public.ai_agents a
         where a.id = v_candidate_agent_id
           and a.organization_id = p_organization_id
         for key share;
        if not found then
          v_agent_result := 'unavailable';
        else
          update public.conversations
             set campaign_entry_agent_id = v_candidate_agent_id
           where id = p_conversation_id
             and organization_id = p_organization_id
             and campaign_entry_agent_id is null
          returning id into v_updated_conversation;
          if v_updated_conversation is not null then
            v_agent_result := 'set';
          elsif v_current_conversation_agent is not null then
            v_agent_result := 'already_selected';
          else
            raise exception 'telegram_entry_campaign_agent_state_stale' using errcode = 'PT409';
          end if;
        end if;
      end if;
    end if;
  end if;

  insert into public.telegram_entry_campaign_receipts (
    organization_id, event_id, archive_id, channel_session_id, message_id,
    contact_id, conversation_id, outcome, campaign_id, candidate_agent_id,
    authorization_result, agent_result
  ) values (
    p_organization_id, p_event_id, p_archive_id, p_channel_session_id, p_message_id,
    p_contact_id, p_conversation_id, v_outcome, v_campaign_id, v_candidate_agent_id,
    v_authorization_result, v_agent_result
  );

  return jsonb_build_object(
    'status', v_outcome,
    'campaign_id', v_campaign_id,
    'candidate_agent_id', v_candidate_agent_id,
    'authorization_result', v_authorization_result,
    'agent_result', v_agent_result,
    'replayed', false
  );
end;
$$;
