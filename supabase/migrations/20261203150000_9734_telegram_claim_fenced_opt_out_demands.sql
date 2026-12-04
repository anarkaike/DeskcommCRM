-- manifest: Closes open customer demands from Telegram STOP under the source event claim, through the canonical fn_demanda_encerrar contract.

begin;

create unique index if not exists api_audit_telegram_demand_closed_event_unique
  on public.api_audit_log (
    organization_id,
    resource_id,
    (metadata ->> 'telegram_event_id')
  )
  where action = 'demanda.encerrada'
    and resource_type = 'demanda'
    and metadata ? 'telegram_event_id';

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
    raise exception 'telegram_archive_not_processed' using errcode = '40001';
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
    exception when sqlstate '40001' then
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

revoke all on function public.fn_telegram_opt_out_demands_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid
) from public, anon, authenticated;
grant execute on function public.fn_telegram_opt_out_demands_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid
) to service_role;

comment on function public.fn_telegram_opt_out_demands_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid
) is
  'Closes Telegram STOP demands under the source event claim, delegating state and activity to fn_demanda_encerrar and writing an idempotent event-scoped audit. CRM lead closures remain a separate fenced effect.';

notify pgrst, 'reload schema';

commit;
