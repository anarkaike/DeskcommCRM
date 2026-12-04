-- manifest: **A entrada imediata, o worker e a recuperação compartilham um único evento claimável do core.** O arquivo de webhook continua sendo a cópia durável do corpo; não é uma segunda fila.

-- Reentregas do mesmo update Telegram convergem para um único evento core.
create unique index if not exists event_log_channel_ingress_idempotency_unique
  on public.event_log (organization_id, (metadata ->> 'idempotency_key'))
  where event_type = 'channel.update_received' and entity_kind = 'webhook_event';

create or replace function public.fn_telegram_ingress_idempotency_key(
  p_organization_id uuid,
  p_session_id uuid,
  p_raw_body text,
  p_archive_id uuid
) returns text
language plpgsql
security definer
stable
set search_path = ''
as $$
declare
  v_bot_id text;
  v_update_id text;
begin
  select s.telegram_bot_id into v_bot_id
    from public.channel_sessions s
   where s.id = p_session_id
     and s.organization_id = p_organization_id
     and s.provider = 'telegram';
  begin
    v_update_id := (p_raw_body::jsonb ->> 'update_id');
  exception when others then
    v_update_id := null;
  end;
  if v_bot_id ~ '^[0-9]{1,20}$' and v_update_id ~ '^[0-9]{1,20}$' then
    return 'telegram:' || v_bot_id || ':update:' || v_update_id;
  end if;
  return 'webhook_event:' || p_archive_id::text;
end;
$$;
revoke all on function public.fn_telegram_ingress_idempotency_key(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.fn_telegram_ingress_idempotency_key(uuid, uuid, text, uuid) to service_role;

create or replace function public.fn_webhook_log_enqueue_channel_ingress()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_idempotency_key text;
  v_event_rows integer;
  v_existing_archive_id uuid;
  v_existing_raw_body text;
begin
  if new.provider <> 'telegram'
     or new.organization_id is null
     or new.valid_signature is distinct from true
     or new.status <> 'received'
     or (tg_op = 'UPDATE' and old.valid_signature is not distinct from true) then
    return new;
  end if;

  v_idempotency_key := public.fn_telegram_ingress_idempotency_key(
    new.organization_id, new.channel_session_id, new.raw_body, new.id
  );

  insert into public.event_log (
    organization_id, event_type, entity_kind, entity_id, payload, metadata
  ) values (
    new.organization_id,
    'channel.update_received',
    'webhook_event',
    new.id,
    jsonb_build_object(
      'webhook_event_id', new.id,
      'channel_session_id', new.channel_session_id,
      'provider', new.provider
    ),
    jsonb_build_object(
      'source', 'telegram_webhook',
      'idempotency_key', v_idempotency_key,
      'retry_policy', jsonb_build_object('max_attempts', 8)
    )
  )
  on conflict (organization_id, (metadata ->> 'idempotency_key'))
    where event_type = 'channel.update_received' and entity_kind = 'webhook_event'
    do nothing;
  get diagnostics v_event_rows = row_count;

  -- A repeated update_id belongs to the first archive. Close a duplicate archive
  -- in this same transaction so a process killed before Next after() cannot
  -- leave an accepted, permanently unclaimable webhook_events_log row.
  if v_event_rows = 0 then
    select e.entity_id::uuid into v_existing_archive_id
      from public.event_log e
     where e.organization_id = new.organization_id
       and e.event_type = 'channel.update_received'
       and e.entity_kind = 'webhook_event'
       and e.metadata ->> 'idempotency_key' = v_idempotency_key;
    if v_existing_archive_id is null then
      raise exception 'telegram_ingress_idempotency_conflict_without_owner' using errcode = '23505';
    end if;

    if v_existing_archive_id <> new.id then
      select e.raw_body into v_existing_raw_body
        from public.webhook_events_log e
       where e.id = v_existing_archive_id
         and e.organization_id = new.organization_id
         and e.provider = 'telegram'
         and e.valid_signature is true;
      if not found then
        raise exception 'telegram_ingress_idempotency_owner_archive_missing' using errcode = '23503';
      end if;

      if v_existing_raw_body is distinct from new.raw_body then
        update public.webhook_events_log
           set status = 'error',
               error_message = 'telegram_update_idempotency_conflict_payload_mismatch',
               processed_at = now()
         where id = new.id;
      else
        update public.webhook_events_log
           set status = 'processed',
               error_message = null,
               processed_at = now()
         where id = new.id;
      end if;
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.fn_webhook_log_enqueue_channel_ingress() from public, anon, authenticated;
grant execute on function public.fn_webhook_log_enqueue_channel_ingress() to service_role;

drop trigger if exists trg_webhook_log_enqueue_channel_ingress on public.webhook_events_log;
create trigger trg_webhook_log_enqueue_channel_ingress
  after insert or update of valid_signature on public.webhook_events_log
  for each row
  when (new.provider = 'telegram' and new.valid_signature is true and new.status = 'received')
  execute function public.fn_webhook_log_enqueue_channel_ingress();

-- Pending accepted rows from earlier deployments gain their canonical core
-- event before the old replay owner is retired.
insert into public.event_log (
  organization_id, event_type, entity_kind, entity_id, payload, metadata, created_at
)
select e.organization_id,
       'channel.update_received',
       'webhook_event',
       e.id,
       jsonb_build_object(
         'webhook_event_id', e.id,
         'channel_session_id', e.channel_session_id,
         'provider', e.provider
       ),
       jsonb_build_object(
         'source', 'telegram_webhook_backfill',
         'idempotency_key', public.fn_telegram_ingress_idempotency_key(
           e.organization_id, e.channel_session_id, e.raw_body, e.id
         ),
         'retry_policy', jsonb_build_object('max_attempts', 8)
       ),
       e.received_at
  from public.webhook_events_log e
 where e.provider = 'telegram'
   and e.valid_signature is true
   and e.status = 'received'
on conflict (organization_id, (metadata ->> 'idempotency_key'))
  where event_type = 'channel.update_received' and entity_kind = 'webhook_event'
  do nothing;
