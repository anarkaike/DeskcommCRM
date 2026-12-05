-- manifest: Persist one tenant-scoped Telegram follow-up clarification and its response intent atomically under the inbound event claim.

begin;

create table if not exists public.telegram_followup_clarifications (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  channel_session_id uuid not null references public.channel_sessions(id) on delete cascade,
  source_event_id uuid not null references public.event_log(id) on delete cascade,
  source_archive_id uuid not null references public.webhook_events_log(id) on delete cascade,
  intent_event_id uuid unique references public.event_log(id) on delete cascade,
  source_message_id uuid not null references public.messages(id) on delete cascade,
  contact_id uuid not null references public.contacts(id) on delete cascade,
  candidate_enrollment_ids uuid[] not null,
  candidate_snapshot jsonb not null check (jsonb_typeof(candidate_snapshot) = 'array'),
  question text not null check (
    length(btrim(question)) between 1 and 1600
  ),
  response_policy text not null check (response_policy = 'clarify_ambiguous'),
  policy_version bigint not null check (policy_version > 0),
  status text not null default 'pending' check (
    status in ('pending', 'resolved', 'cancelled', 'expired')
  ),
  resolution_message_id uuid references public.messages(id) on delete set null,
  resolved_enrollment_ids uuid[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check (cardinality(candidate_enrollment_ids) between 2 and 30),
  check (jsonb_array_length(candidate_snapshot) = cardinality(candidate_enrollment_ids)),
  check (expires_at > created_at),
  check (
    (status = 'pending' and resolution_message_id is null and resolved_enrollment_ids is null)
    or (status = 'resolved' and resolved_enrollment_ids is not null)
    or (status in ('cancelled', 'expired') and resolved_enrollment_ids is null)
  ),
  unique (organization_id, source_message_id),
  unique (organization_id, id)
);

create unique index if not exists telegram_followup_clarifications_one_pending_per_conversation
  on public.telegram_followup_clarifications (organization_id, conversation_id)
  where status = 'pending';

create index if not exists telegram_followup_clarifications_pending_expiry
  on public.telegram_followup_clarifications (expires_at, organization_id, conversation_id)
  where status = 'pending';

alter table public.telegram_followup_clarifications enable row level security;
revoke all on public.telegram_followup_clarifications from public, anon, authenticated, service_role;

comment on table public.telegram_followup_clarifications is
  'Tenant-scoped, replay-stable pending Telegram follow-up clarification. Stores candidate enrollment snapshots and the exact question without copying the original inbound text; writes are restricted to claim-fenced service RPCs.';

create or replace function public.fn_telegram_followup_payload_contract_ok(p_payload jsonb)
returns boolean
language plpgsql
immutable
security definer
set search_path = ''
as $$
declare
  v_id text;
  v_previous text := null;
  v_count integer := 0;
begin
  if jsonb_typeof(p_payload) is distinct from 'object'
     or p_payload ->> 'inbound_message_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;

  if p_payload - 'followup_enrollment_id' - 'inbound_message_id' = '{}'::jsonb
     and p_payload ?& array['followup_enrollment_id', 'inbound_message_id']
     and p_payload ->> 'followup_enrollment_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return true;
  end if;

  if p_payload - 'followup_enrollment_ids' - 'inbound_message_id' - 'response_policy'
       - 'response_resolution' - 'policy_version' <> '{}'::jsonb
     or not (p_payload ?& array[
       'followup_enrollment_ids', 'inbound_message_id', 'response_policy',
       'response_resolution', 'policy_version'
     ])
     or jsonb_typeof(p_payload -> 'followup_enrollment_ids') is distinct from 'array'
     or p_payload ->> 'response_policy' not in ('all_recognized', 'clarify_ambiguous', 'one_at_a_time')
     or p_payload ->> 'response_resolution' not in ('all_explicit', 'subset_explicit', 'clarification_answer', 'clarification_pending')
     or (p_payload ->> 'response_resolution' = 'clarification_pending'
       and p_payload ->> 'response_policy' <> 'clarify_ambiguous')
     or jsonb_typeof(p_payload -> 'policy_version') is distinct from 'number'
     or p_payload ->> 'policy_version' !~ '^[1-9][0-9]*$' then
    return false;
  end if;

  if jsonb_array_length(p_payload -> 'followup_enrollment_ids') < 1
     or jsonb_array_length(p_payload -> 'followup_enrollment_ids') > 100 then
    return false;
  end if;
  if p_payload ->> 'response_policy' = 'one_at_a_time'
     and jsonb_array_length(p_payload -> 'followup_enrollment_ids') <> 1 then
    return false;
  end if;
  if (p_payload ->> 'response_resolution' = 'subset_explicit'
      and p_payload ->> 'response_policy' <> 'clarify_ambiguous')
     or (p_payload ->> 'response_resolution' = 'clarification_answer'
      and p_payload ->> 'response_policy' not in ('clarify_ambiguous', 'one_at_a_time')) then
    return false;
  end if;

  for v_id in select jsonb_array_elements_text(p_payload -> 'followup_enrollment_ids') loop
    if v_id is null
       or v_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or v_id <> lower(v_id)
       or (v_previous is not null and v_id <= v_previous) then
      return false;
    end if;
    v_previous := v_id;
    v_count := v_count + 1;
  end loop;
  return v_count = jsonb_array_length(p_payload -> 'followup_enrollment_ids');
end;
$$;

revoke all on function public.fn_telegram_followup_payload_contract_ok(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_followup_payload_contract_ok(jsonb)
  to service_role;

create or replace function public.fn_telegram_open_followup_clarification_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_candidate_enrollment_ids uuid[],
  p_question text,
  p_policy_version bigint,
  p_decision_context jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_body jsonb;
  v_message_sent_at timestamptz;
  v_inbound_phone text;
  v_allowed_contact_ids uuid[];
  v_sorted_ids uuid[];
  v_candidate_snapshot jsonb := '[]'::jsonb;
  v_candidate uuid;
  v_enrollment public.followup_enrollments%rowtype;
  v_existing public.telegram_followup_clarifications%rowtype;
  v_clarification_id uuid;
  v_intent jsonb;
  v_decision jsonb;
  v_contact_id uuid;
  v_saved_policy jsonb;
begin
  if p_event_id is null or p_claim_token is null or p_organization_id is null
     or p_archive_id is null or p_channel_session_id is null or p_message_id is null
     or p_contact_id is null or p_conversation_id is null
     or p_candidate_enrollment_ids is null
     or cardinality(p_candidate_enrollment_ids) not between 2 and 30
     or p_question is null or length(btrim(p_question)) not between 1 and 1600
     or p_policy_version is null or p_policy_version < 1
     or jsonb_typeof(p_decision_context) is distinct from 'object' then
    raise exception 'telegram_followup_clarification_input_invalid' using errcode = '22023';
  end if;

  select array_agg(candidate order by candidate)
    into v_sorted_ids
    from unnest(p_candidate_enrollment_ids) as ids(candidate);
  if v_sorted_ids is distinct from p_candidate_enrollment_ids
     or cardinality(v_sorted_ids) <> cardinality(p_candidate_enrollment_ids) then
    raise exception 'telegram_followup_clarification_candidates_invalid' using errcode = '22023';
  end if;

  if p_decision_context - 'version' - 'match_reply' - 'menu_gate' - 'human_gate' - 'response_eligible' <> '{}'::jsonb
     or not (p_decision_context ?& array['version', 'match_reply', 'menu_gate', 'human_gate', 'response_eligible'])
     or p_decision_context ->> 'version' is distinct from '1'
     or p_decision_context ->> 'match_reply' is distinct from 'turn'
     or p_decision_context ->> 'menu_gate' is distinct from 'not_handled'
     or p_decision_context ->> 'human_gate' is distinct from 'not_pending'
     or p_decision_context ->> 'response_eligible' is distinct from 'yes'
     or octet_length(p_decision_context::text) > 2048 then
    raise exception 'telegram_followup_clarification_gate_invalid' using errcode = '22023';
  end if;

  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  select o.settings #> '{telegram,followup_reply}'
    into v_saved_policy
    from public.organizations o
   where o.id = p_organization_id
   for share;
  if not found
     or v_saved_policy ->> 'policy' is distinct from 'clarify_ambiguous'
     or v_saved_policy ->> 'version' is distinct from p_policy_version::text then
    raise exception 'telegram_followup_clarification_policy_stale' using errcode = 'PT409';
  end if;

  select e.payload into v_event_payload
    from public.event_log e
   where e.id = p_event_id and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event' and e.entity_id = p_archive_id;
  if not found
     or v_event_payload ->> 'provider' is distinct from 'telegram'
     or v_event_payload ->> 'channel_session_id' is distinct from p_channel_session_id::text
     or v_event_payload ->> 'webhook_event_id' is distinct from p_archive_id::text then
    raise exception 'telegram_followup_clarification_event_scope_mismatch' using errcode = '23503';
  end if;

  select w.raw_body::jsonb into v_body
    from public.webhook_events_log w
   where w.id = p_archive_id and w.organization_id = p_organization_id
     and w.channel_session_id = p_channel_session_id and w.provider = 'telegram'
     and w.status = 'processed' and w.valid_signature is true and w.raw_body is not null
   for share;
  if not found or jsonb_typeof(v_body) is distinct from 'object'
     or v_body #>> '{message,chat,type}' is distinct from 'private'
     or v_body #>> '{message,text}' is null then
    raise exception 'telegram_followup_clarification_archive_invalid' using errcode = '23503';
  end if;

  select m.sent_at, c0.phone_number
    into v_message_sent_at, v_inbound_phone
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id and c.channel = 'telegram'
     and c.id = p_conversation_id
    join public.channel_sessions s
      on s.id = m.channel_session_id and s.organization_id = m.organization_id
     and s.provider = 'telegram' and s.id = p_channel_session_id
    join public.contacts c0
      on c0.id = p_contact_id and c0.organization_id = m.organization_id
     and c0.is_merged_into is null
   where m.id = p_message_id and m.organization_id = p_organization_id
     and m.contact_id = p_contact_id and m.conversation_id = p_conversation_id
     and m.channel_session_id = p_channel_session_id and m.direction = 'inbound'
     and m.type = 'text' and m.body = v_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_body #>> '{message,chat,id}'
   for update of m;
  if not found or v_message_sent_at is null then
    raise exception 'telegram_followup_clarification_message_scope_mismatch' using errcode = '23503';
  end if;

  perform 1 from public.event_log e
   where e.organization_id = p_organization_id and e.event_type = 'message.received'
     and e.entity_kind = 'message' and e.entity_id = p_message_id
     and e.payload ->> 'telegram_claimed_ingress_event_id' = p_event_id::text;
  if not found then
    raise exception 'telegram_followup_clarification_message_event_mismatch' using errcode = '23503';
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
    raise exception 'telegram_followup_clarification_contact_invalid' using errcode = '23503';
  end if;

  for v_contact_id in
    select distinct en.contact_id
      from public.followup_enrollments en
     where en.organization_id = p_organization_id
       and en.id = any(p_candidate_enrollment_ids)
     order by en.contact_id
  loop
    perform public.fn_service_lock(p_organization_id, v_contact_id);
  end loop;

  perform 1 from public.conversations c
   where c.organization_id = p_organization_id and c.id = p_conversation_id
   for update;
  if not found then
    raise exception 'telegram_followup_clarification_conversation_missing' using errcode = '23503';
  end if;

  select c.* into v_existing
    from public.telegram_followup_clarifications c
   where c.organization_id = p_organization_id and c.source_message_id = p_message_id
   for update;
  if found then
    if v_existing.source_event_id is distinct from p_event_id
       or v_existing.source_archive_id is distinct from p_archive_id
       or v_existing.channel_session_id is distinct from p_channel_session_id
       or v_existing.contact_id is distinct from p_contact_id
       or v_existing.conversation_id is distinct from p_conversation_id
       or v_existing.candidate_enrollment_ids is distinct from p_candidate_enrollment_ids
       or v_existing.question is distinct from p_question
       or v_existing.policy_version is distinct from p_policy_version then
      raise exception 'telegram_followup_clarification_replay_conflict' using errcode = 'PT409';
    end if;
    return jsonb_build_object(
      'status', 'replayed', 'clarification_id', v_existing.id,
      'intent_event_id', v_existing.intent_event_id,
      'candidate_enrollment_ids', to_jsonb(v_existing.candidate_enrollment_ids)
    );
  end if;

  if exists (
    select 1 from public.telegram_followup_clarifications c
     where c.organization_id = p_organization_id
       and c.conversation_id = p_conversation_id and c.status = 'pending'
  ) then
    raise exception 'telegram_followup_clarification_already_pending' using errcode = 'PT409';
  end if;

  for v_candidate in select unnest(p_candidate_enrollment_ids) order by 1 loop
    select en.* into v_enrollment
      from public.followup_enrollments en
     where en.organization_id = p_organization_id and en.id = v_candidate
     for update;
    if not found or v_enrollment.status is distinct from 'waiting_reply'
       or not (v_enrollment.contact_id = any(v_allowed_contact_ids))
       or v_message_sent_at < v_enrollment.updated_at then
      raise exception 'telegram_followup_clarification_candidate_stale' using errcode = 'PT409';
    end if;
    if not exists (
      select 1 from public.followup_flow_versions fv
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(fv.graph -> 'nodes') = 'array' then fv.graph -> 'nodes' else '[]'::jsonb end
      ) n
      where fv.organization_id = p_organization_id and fv.id = v_enrollment.version_id
        and n ->> 'id' = v_enrollment.current_node_id and n ->> 'type' = 'match_reply'
    ) then
      raise exception 'telegram_followup_clarification_candidate_not_match_reply' using errcode = 'PT409';
    end if;
    v_candidate_snapshot := v_candidate_snapshot || jsonb_build_array(jsonb_build_object(
      'enrollment_id', v_enrollment.id,
      'revision', v_enrollment.revision,
      'version_id', v_enrollment.version_id,
      'pointer_id', v_enrollment.pointer_id,
      'node_id', v_enrollment.current_node_id,
      'label', (select p.name from public.followup_flow_pointers p
        where p.organization_id = p_organization_id and p.id = v_enrollment.pointer_id)
    ));
  end loop;

  v_clarification_id := gen_random_uuid();
  v_intent := jsonb_build_object(
    'kind', 'followup_turn',
    'idempotency_key', 'telegram-response:' || p_message_id::text,
    'payload', jsonb_build_object(
      'followup_enrollment_ids', to_jsonb(p_candidate_enrollment_ids),
      'inbound_message_id', p_message_id,
      'response_policy', 'clarify_ambiguous',
      'response_resolution', 'clarification_pending',
      'policy_version', p_policy_version
    )
  );
  if octet_length(v_intent::text) > 16384 then
    raise exception 'telegram_followup_clarification_intent_too_large' using errcode = '22023';
  end if;

  insert into public.telegram_followup_clarifications (
    id, organization_id, conversation_id, channel_session_id, source_event_id,
    source_archive_id, source_message_id, contact_id, candidate_enrollment_ids,
    candidate_snapshot, question, response_policy, policy_version, expires_at
  ) values (
    v_clarification_id, p_organization_id, p_conversation_id, p_channel_session_id,
    p_event_id, p_archive_id, p_message_id, p_contact_id, p_candidate_enrollment_ids,
    v_candidate_snapshot, p_question, 'clarify_ambiguous', p_policy_version,
    now() + interval '7 days'
  );

  v_decision := public.fn_telegram_decide_inbound_claimed(
    p_event_id, p_claim_token, p_organization_id, p_archive_id,
    p_channel_session_id, p_message_id, p_contact_id, p_conversation_id,
    'followup', p_decision_context, v_intent
  );

  update public.telegram_followup_clarifications
     set intent_event_id = (v_decision ->> 'intent_event_id')::uuid
   where organization_id = p_organization_id and id = v_clarification_id;

  return jsonb_build_object(
    'status', 'opened', 'clarification_id', v_clarification_id,
    'intent_event_id', v_decision -> 'intent_event_id',
    'candidate_enrollment_ids', to_jsonb(p_candidate_enrollment_ids)
  );
end;
$$;

revoke all on function public.fn_telegram_open_followup_clarification_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid[], text, bigint, jsonb
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_open_followup_clarification_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid[], text, bigint, jsonb
) to service_role;

comment on function public.fn_telegram_open_followup_clarification_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid[], text, bigint, jsonb
) is
  'Persists one Telegram follow-up clarification, its candidate snapshots, immutable response owner and one intent in the same transaction while holding the inbound event claim.';

notify pgrst, 'reload schema';

commit;
