-- manifest: Reads the immutable Telegram response decision under the current webhook claim so retries reuse, rather than recompute, the owner.

begin;

create or replace function public.fn_telegram_read_inbound_decision_claimed(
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
  v_decision public.telegram_inbound_response_decisions%rowtype;
  v_intent public.event_log%rowtype;
begin
  if p_event_id is null or p_claim_token is null or p_organization_id is null
     or p_archive_id is null or p_channel_session_id is null
     or p_message_id is null or p_contact_id is null or p_conversation_id is null then
    raise exception 'telegram_inbound_decision_read_input_invalid' using errcode = '22023';
  end if;

  -- Retain the event lock through receipt validation so reclaim cannot race the read.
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
    raise exception 'telegram_inbound_decision_read_event_scope_mismatch' using errcode = '23503';
  end if;

  select d.* into v_decision
    from public.telegram_inbound_response_decisions d
   where d.organization_id = p_organization_id
     and d.message_id = p_message_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_decision.event_id is distinct from p_event_id
     or v_decision.archive_id is distinct from p_archive_id
     or v_decision.channel_session_id is distinct from p_channel_session_id
     or v_decision.contact_id is distinct from p_contact_id
     or v_decision.conversation_id is distinct from p_conversation_id then
    raise exception 'telegram_inbound_decision_read_scope_mismatch' using errcode = '23503';
  end if;

  perform 1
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
    raise exception 'telegram_inbound_decision_read_archive_invalid' using errcode = '23503';
  end if;

  perform 1
    from public.messages m
   where m.id = p_message_id
     and m.organization_id = p_organization_id
     and m.contact_id = p_contact_id
     and m.conversation_id = p_conversation_id
     and m.channel_session_id = p_channel_session_id
     and m.direction = 'inbound'
   for share;
  if not found then
    raise exception 'telegram_inbound_decision_read_message_scope_mismatch' using errcode = '23503';
  end if;

  select e.* into v_intent
    from public.event_log e
   where e.id = v_decision.intent_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'telegram.inbound_response_intent'
     and e.entity_kind = 'message'
     and e.entity_id = p_message_id
   for share;
  if not found
     or v_intent.payload ->> 'decision_id' is distinct from v_decision.id::text
     or v_intent.payload ->> 'source_event_id' is distinct from p_event_id::text
     or v_intent.payload ->> 'owner' is distinct from v_decision.owner
     or v_intent.payload ->> 'intent_kind' is distinct from v_decision.intent_kind
     or v_intent.payload ->> 'intent_idempotency_key' is distinct from v_decision.intent_idempotency_key
     or v_intent.payload -> 'intent_payload' is distinct from v_decision.intent_payload then
    raise exception 'telegram_inbound_decision_read_intent_mismatch' using errcode = '23503';
  end if;

  return jsonb_build_object(
    'status', 'found',
    'decision_id', v_decision.id,
    'owner', v_decision.owner,
    'decision_context', v_decision.decision_context,
    'intent_kind', v_decision.intent_kind,
    'intent_idempotency_key', v_decision.intent_idempotency_key,
    'intent_payload', v_decision.intent_payload,
    'intent_event_id', v_decision.intent_event_id,
    'intent_event_status', v_intent.status,
    'created_at', v_decision.created_at
  );
end;
$$;

revoke all on function public.fn_telegram_read_inbound_decision_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_read_inbound_decision_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid
) to service_role;

comment on function public.fn_telegram_read_inbound_decision_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid
) is
  'Reads the immutable Telegram owner/intent receipt under the active webhook claim; retries reuse the persisted decision and never infer it from current state.';

notify pgrst, 'reload schema';

commit;
