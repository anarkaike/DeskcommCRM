-- manifest: Stores one claim-fenced, replay-stable Telegram response owner and its durable intent before any response producer enqueues work.

begin;

create table if not exists public.telegram_inbound_response_decisions (
  id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  event_id uuid not null references public.event_log(id) on delete cascade,
  archive_id uuid not null references public.webhook_events_log(id) on delete cascade,
  channel_session_id uuid not null references public.channel_sessions(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  owner text not null check (owner in ('followup', 'agent', 'menu', 'human', 'none')),
  decision_context jsonb not null check (jsonb_typeof(decision_context) = 'object'),
  intent_kind text not null check (intent_kind in ('followup_turn', 'inbound_turn', 'menu_response', 'human_handoff', 'none')),
  intent_idempotency_key text not null,
  intent_payload jsonb not null check (jsonb_typeof(intent_payload) = 'object'),
  intent_event_id uuid not null unique references public.event_log(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (organization_id, message_id),
  unique (organization_id, event_id)
);

alter table public.telegram_inbound_response_decisions enable row level security;
revoke all on public.telegram_inbound_response_decisions from public, anon, authenticated, service_role;

comment on table public.telegram_inbound_response_decisions is
  'Immutable owner and durable event-log intent for one Telegram inbound message, recorded under the webhook event claim before follow-up, agent, menu, or human response work is enqueued.';

create or replace function public.fn_telegram_decide_inbound_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_owner text,
  p_decision_context jsonb,
  p_intent jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_child_payload jsonb;
  v_expected_owner text;
  v_existing public.telegram_inbound_response_decisions%rowtype;
  v_key_count integer;
  v_decision_id uuid;
  v_intent_event_id uuid;
  v_expected_intent_kind text;
  v_intent_kind text;
  v_intent_key text;
  v_intent_payload jsonb;
begin
  if p_event_id is null
     or p_claim_token is null
     or p_organization_id is null
     or p_archive_id is null
     or p_channel_session_id is null
     or p_message_id is null
     or p_contact_id is null
     or p_conversation_id is null
     or p_owner is null
     or jsonb_typeof(p_decision_context) is distinct from 'object'
     or jsonb_typeof(p_intent) is distinct from 'object' then
    raise exception 'telegram_inbound_decision_input_invalid' using errcode = '22023';
  end if;

  select count(*) into v_key_count from jsonb_object_keys(p_decision_context);
  if v_key_count <> 5
     or not (p_decision_context ?& array['version', 'match_reply', 'menu_gate', 'human_gate', 'response_eligible'])
     or p_decision_context ->> 'version' is distinct from '1'
     or p_decision_context ->> 'match_reply' is null
     or p_decision_context ->> 'match_reply' not in ('turn', 'no_turn', 'not_applicable')
     or p_decision_context ->> 'menu_gate' is null
     or p_decision_context ->> 'menu_gate' not in ('handled', 'not_handled')
     or p_decision_context ->> 'human_gate' is null
     or p_decision_context ->> 'human_gate' not in ('owns', 'not_pending')
     or p_decision_context ->> 'response_eligible' is null
     or p_decision_context ->> 'response_eligible' not in ('yes', 'no') then
    raise exception 'telegram_inbound_decision_context_invalid' using errcode = '22023';
  end if;

  if p_decision_context ->> 'human_gate' = 'owns' then
    v_expected_owner := 'human';
  elsif p_decision_context ->> 'menu_gate' = 'handled' then
    v_expected_owner := 'menu';
  elsif p_decision_context ->> 'response_eligible' = 'no' then
    v_expected_owner := 'none';
  elsif p_decision_context ->> 'match_reply' = 'turn' then
    v_expected_owner := 'followup';
  else
    v_expected_owner := 'agent';
  end if;
  if p_owner is distinct from v_expected_owner then
    raise exception 'telegram_inbound_decision_owner_context_mismatch' using errcode = 'PT409';
  end if;

  select count(*) into v_key_count from jsonb_object_keys(p_intent);
  if v_key_count <> 3
     or not (p_intent ?& array['kind', 'idempotency_key', 'payload'])
     or jsonb_typeof(p_intent -> 'payload') is distinct from 'object' then
    raise exception 'telegram_inbound_decision_intent_invalid' using errcode = '22023';
  end if;
  v_intent_kind := p_intent ->> 'kind';
  v_intent_key := p_intent ->> 'idempotency_key';
  v_intent_payload := p_intent -> 'payload';
  v_expected_intent_kind := case p_owner
    when 'followup' then 'followup_turn'
    when 'agent' then 'inbound_turn'
    when 'menu' then 'menu_response'
    when 'human' then 'human_handoff'
    else 'none'
  end;
  if v_intent_kind is distinct from v_expected_intent_kind
     or v_intent_key is distinct from 'telegram-response:' || p_message_id::text
     or v_intent_payload ->> 'inbound_message_id' is distinct from p_message_id::text
     or octet_length(p_decision_context::text) > 2048
     or octet_length(v_intent_payload::text) > 16384 then
    raise exception 'telegram_inbound_decision_intent_mismatch' using errcode = '22023';
  end if;

  -- The event row lock protects the entire decision/outbox transaction from reclaim.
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
    raise exception 'telegram_inbound_decision_event_scope_mismatch' using errcode = '23503';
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
    raise exception 'telegram_inbound_decision_archive_invalid' using errcode = '23503';
  end if;

  perform 1
    from public.messages m
   where m.id = p_message_id
     and m.organization_id = p_organization_id
     and m.contact_id = p_contact_id
     and m.conversation_id = p_conversation_id
     and m.channel_session_id = p_channel_session_id
     and m.direction = 'inbound'
   for update;
  if not found then
    raise exception 'telegram_inbound_decision_message_scope_mismatch' using errcode = '23503';
  end if;

  select e.payload into v_child_payload
    from public.event_log e
   where e.organization_id = p_organization_id
     and e.event_type = 'message.received'
     and e.entity_kind = 'message'
     and e.entity_id = p_message_id
     and e.payload ->> 'telegram_claimed_ingress_event_id' = p_event_id::text;
  if not found then
    raise exception 'telegram_inbound_decision_message_event_mismatch' using errcode = '23503';
  end if;

  select d.* into v_existing
    from public.telegram_inbound_response_decisions d
   where d.organization_id = p_organization_id
     and d.message_id = p_message_id
   for update;
  if found then
    if v_existing.event_id is distinct from p_event_id
       or v_existing.archive_id is distinct from p_archive_id
       or v_existing.channel_session_id is distinct from p_channel_session_id
       or v_existing.contact_id is distinct from p_contact_id
       or v_existing.conversation_id is distinct from p_conversation_id
       or v_existing.owner is distinct from p_owner
       or v_existing.decision_context is distinct from p_decision_context
       or v_existing.intent_kind is distinct from v_intent_kind
       or v_existing.intent_idempotency_key is distinct from v_intent_key
       or v_existing.intent_payload is distinct from v_intent_payload then
      raise exception 'telegram_inbound_decision_conflict' using errcode = 'PT409';
    end if;
    return jsonb_build_object(
      'status', 'decided', 'owner', v_existing.owner, 'replayed', true,
      'decision_id', v_existing.id, 'intent_event_id', v_existing.intent_event_id
    );
  end if;

  v_decision_id := gen_random_uuid();
  v_intent_event_id := gen_random_uuid();
  insert into public.event_log (
    id, organization_id, event_type, entity_kind, entity_id, payload, metadata
  ) values (
    v_intent_event_id,
    p_organization_id,
    'telegram.inbound_response_intent',
    'message',
    p_message_id,
    jsonb_build_object(
      'decision_id', v_decision_id,
      'source_event_id', p_event_id,
      'webhook_event_id', p_archive_id,
      'channel_session_id', p_channel_session_id,
      'message_id', p_message_id,
      'contact_id', p_contact_id,
      'conversation_id', p_conversation_id,
      'owner', p_owner,
      'decision_context', p_decision_context,
      'intent_kind', v_intent_kind,
      'intent_idempotency_key', v_intent_key,
      'intent_payload', v_intent_payload
    ),
    jsonb_build_object(
      'source', 'telegram-claimed-ingest',
      'idempotency_key', v_intent_key,
      'decision_id', v_decision_id
    )
  );

  insert into public.telegram_inbound_response_decisions (
    id, organization_id, event_id, archive_id, channel_session_id,
    message_id, contact_id, conversation_id, owner, decision_context,
    intent_kind, intent_idempotency_key, intent_payload, intent_event_id
  ) values (
    v_decision_id, p_organization_id, p_event_id, p_archive_id, p_channel_session_id,
    p_message_id, p_contact_id, p_conversation_id, p_owner, p_decision_context,
    v_intent_kind, v_intent_key, v_intent_payload, v_intent_event_id
  );

  return jsonb_build_object(
    'status', 'decided', 'owner', p_owner, 'replayed', false,
    'decision_id', v_decision_id, 'intent_event_id', v_intent_event_id
  );
end;
$$;

revoke all on function public.fn_telegram_decide_inbound_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, jsonb, jsonb
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_decide_inbound_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, jsonb, jsonb
) to service_role;

comment on function public.fn_telegram_decide_inbound_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, jsonb, jsonb
) is
  'Persists the precomputed Telegram response owner and one durable event-log intent under the active webhook claim; replay must match the original decision and intent.';

notify pgrst, 'reload schema';

commit;
