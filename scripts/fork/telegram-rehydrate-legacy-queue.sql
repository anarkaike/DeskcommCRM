-- Rollback assistido Telegram — executar apenas na janela controlada descrita
-- em docs/runbooks/telegram-rollback.md. Não é migration nem roda no deploy.
-- Reidrata somente eventos ainda pendentes e deferred; processados/ignorados
-- ficam no arquivo core para não repetir efeitos externos.

begin;

create temporary table telegram_rollback_candidates on commit drop as
select e.organization_id,
       e.channel_session_id,
       s.telegram_bot_connection_id as connection_id,
       e.payload_parsed as payload,
       e.payload_parsed ->> 'update_id' as update_id_text,
       case
         when e.event_type like 'telegram.update.%'
           then substring(e.event_type from length('telegram.update.') + 1)
         else substring(e.event_type from length('telegram.legacy.deferred.') + 1)
       end as update_type,
       case
         when e.error_message = 'telegram_legacy_deferred_waiting_for_activation'
           then 'deferred'
         else 'pending'
       end as queue_status,
       e.attempts,
       e.error_message as last_error,
       e.received_at
  from public.webhook_events_log e
  left join public.channel_sessions s
    on s.id = e.channel_session_id
   and s.organization_id = e.organization_id
   and s.provider = 'telegram'
 where e.provider = 'telegram'
   and (
     (e.status = 'received'
       and e.valid_signature is true
       and e.event_type like 'telegram.update.%')
     or
     (e.status = 'error'
       and e.error_message = 'telegram_legacy_deferred_waiting_for_activation'
       and e.event_type like 'telegram.legacy.deferred.%')
   );

-- The archive row remains `received` while the core event is processing. Do
-- not copy it to the legacy queue until the core claim is quiescent: otherwise
-- both consumers can apply the same update. A terminal core event paired with
-- an open archive is also inconsistent and needs reconciliation, not replay.
do $$
declare
  v_core_status text;
begin
  select l.status into v_core_status
    from public.webhook_events_log a
    join public.event_log l
      on l.organization_id = a.organization_id
     and l.event_type = 'channel.update_received'
     and l.entity_kind = 'webhook_event'
     and l.entity_id = a.id
   where a.provider = 'telegram'
     and a.status = 'received'
     and a.valid_signature is true
     and l.status in ('processing', 'done', 'dead')
   order by case l.status when 'processing' then 1 when 'done' then 2 else 3 end
   limit 1;

  if v_core_status = 'processing' then
    raise exception 'telegram_rollback_event_processing_active'
      using detail = 'A Telegram core event is still claimed; wait for the claim to finish, then rerun the rollback reconciliation.';
  elsif v_core_status = 'done' then
    raise exception 'telegram_rollback_event_completed_archive_open'
      using detail = 'A Telegram core event is complete but its archive is still received; reconcile archive state before rollback.';
  elsif v_core_status = 'dead' then
    raise exception 'telegram_rollback_event_dead_letter_requires_review'
      using detail = 'A Telegram core event is dead-lettered while its archive remains received; review the event before rollback.';
  end if;
end
$$;

do $$
begin
  if exists (
    select 1
      from telegram_rollback_candidates c
     where c.connection_id is null
        or c.payload is null
        or jsonb_typeof(c.payload) <> 'object'
        or case
             when coalesce(c.update_id_text, '') ~ '^[0-9]{1,19}$'
               then c.update_id_text::numeric > 9223372036854775807
             else true
           end
        or coalesce(c.update_type, '') = ''
  ) then
    raise exception 'telegram_rollback_candidate_invalid'
      using detail = 'A pending Telegram archive row has no canonical connection, JSON update payload, valid update_id, or event type.';
  end if;

  if exists (
    select 1
      from telegram_rollback_candidates
     group by organization_id, connection_id, update_id_text::bigint
    having count(*) > 1
  ) then
    raise exception 'telegram_rollback_duplicate_candidates'
      using detail = 'More than one archive row maps to the same bot/update_id; reconcile the archived rows before rehydration.';
  end if;

  if exists (
    select 1
      from telegram_rollback_candidates c
      join public.telegram_webhook_updates u
        on u.connection_id = c.connection_id
       and u.update_id = c.update_id_text::bigint
     where u.organization_id is distinct from c.organization_id
        or u.payload is distinct from c.payload
        or u.update_type is distinct from c.update_type
        or u.status is distinct from c.queue_status
        or u.attempts is distinct from c.attempts
        or u.last_error is distinct from c.last_error
        or u.received_at is distinct from c.received_at
  ) then
    raise exception 'telegram_rollback_existing_update_conflict'
      using detail = 'The legacy queue already has this bot/update_id with different payload or queue state; reconcile it before rehydration.';
  end if;
end
$$;

insert into public.telegram_webhook_updates (
  organization_id, connection_id, update_id, update_type, payload,
  status, attempts, last_error, received_at
)
select c.organization_id,
       c.connection_id,
       c.update_id_text::bigint,
       c.update_type,
       c.payload,
       c.queue_status,
       c.attempts,
       c.last_error,
       c.received_at
  from telegram_rollback_candidates c
on conflict (connection_id, update_id) do nothing;

-- Emit a reconciliation count before COMMIT; only byte-for-byte equivalent
-- queue state is an idempotent match and is included in the confirmed total.
select c.queue_status,
       count(*) as candidate_count,
       count(u.id) as present_in_legacy_queue
  from telegram_rollback_candidates c
  left join public.telegram_webhook_updates u
    on u.organization_id = c.organization_id
   and u.connection_id = c.connection_id
   and u.update_id = c.update_id_text::bigint
   and u.payload = c.payload
   and u.update_type = c.update_type
   and u.status = c.queue_status
   and u.attempts = c.attempts
   and u.last_error is not distinct from c.last_error
   and u.received_at = c.received_at
 group by c.queue_status
 order by c.queue_status;

commit;
