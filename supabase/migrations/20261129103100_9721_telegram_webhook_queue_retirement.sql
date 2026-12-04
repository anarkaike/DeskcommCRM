-- manifest: **Migra recibos da fila antiga do Telegram ao arquivo durável do core e aposenta o cron dedicado.** Pendências recuperáveis continuam no webhook-replay; adiadas aguardam ativação da sessão.

-- The shared webhook archive is the durable replay source. Keep the old table
-- read-only-by-convention for this release as rollback evidence; a later
-- authorized migration may drop it after upgrade/restore and reader checks.
do $$
begin
  if exists (
    select 1
      from public.telegram_webhook_updates u
      left join public.telegram_bot_connections c
        on c.organization_id = u.organization_id and c.id = u.connection_id
      left join public.channel_sessions s
        on s.organization_id = u.organization_id
       and s.telegram_bot_connection_id = u.connection_id
       and s.provider = 'telegram'
     where c.id is null or s.id is null
  ) then
    raise exception 'telegram_legacy_queue_session_unresolved' using errcode = '23503';
  end if;
end
$$;

insert into public.webhook_events_log (
  organization_id, channel_session_id, provider, http_method, raw_body,
  payload_parsed, valid_signature, event_type, external_id, status, attempts,
  error_message, processed_at, received_at
)
select u.organization_id,
       s.id,
       'telegram',
       'POST',
       u.payload::text,
       u.payload,
       true,
       case when u.status = 'deferred'
         then 'telegram.legacy.deferred.' || left(u.update_type, 80)
         else 'telegram.update.' || left(u.update_type, 80)
       end,
       'tg:' || c.telegram_bot_id || ':update:' || u.update_id::text,
       case
         when u.status in ('processed', 'ignored') then 'processed'
         when u.status = 'deferred' then 'error'
         when u.status = 'error' and u.attempts >= 8 then 'dead'
         else 'received'
       end,
       u.attempts,
       case
         when u.status = 'deferred' then 'telegram_legacy_deferred_waiting_for_activation'
         when u.status = 'ignored' then 'telegram_legacy_status_ignored'
         else u.last_error
       end,
       case
         when u.status in ('processed', 'ignored') then coalesce(u.processed_at, u.received_at)
         when u.status = 'error' and u.attempts >= 8 then coalesce(u.processed_at, now())
         else null
       end,
       u.received_at
  from public.telegram_webhook_updates u
  join public.telegram_bot_connections c
    on c.organization_id = u.organization_id and c.id = u.connection_id
  join public.channel_sessions s
    on s.organization_id = u.organization_id
   and s.telegram_bot_connection_id = u.connection_id
   and s.provider = 'telegram'
 where not exists (
   select 1
     from public.webhook_events_log e
    where e.organization_id = u.organization_id
      and e.channel_session_id = s.id
      and e.provider = 'telegram'
      and (
        e.external_id = 'tg:' || c.telegram_bot_id || ':update:' || u.update_id::text
        or e.payload_parsed ->> 'update_id' = u.update_id::text
      )
 );

-- This is the only state the old queue represented that the core archive did
-- not already express: wait until the paused bot is explicitly reactivated.
-- The activation path releases only these marked rows to webhook-replay.
-- Do not drop the legacy table here: the app and scheduler no longer consume
-- it, while retaining it permits a controlled rollback/forensic comparison.
