-- manifest: Identify the message.received event created with a Telegram webhook claim so follow-up reactivity is not run twice.

create or replace function public.fn_tag_telegram_claimed_message_event()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_body jsonb;
  v_bot_id text;
  v_message_id uuid;
  v_claim_event_id uuid;
  v_event_rows integer;
begin
  if new.provider is distinct from 'telegram'
     or new.status is distinct from 'processed'
     or old.status is not distinct from 'processed'
     or new.valid_signature is distinct from true
     or new.organization_id is null
     or new.channel_session_id is null
     or new.processed_at is null then
    return new;
  end if;

  begin
    v_body := new.raw_body::jsonb;
  exception when invalid_text_representation then
    return new;
  end;

  if jsonb_typeof(v_body) is distinct from 'object'
     or jsonb_typeof(v_body -> 'message') is distinct from 'object'
     or v_body #>> '{message,chat,type}' is distinct from 'private'
     or v_body #> '{message,from,is_bot}' = 'true'::jsonb
     or nullif(v_body #>> '{message,text}', '') is null then
    return new;
  end if;

  select s.telegram_bot_id into v_bot_id
    from public.channel_sessions s
   where s.id = new.channel_session_id
     and s.organization_id = new.organization_id
     and s.provider = 'telegram';
  if not found or nullif(v_bot_id, '') is null then
    return new;
  end if;

  -- The message, its message.received event, and this archive settlement share
  -- transaction_timestamp(). Exact creation time distinguishes the message
  -- inserted by this update from a duplicate update that found an older row.
  select m.id into v_message_id
    from public.messages m
   where m.organization_id = new.organization_id
     and m.channel_session_id = new.channel_session_id
     and m.direction = 'inbound'
     and m.type = 'text'
     and m.created_at = new.processed_at
     and m.body = v_body #>> '{message,text}'
     and m.metadata ->> 'telegram_chat_id' = v_body #>> '{message,chat,id}'
     and m.metadata ->> 'telegram_user_id' = v_body #>> '{message,from,id}'
     and m.external_id = 'tg:' || v_bot_id || ':'
       || (v_body #>> '{message,chat,id}') || ':'
       || (v_body #>> '{message,message_id}')
   limit 1;
  if v_message_id is null then
    return new;
  end if;

  select e.id into v_claim_event_id
    from public.event_log e
   where e.organization_id = new.organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event'
     and e.entity_id = new.id
     and e.status = 'processing'
     and e.claim_token is not null
     and e.payload ->> 'provider' = 'telegram'
     and e.payload ->> 'channel_session_id' = new.channel_session_id::text;
  if v_claim_event_id is null then
    return new;
  end if;

  update public.event_log message_event
     set payload = message_event.payload || jsonb_build_object(
       'telegram_claimed_ingress_event_id', v_claim_event_id
     )
   where message_event.organization_id = new.organization_id
     and message_event.event_type = 'message.received'
     and message_event.entity_kind = 'message'
     and message_event.entity_id = v_message_id
     and message_event.created_at = new.processed_at;
  get diagnostics v_event_rows = row_count;
  if v_event_rows <> 1 then
    raise exception 'telegram_message_received_event_missing' using errcode = '23503';
  end if;

  return new;
end;
$$;

revoke all on function public.fn_tag_telegram_claimed_message_event() from public, anon, authenticated;
grant execute on function public.fn_tag_telegram_claimed_message_event() to service_role;

drop trigger if exists trg_webhook_events_tag_telegram_claimed_message on public.webhook_events_log;
create trigger trg_webhook_events_tag_telegram_claimed_message
  after update of status on public.webhook_events_log
  for each row
  execute function public.fn_tag_telegram_claimed_message_event();

comment on function public.fn_tag_telegram_claimed_message_event() is
  'Tags only message.received rows created in the same transaction as an active Telegram webhook claim, so Telegram follow-up can be claim-aware without suppressing legacy events or other consumers.';
