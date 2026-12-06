-- manifest: Keep Telegram follow-up owner precedence aligned with the shared inbound pipeline when menu or human gates are also active.

begin;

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

  -- The canonical inbound pipeline advances an eligible follow-up before
  -- the menu/agent response path. Human ownership vetoes menu/agent, not an
  -- already matched follow-up reply.
  if p_decision_context ->> 'match_reply' = 'turn'
     and p_decision_context ->> 'response_eligible' = 'yes' then
    v_expected_owner := 'followup';
  elsif p_decision_context ->> 'human_gate' = 'owns' then
    v_expected_owner := 'human';
  elsif p_decision_context ->> 'menu_gate' = 'handled' then
    v_expected_owner := 'menu';
  elsif p_decision_context ->> 'response_eligible' = 'no' then
    v_expected_owner := 'none';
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

revoke all on function public.fn_telegram_decide_inbound_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_decide_inbound_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, jsonb, jsonb)
  to service_role;
comment on function public.fn_telegram_decide_inbound_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, text, jsonb, jsonb) is
  'Persists the precomputed Telegram response owner and one durable event-log intent under the active webhook claim; replay must match the original decision and intent.';

create or replace function public.fn_telegram_match_reply_batch_decide_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_steps jsonb,
  p_decision_context jsonb,
  p_intent jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item jsonb;
  v_step jsonb;
  v_patch jsonb;
  v_enrollment_id uuid;
  v_revision bigint;
  v_saved_reply jsonb;
  v_saved_contact_id uuid;
  v_saved_value text;
  v_config_save_to jsonb;
  v_expected_key text;
  v_repeat_index text;
  v_previous_id text := null;
  v_step_count integer;
  v_seen integer := 0;
  v_message_sent_at timestamptz;
  v_inbound_phone text;
  v_body jsonb;
  v_receipt_found boolean;
  v_allowed_contact_ids uuid[];
  v_contact_id uuid;
  v_enrollment public.followup_enrollments%rowtype;
  v_existing_decision public.telegram_inbound_response_decisions%rowtype;
  v_existing_step public.followup_enrollment_events%rowtype;
  v_decision_found boolean;
  v_existing_step_count integer;
  v_total_event_count integer;
  v_step_result jsonb;
  v_decision_result jsonb;
  v_revisions jsonb := '[]'::jsonb;
  v_enrollment_ids jsonb := '[]'::jsonb;
  v_revision_result bigint;
