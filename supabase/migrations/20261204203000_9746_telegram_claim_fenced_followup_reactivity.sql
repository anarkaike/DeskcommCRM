-- manifest: Fence Telegram follow-up enrollment effects with the original webhook claim and source receipt.

create or replace function public.fn_telegram_followup_apply_step_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_enrollment_id uuid,
  p_revision bigint,
  p_patch jsonb,
  p_step jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_body jsonb;
  v_receipt public.telegram_origin_receipts;
  v_enrollment public.followup_enrollments;
  v_existing public.followup_enrollment_events;
  v_step jsonb;
  v_contact_id uuid;
  v_node_id text;
  v_event_type text;
  v_idempotency_key text;
  v_revision bigint;
  v_message_found boolean := false;
begin
  if p_event_id is null
     or p_claim_token is null
     or p_organization_id is null
     or p_archive_id is null
     or p_channel_session_id is null
     or p_message_id is null
     or p_contact_id is null
     or p_conversation_id is null
     or p_enrollment_id is null
     or p_step is null
     or jsonb_typeof(p_step) is distinct from 'object'
     or jsonb_typeof(coalesce(p_step -> 'payload', '{}'::jsonb)) is distinct from 'object'
     or (p_patch is not null and jsonb_typeof(p_patch) is distinct from 'object') then
    raise exception 'telegram_followup_input_invalid' using errcode = '22023';
  end if;

  v_node_id := nullif(p_step ->> 'node_id', '');
  v_event_type := nullif(p_step ->> 'event_type', '');
  if v_node_id is null
     or v_event_type is null
     or v_event_type not in (
       'reactivity_personal', 'reactivity_opted_out', 'reactivity_replied',
       'inbound_woke', 'inbound_de_robo_ignorado',
       'reactivity_handoff_cancel', 'handoff_paused', 'handoff_resumed'
     ) then
    raise exception 'telegram_followup_step_invalid' using errcode = '22023';
  end if;

  v_idempotency_key := 'telegram:' || p_event_id::text || ':'
    || p_enrollment_id::text || ':' || v_event_type;

  -- Keep the webhook claim row locked for the whole transaction. A reclaimer
  -- cannot replace the token between this check and the enrollment write.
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
    raise exception 'telegram_followup_event_scope_mismatch' using errcode = '23503';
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
  if not found
     or jsonb_typeof(v_body) is distinct from 'object'
     or v_body #>> '{message,chat,type}' is distinct from 'private'
     or v_body #> '{message,from,is_bot}' = 'true'::jsonb then
    raise exception 'telegram_followup_archive_scope_mismatch' using errcode = '23503';
  end if;

  select true into v_message_found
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
     and m.external_id = 'tg:' || s.telegram_bot_id || ':'
       || (v_body #>> '{message,chat,id}') || ':'
       || (v_body #>> '{message,message_id}')
   for share of m, c;
  if v_message_found is distinct from true then
    raise exception 'telegram_followup_message_scope_mismatch' using errcode = '23503';
  end if;

  select * into v_receipt
    from public.telegram_origin_receipts r
   where r.organization_id = p_organization_id
     and r.event_id = p_event_id
     and r.archive_id = p_archive_id
     and r.channel_session_id = p_channel_session_id
     and r.message_id = p_message_id
     and r.contact_id = p_contact_id
     and r.outcome <> 'personal_contact'
   for share;
  if not found then
    raise exception 'telegram_followup_origin_receipt_missing' using errcode = '23503';
  end if;

  if not exists (
    select 1
      from public.event_log message_event
     where message_event.organization_id = p_organization_id
       and message_event.event_type = 'message.received'
       and message_event.entity_kind = 'message'
       and message_event.entity_id = p_message_id
       and message_event.payload ->> 'telegram_claimed_ingress_event_id' = p_event_id::text
  ) then
    raise exception 'telegram_followup_message_event_scope_mismatch' using errcode = '23503';
  end if;

  -- Match fn_followup_patch's lock order: contact service lock, then enrollment.
  select en.contact_id into v_contact_id
    from public.followup_enrollments en
   where en.organization_id = p_organization_id
     and en.id = p_enrollment_id;
  if not found or v_contact_id is distinct from p_contact_id then
    raise exception 'telegram_followup_enrollment_scope_mismatch' using errcode = '23503';
  end if;
  perform public.fn_service_lock(p_organization_id, p_contact_id);
  select * into v_enrollment
    from public.followup_enrollments en
   where en.organization_id = p_organization_id
     and en.id = p_enrollment_id
   for update;
  if not found or v_enrollment.contact_id is distinct from p_contact_id then
    raise exception 'telegram_followup_enrollment_scope_mismatch' using errcode = '23503';
  end if;

  select * into v_existing
    from public.followup_enrollment_events fe
   where fe.organization_id = p_organization_id
     and fe.enrollment_id = p_enrollment_id
     and fe.idempotency_key = v_idempotency_key;
  if found then
    if v_existing.node_id is distinct from v_node_id
       or v_existing.event_type is distinct from v_event_type
       or v_existing.payload is distinct from coalesce(p_step -> 'payload', '{}'::jsonb) then
      raise exception 'telegram_followup_idempotency_scope_mismatch' using errcode = '23505';
    end if;
    return jsonb_build_object('status', 'already_applied', 'revision', v_enrollment.revision);
  end if;

  if v_enrollment.current_node_id is distinct from v_node_id
     or p_revision is null
     or v_enrollment.revision is distinct from p_revision then
    return jsonb_build_object('status', 'stale', 'revision', v_enrollment.revision);
  end if;

  v_step := jsonb_build_object(
    'node_id', v_node_id,
    'event_type', v_event_type,
    'payload', coalesce(p_step -> 'payload', '{}'::jsonb),
    'idempotency_key', v_idempotency_key
  );

  if p_patch is null then
    insert into public.followup_enrollment_events(
      organization_id, enrollment_id, node_id, event_type, payload, idempotency_key
    ) values (
      p_organization_id, p_enrollment_id, v_node_id, v_event_type,
      coalesce(p_step -> 'payload', '{}'::jsonb), v_idempotency_key
    );
    v_revision := v_enrollment.revision;
  else
    v_revision := public.fn_followup_apply_step(
      p_organization_id, p_enrollment_id, p_revision, p_patch, v_step
    );
  end if;

  return jsonb_build_object('status', 'applied', 'revision', v_revision);
end;
$$;

revoke all on function public.fn_telegram_followup_apply_step_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, bigint, jsonb, jsonb
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_followup_apply_step_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, bigint, jsonb, jsonb
) to service_role;

comment on function public.fn_telegram_followup_apply_step_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, bigint, jsonb, jsonb
) is
  'Applies one Telegram follow-up enrollment event under the current webhook claim, exact message lineage, and an atomic enrollment revision/event write.';
