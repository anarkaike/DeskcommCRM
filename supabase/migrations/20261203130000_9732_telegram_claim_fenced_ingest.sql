-- manifest: Fences the Telegram core persistence boundary in the same transaction as each write and its message triggers.

begin;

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
    raise exception 'event_log_claim_lost' using errcode = '40001';
  end if;
end;
$$;

revoke all on function public.fn_event_log_assert_claim(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_event_log_assert_claim(uuid, uuid, uuid)
  to service_role;

comment on function public.fn_event_log_assert_claim(uuid, uuid, uuid) is
  'Locks the tenant event and fails closed unless the supplied fencing token owns its active processing claim. Call inside the same transaction as the protected writes.';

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
    raise exception 'telegram_archive_not_accepted' using errcode = '40001';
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
    raise exception 'telegram_connection_inactive' using errcode = '40001';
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

  -- This unique constraint is deferrable in existing installations. Force it
  -- now so a replay can return the existing message without deferring failure
  -- until after the surrounding transaction has escaped this handler.
  begin
    set constraints public.messages_org_external_id_unique immediate;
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
    raise exception 'telegram_archive_settle_lost' using errcode = '40001';
  end if;

  return jsonb_build_object(
    'status', v_result,
    'contact_id', v_contact_id,
    'conversation_id', v_conversation_id,
    'message_id', v_message_id
  );
end;
$$;

revoke all on function public.fn_telegram_ingest_claimed(
  uuid, uuid, uuid, uuid, uuid, text, text, text, text, timestamptz, text
) from public, anon, authenticated;
grant execute on function public.fn_telegram_ingest_claimed(
  uuid, uuid, uuid, uuid, uuid, text, text, text, text, timestamptz, text
) to service_role;

comment on function public.fn_telegram_ingest_claimed(
  uuid, uuid, uuid, uuid, uuid, text, text, text, text, timestamptz, text
) is
  'Fenced Telegram core persistence. Locks the event claim, validates archive/session/connection tenant scope, then commits contact, conversation, message triggers and archive closure as one transaction.';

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
    raise exception 'telegram_archive_not_accepted' using errcode = '40001';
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
    raise exception 'telegram_archive_settle_lost' using errcode = '40001';
  end if;

  return jsonb_build_object('status', 'ignored', 'reason', v_reason);
end;
$$;

revoke all on function public.fn_telegram_ignore_claimed(uuid, uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.fn_telegram_ignore_claimed(uuid, uuid, uuid, uuid, uuid)
  to service_role;

comment on function public.fn_telegram_ignore_claimed(uuid, uuid, uuid, uuid, uuid) is
  'Fenced terminal handling for accepted Telegram updates that the v1 private-text parser intentionally does not ingest.';

notify pgrst, 'reload schema';

commit;