begin
  if p_event_id is null or p_claim_token is null or p_organization_id is null
     or p_archive_id is null or p_channel_session_id is null or p_message_id is null
     or p_contact_id is null or p_conversation_id is null
     or jsonb_typeof(p_steps) is distinct from 'array'
     or jsonb_typeof(p_decision_context) is distinct from 'object'
     or jsonb_typeof(p_intent) is distinct from 'object'
     or jsonb_typeof(p_intent -> 'payload') is distinct from 'object' then
    raise exception 'telegram_match_reply_batch_input_invalid' using errcode = '22023';
  end if;

  if jsonb_array_length(p_steps) < 1 or jsonb_array_length(p_steps) > 100 then
    raise exception 'telegram_match_reply_batch_input_invalid' using errcode = '22023';
  end if;

  v_step_count := jsonb_array_length(p_steps);
  if p_decision_context - 'version' - 'match_reply' - 'menu_gate' - 'human_gate' - 'response_eligible' <> '{}'::jsonb
     or not (p_decision_context ?& array['version', 'match_reply', 'menu_gate', 'human_gate', 'response_eligible'])
     or p_decision_context ->> 'version' is distinct from '1'
     or p_decision_context ->> 'match_reply' is distinct from 'turn'
     or (
       p_decision_context ->> 'menu_gate' is distinct from 'handled'
       and p_decision_context ->> 'menu_gate' is distinct from 'not_handled'
     )
     or (
       p_decision_context ->> 'human_gate' is distinct from 'owns'
       and p_decision_context ->> 'human_gate' is distinct from 'not_pending'
     )
     or p_decision_context ->> 'response_eligible' is distinct from 'yes'
     or p_intent - 'kind' - 'idempotency_key' - 'payload' <> '{}'::jsonb
     or not (p_intent ?& array['kind', 'idempotency_key', 'payload'])
     or p_intent ->> 'kind' is distinct from 'followup_turn'
     or p_intent ->> 'idempotency_key' is distinct from 'telegram-response:' || p_message_id::text
     or p_intent #>> '{payload,inbound_message_id}' is distinct from p_message_id::text
     or not public.fn_telegram_followup_payload_contract_ok(p_intent -> 'payload') then
    raise exception 'telegram_match_reply_batch_context_invalid' using errcode = '22023';
  end if;

  if jsonb_array_length(p_intent #> '{payload,followup_enrollment_ids}') <> v_step_count
     or octet_length(p_decision_context::text) > 2048
     or octet_length(p_intent::text) > 16384 then
    raise exception 'telegram_match_reply_batch_context_invalid' using errcode = '22023';
  end if;

  -- Hold the webhook claim for the whole transaction. Then preserve 9749's
  -- archive -> message -> service-contact -> enrollment lock order.
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  perform 1
    from public.webhook_events_log w
   where w.id = p_archive_id and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id and w.provider = 'telegram'
     and w.status = 'processed' and w.valid_signature is true and w.raw_body is not null
   for share;
  if not found then
    raise exception 'telegram_match_reply_batch_archive_invalid' using errcode = '23503';
  end if;

  select w.raw_body::jsonb into v_body
    from public.webhook_events_log w
   where w.id = p_archive_id and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id and w.provider = 'telegram'
     and w.status = 'processed' and w.valid_signature is true and w.raw_body is not null
   for share;
  if not found
     or jsonb_typeof(v_body) is distinct from 'object'
     or v_body #>> '{message,chat,type}' is distinct from 'private'
     or v_body #>> '{message,text}' is null
     or v_body #>> '{message,from,is_bot}' = 'true' then
    raise exception 'telegram_match_reply_batch_archive_scope_mismatch' using errcode = '23503';
  end if;

  select m.sent_at, c0.phone_number
    into v_message_sent_at, v_inbound_phone
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id and c.channel = 'telegram'
    join public.channel_sessions s
      on s.id = m.channel_session_id and s.organization_id = m.organization_id
     and s.provider = 'telegram'
    join public.contacts c0
      on c0.id = p_contact_id and c0.organization_id = m.organization_id
     and c0.is_merged_into is null
   where m.id = p_message_id and m.organization_id = p_organization_id
     and m.contact_id = p_contact_id and m.conversation_id = p_conversation_id
     and m.channel_session_id = p_channel_session_id and m.direction = 'inbound'
     and m.type = 'text' and m.body = v_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_body #>> '{message,chat,id}'
     and m.external_id = 'tg:' || s.telegram_bot_id || ':'
       || (v_body #>> '{message,chat,id}') || ':' || (v_body #>> '{message,message_id}')
   for update of m;
  if not found or v_message_sent_at is null then
    raise exception 'telegram_match_reply_batch_message_invalid' using errcode = '23503';
  end if;

  select coalesce(array_agg(c.id order by c.id), array[]::uuid[])
    into v_allowed_contact_ids
    from public.contacts c
   where c.organization_id = p_organization_id and c.is_merged_into is null
     and (
       c.id = p_contact_id
       or exists (
         select 1
           from unnest(public.fn_telefone_variantes(v_inbound_phone)) inbound_phone(value)
           join unnest(public.fn_telefone_variantes(c.phone_number)) candidate_phone(value)
             on candidate_phone.value = inbound_phone.value
       )
       or exists (
         select 1
           from public.contact_phones cp
           join unnest(public.fn_telefone_variantes(v_inbound_phone)) inbound_phone(value)
             on inbound_phone.value = regexp_replace(coalesce(cp.phone_number, ''), '\D', '', 'g')
          where cp.organization_id = c.organization_id and cp.contact_id = c.id
       )
     );
  if not (p_contact_id = any(v_allowed_contact_ids)) then
    raise exception 'telegram_match_reply_batch_contact_invalid' using errcode = '23503';
  end if;

  perform 1 from public.telegram_origin_receipts r
   where r.organization_id = p_organization_id and r.event_id = p_event_id
     and r.archive_id = p_archive_id and r.channel_session_id = p_channel_session_id
     and r.message_id = p_message_id and r.contact_id = p_contact_id
     and r.outcome <> 'personal_contact'
   for share;
  v_receipt_found := found;
  if not v_receipt_found or not exists (
    select 1 from public.event_log e
     where e.organization_id = p_organization_id and e.event_type = 'message.received'
       and e.entity_kind = 'message' and e.entity_id = p_message_id
       and e.payload ->> 'telegram_claimed_ingress_event_id' = p_event_id::text
  ) then
    raise exception 'telegram_match_reply_batch_receipt_invalid' using errcode = '23503';
  end if;

  -- Validate sorted IDs and exact correspondence before taking any enrollment
  -- lock. This also creates the canonical IDs recorded in the one intent.
  for v_item in select value from jsonb_array_elements(p_steps) loop
    if jsonb_typeof(v_item) is distinct from 'object'
       or v_item - 'enrollment_id' - 'revision' - 'patch' - 'step' - 'saved_reply' <> '{}'::jsonb
       or not (v_item ?& array['enrollment_id', 'revision', 'patch', 'step'])
       or v_item ->> 'enrollment_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or v_item ->> 'revision' !~ '^[0-9]+$'
       or jsonb_typeof(v_item -> 'patch') is distinct from 'object'
       or jsonb_typeof(v_item -> 'step') is distinct from 'object'
       or (v_item -> 'step') - 'node_id' - 'event_type' - 'payload' <> '{}'::jsonb
       or jsonb_typeof(v_item #> '{step,payload}') is distinct from 'object'
       or (v_item #> '{step,payload}') - 'inbound_message_id' - 'applied_patch' <> '{}'::jsonb
       or nullif(v_item #>> '{step,node_id}', '') is null
       or v_item #>> '{step,event_type}' is distinct from 'inbound_woke'
       or v_item #>> '{step,payload,inbound_message_id}' is distinct from p_message_id::text
       or v_item #> '{step,payload,applied_patch}' is distinct from v_item -> 'patch'
       or (v_item ? 'saved_reply' and (
         jsonb_typeof(v_item -> 'saved_reply') is distinct from 'object'
         or (v_item -> 'saved_reply') - 'save_to' - 'value' <> '{}'::jsonb
         or not ((v_item -> 'saved_reply') ?& array['save_to', 'value'])
         or jsonb_typeof(v_item #> '{saved_reply,save_to}') is distinct from 'object'
         or (v_item #> '{saved_reply,save_to}') - 'kind' - 'key' <> '{}'::jsonb
         or not ((v_item #> '{saved_reply,save_to}') ? 'kind')
         or jsonb_typeof(v_item #> '{saved_reply,save_to,kind}') is distinct from 'string'
         or jsonb_typeof(v_item #> '{saved_reply,value}') is distinct from 'string'
         or octet_length(v_item #>> '{saved_reply,value}') > 32768
         or (v_item #>> '{saved_reply,save_to,kind}' = 'contact_name'
             and (v_item #> '{saved_reply,save_to}') ? 'key')
         or (v_item #>> '{saved_reply,save_to,kind}' = 'lead_custom'
             and (v_item #>> '{saved_reply,save_to,key}') !~ '^[a-zA-Z][a-zA-Z0-9_{}]{0,59}$')
         or v_item #>> '{saved_reply,save_to,kind}' not in ('contact_name', 'lead_custom')
       )) then
      raise exception 'telegram_match_reply_batch_step_invalid' using errcode = '22023';
    end if;

    v_enrollment_id := (v_item ->> 'enrollment_id')::uuid;
    if v_previous_id is not null and v_enrollment_id::text <= v_previous_id then
      raise exception 'telegram_match_reply_batch_ids_unsorted_or_duplicate' using errcode = '22023';
    end if;
    v_previous_id := v_enrollment_id::text;
    v_revision := (v_item ->> 'revision')::bigint;
    if v_revision < 0 then
      raise exception 'telegram_match_reply_batch_revision_invalid' using errcode = '22023';
    end if;

    if p_intent #>> array['payload', 'followup_enrollment_ids', (v_seen)::text] is distinct from v_enrollment_id::text then
      raise exception 'telegram_match_reply_batch_intent_ids_mismatch' using errcode = '22023';
    end if;
    v_enrollment_ids := v_enrollment_ids || jsonb_build_array(v_enrollment_id::text);
    v_seen := v_seen + 1;

    if not exists (
      select 1 from public.followup_enrollments en
       where en.organization_id = p_organization_id and en.id = v_enrollment_id
         and en.contact_id = any(v_allowed_contact_ids)
    ) then
      raise exception 'telegram_match_reply_batch_enrollment_scope_mismatch' using errcode = '23503';
    end if;
  end loop;

  if p_intent #> '{payload,followup_enrollment_ids}' is distinct from v_enrollment_ids then
    raise exception 'telegram_match_reply_batch_intent_ids_mismatch' using errcode = '22023';
  end if;

  for v_contact_id in
    select contacts.id
      from (
        select p_contact_id as id
        union
        select en.contact_id
          from jsonb_array_elements(p_steps) item
          join public.followup_enrollments en
            on en.id = (item.value ->> 'enrollment_id')::uuid
           and en.organization_id = p_organization_id
      ) contacts
     order by contacts.id
  loop
    perform public.fn_service_lock(p_organization_id, v_contact_id);
  end loop;

  -- Lock every enrollment in stable order before checking replay or applying.
  -- The inbound message lock serializes concurrent attempts for this message.
  for v_item in
    select item.value
      from jsonb_array_elements(p_steps) item
     order by item.value ->> 'enrollment_id'
  loop
    v_enrollment_id := (v_item ->> 'enrollment_id')::uuid;
    v_revision := (v_item ->> 'revision')::bigint;
    select * into v_enrollment
      from public.followup_enrollments en
     where en.organization_id = p_organization_id and en.id = v_enrollment_id
     for update;
    if not found or not (v_enrollment.contact_id = any(v_allowed_contact_ids)) then
      raise exception 'telegram_match_reply_batch_enrollment_scope_mismatch' using errcode = '23503';
    end if;
  end loop;

  select d.* into v_existing_decision
    from public.telegram_inbound_response_decisions d
   where d.organization_id = p_organization_id and d.message_id = p_message_id
   for update;
  v_decision_found := found;
  select count(*) into v_total_event_count
    from public.followup_enrollment_events fe
   where fe.organization_id = p_organization_id
     and left(fe.idempotency_key, length('telegram:' || p_event_id::text || ':'))
       = 'telegram:' || p_event_id::text || ':'
     and right(fe.idempotency_key, length(':inbound_woke')) = ':inbound_woke';
  select count(*) into v_existing_step_count
    from public.followup_enrollment_events fe
    join jsonb_array_elements_text(v_enrollment_ids) ids(id)
      on fe.enrollment_id = ids.id::uuid
   where fe.organization_id = p_organization_id
     and fe.idempotency_key = 'telegram:' || p_event_id::text || ':' || fe.enrollment_id::text || ':inbound_woke';
  if v_total_event_count <> v_existing_step_count
     or (v_decision_found and v_total_event_count <> v_step_count)
     or (not v_decision_found and v_total_event_count > 0) then
    raise exception 'telegram_match_reply_batch_partial_replay' using errcode = 'PT409';
  end if;

  if v_decision_found then
    -- Replay must reproduce every original child receipt byte-for-byte; it may
    -- not reinterpret a partially matching set as a new batch.
    for v_item in select value from jsonb_array_elements(p_steps) loop
      v_enrollment_id := (v_item ->> 'enrollment_id')::uuid;
      select fe.* into v_existing_step
        from public.followup_enrollment_events fe
       where fe.organization_id = p_organization_id
         and fe.enrollment_id = v_enrollment_id
         and fe.idempotency_key = 'telegram:' || p_event_id::text || ':'
           || v_enrollment_id::text || ':inbound_woke';
      if not found
         or v_existing_step.node_id is distinct from (v_item #>> '{step,node_id}')
         or v_existing_step.event_type is distinct from 'inbound_woke'
         or v_existing_step.payload is distinct from (v_item #> '{step,payload}') then
        raise exception 'telegram_match_reply_batch_replay_conflict' using errcode = 'PT409';
      end if;
      select en.revision into v_revision_result
        from public.followup_enrollments en
       where en.organization_id = p_organization_id and en.id = v_enrollment_id;
      v_revisions := v_revisions || jsonb_build_array(jsonb_build_object(
        'enrollment_id', v_enrollment_id, 'revision', v_revision_result
      ));
    end loop;

    v_decision_result := public.fn_telegram_decide_inbound_claimed(
      p_event_id, p_claim_token, p_organization_id, p_archive_id,
      p_channel_session_id, p_message_id, p_contact_id, p_conversation_id,
      'followup', p_decision_context, p_intent
    );
    return jsonb_build_object(
      'status', 'applied', 'replayed', true,
      'owner', v_decision_result -> 'owner', 'revisions', v_revisions,
      'decision_id', v_decision_result -> 'decision_id',
      'intent_event_id', v_decision_result -> 'intent_event_id'
    );
  end if;

  -- Prevalidate the complete current set before the first patch/event write.
  for v_item in select value from jsonb_array_elements(p_steps) loop
    v_enrollment_id := (v_item ->> 'enrollment_id')::uuid;
    v_revision := (v_item ->> 'revision')::bigint;
    select * into v_enrollment
      from public.followup_enrollments en
     where en.organization_id = p_organization_id and en.id = v_enrollment_id;
    if v_enrollment.status is distinct from 'waiting_reply'
       or v_enrollment.current_node_id is distinct from (v_item #>> '{step,node_id}')
       or v_enrollment.revision is distinct from v_revision then
      raise exception 'telegram_match_reply_batch_enrollment_stale' using errcode = 'PT409';
    end if;
    if v_message_sent_at < v_enrollment.updated_at then
      raise exception 'telegram_match_reply_batch_message_before_wait' using errcode = 'PT409';
    end if;
    if not exists (
      select 1
        from public.followup_flow_versions fv
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(fv.graph -> 'nodes') = 'array' then fv.graph -> 'nodes' else '[]'::jsonb end
        ) n
       where fv.organization_id = p_organization_id and fv.id = v_enrollment.version_id
         and n ->> 'id' = v_enrollment.current_node_id and n ->> 'type' = 'match_reply'
    ) then
      raise exception 'telegram_match_reply_batch_node_invalid' using errcode = 'PT409';
    end if;
    if v_item ? 'saved_reply' then
      select n -> 'config' -> 'save_to' into v_config_save_to
        from public.followup_flow_versions fv
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(fv.graph -> 'nodes') = 'array' then fv.graph -> 'nodes' else '[]'::jsonb end
        ) n
       where fv.organization_id = p_organization_id and fv.id = v_enrollment.version_id
         and n ->> 'id' = v_enrollment.current_node_id and n ->> 'type' = 'match_reply';
      if v_config_save_to is null
         or v_config_save_to ->> 'kind' is distinct from (v_item #>> '{saved_reply,save_to,kind}') then
        raise exception 'telegram_match_reply_batch_saved_reply_target_mismatch' using errcode = 'PT409';
      end if;
      if v_config_save_to ->> 'kind' = 'lead_custom' then
        v_expected_key := v_config_save_to ->> 'key';
        if position('{{volta}}' in v_expected_key) > 0 then
          select fe.payload ->> 'repeat_index' into v_repeat_index
            from public.followup_enrollment_events fe
           where fe.organization_id = p_organization_id and fe.enrollment_id = v_enrollment_id
             and fe.payload ? 'repeat_index' and fe.payload ? 'repeat_total'
           order by fe.created_at desc, fe.id desc
           limit 1;
          if v_repeat_index is not null then
            v_expected_key := replace(v_expected_key, '{{volta}}', v_repeat_index);
          end if;
        end if;
        if (v_item #>> '{saved_reply,save_to,key}') is distinct from v_expected_key then
          raise exception 'telegram_match_reply_batch_saved_reply_target_mismatch' using errcode = 'PT409';
        end if;
      elsif (v_item #> '{saved_reply,save_to}') is distinct from v_config_save_to then
        raise exception 'telegram_match_reply_batch_saved_reply_target_mismatch' using errcode = 'PT409';
      end if;
      if regexp_replace(v_item #>> '{saved_reply,value}', '^[[:space:]]+|[[:space:]]+$', '', 'g')
         is distinct from regexp_replace(v_body #>> '{message,text}', '^[[:space:]]+|[[:space:]]+$', '', 'g') then
        raise exception 'telegram_match_reply_batch_saved_reply_value_mismatch' using errcode = 'PT409';
      end if;
    end if;
  end loop;

  for v_item in select value from jsonb_array_elements(p_steps) order by value ->> 'enrollment_id' loop
    v_enrollment_id := (v_item ->> 'enrollment_id')::uuid;
    v_revision := (v_item ->> 'revision')::bigint;
    v_patch := v_item -> 'patch';
    v_step := v_item -> 'step';
    v_step := jsonb_build_object(
      'node_id', v_step ->> 'node_id',
      'event_type', 'inbound_woke',
      'payload', v_step -> 'payload',
      'idempotency_key', 'telegram:' || p_event_id::text || ':'
        || v_enrollment_id::text || ':inbound_woke'
    );
    v_revision_result := public.fn_followup_apply_step(
      p_organization_id, v_enrollment_id, v_revision, v_patch, v_step
    );
    -- Saved answers are part of the same claim-fenced transaction as the
    -- enrollment advance and response decision. Keep PII out of the event
    -- timeline; only the canonical contact/lead field receives the value.
    if v_item ? 'saved_reply' then
      v_saved_reply := v_item -> 'saved_reply';
      v_saved_value := left(regexp_replace(v_saved_reply ->> 'value', '^[[:space:]]+|[[:space:]]+$', '', 'g'), 2000);
      if v_saved_value <> '' then
        select en.contact_id into v_contact_id
          from public.followup_enrollments en
         where en.organization_id = p_organization_id and en.id = v_enrollment_id;
        if v_saved_reply #>> '{save_to,kind}' = 'contact_name' then
          update public.contacts
             set name = v_saved_value, updated_at = now()
           where organization_id = p_organization_id and id = v_contact_id
             and not is_anonymized and is_merged_into is null;
        else
          v_saved_contact_id := null;
          select l.id into v_saved_contact_id
            from public.crm_leads l
           where l.organization_id = p_organization_id and l.contact_id = v_contact_id
           order by l.updated_at desc, l.id
           limit 1
           for update;
          if v_saved_contact_id is not null then
            update public.crm_leads
               set custom_fields = (case when jsonb_typeof(custom_fields) = 'object'
                                         then custom_fields else '{}'::jsonb end) ||
                     jsonb_build_object(v_saved_reply #>> '{save_to,key}', v_saved_value),
                   updated_at = now()
             where organization_id = p_organization_id and id = v_saved_contact_id;
          end if;
        end if;
      end if;
    end if;
    v_revisions := v_revisions || jsonb_build_array(jsonb_build_object(
      'enrollment_id', v_enrollment_id,
      'revision', v_revision_result
    ));
  end loop;

  v_decision_result := public.fn_telegram_decide_inbound_claimed(
    p_event_id, p_claim_token, p_organization_id, p_archive_id,
    p_channel_session_id, p_message_id, p_contact_id, p_conversation_id,
    'followup', p_decision_context, p_intent
  );

  return jsonb_build_object(
    'status', 'applied',
    'replayed', v_decision_result -> 'replayed',
    'owner', v_decision_result -> 'owner',
    'revisions', v_revisions,
    'decision_id', v_decision_result -> 'decision_id',
    'intent_event_id', v_decision_result -> 'intent_event_id'
  );
end;
$$;

revoke all on function public.fn_telegram_match_reply_batch_decide_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, jsonb, jsonb, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_match_reply_batch_decide_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, jsonb, jsonb, jsonb)
  to service_role;
comment on function public.fn_telegram_match_reply_batch_decide_claimed(uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, jsonb, jsonb, jsonb) is
  'Atomically validates and applies a sorted set of exact Telegram match_reply steps, saves configured contact/lead replies, and records one replay-stable owner and response intent under one webhook claim.';

notify pgrst, 'reload schema';

commit;
