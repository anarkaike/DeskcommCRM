-- manifest: Fences the first Telegram post-ingest write: STOP contact state and its audit commit under the active event claim, idempotently per event.

begin;

create unique index if not exists api_audit_telegram_contact_blocked_event_unique
  on public.api_audit_log (
    organization_id,
    resource_id,
    (metadata ->> 'telegram_event_id')
  )
  where action = 'contact.blocked'
    and resource_type = 'contact'
    and metadata ? 'telegram_event_id';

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
    raise exception 'telegram_archive_not_processed' using errcode = '40001';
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

revoke all on function public.fn_telegram_opt_out_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid
) from public, anon, authenticated;
grant execute on function public.fn_telegram_opt_out_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid
) to service_role;

comment on function public.fn_telegram_opt_out_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid
) is
  'Fences Telegram STOP contact blocking and its audit row under the source event claim; idempotent per event. Lead and demand closures remain separate fenced effects.';

notify pgrst, 'reload schema';

commit;
