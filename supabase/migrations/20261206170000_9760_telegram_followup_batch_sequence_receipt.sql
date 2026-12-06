-- manifest: Persists ordered Telegram follow-up batch steps and reservations atomically with the response intent, while keeping the follow-up cron away until settlement.

begin;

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
  v_plan jsonb;
  v_response jsonb;
  v_action jsonb;
  v_seen_actions text[] := array[]::text[];
  v_action_enrollments text[] := array[]::text[];
  v_action_key text;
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
       - 'response_resolution' - 'policy_version' - 'followup_batch_response' <> '{}'::jsonb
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
  if v_count <> jsonb_array_length(p_payload -> 'followup_enrollment_ids') then
    return false;
  end if;

  if not (p_payload ? 'followup_batch_response') then
    return true;
  end if;
  v_plan := p_payload -> 'followup_batch_response';
  if jsonb_typeof(v_plan) is distinct from 'object'
     or v_plan ->> 'kind' is null
     or v_plan ->> 'kind' not in ('single_response', 'no_outbound')
     or v_plan - 'kind' - 'enrollment_ids' - 'source_actions' - 'response' <> '{}'::jsonb
     or v_plan #> '{enrollment_ids}' is distinct from p_payload -> 'followup_enrollment_ids'
     or jsonb_typeof(v_plan -> 'source_actions') is distinct from 'array'
     or jsonb_array_length(v_plan -> 'source_actions') < 1
     or jsonb_array_length(v_plan -> 'source_actions') > 500 then
    return false;
  end if;

  if v_plan ->> 'kind' = 'no_outbound' then
    if v_plan ? 'response' then return false; end if;
  else
    v_response := v_plan -> 'response';
    if jsonb_typeof(v_response) is distinct from 'object' then return false; end if;
    if v_response ->> 'kind' = 'fixed_text' then
      if v_response - 'kind' - 'text' <> '{}'::jsonb
         or nullif(v_response ->> 'text', '') is null
         or octet_length(v_response ->> 'text') > 4096 then
        return false;
      end if;
    elsif v_response ->> 'kind' = 'ai_guidance' then
      if v_response - 'kind' - 'prompt_hints' <> '{}'::jsonb
         or jsonb_typeof(v_response -> 'prompt_hints') is distinct from 'array'
         or jsonb_array_length(v_response -> 'prompt_hints') < 1
         or jsonb_array_length(v_response -> 'prompt_hints') > 100 then
        return false;
      end if;
      for v_action in select value from jsonb_array_elements(v_response -> 'prompt_hints') loop
        if jsonb_typeof(v_action) is distinct from 'string'
           or nullif(v_action #>> '{}', '') is null
           or octet_length(v_action #>> '{}') > 1000 then
          return false;
        end if;
      end loop;
    else
      return false;
    end if;
  end if;

  for v_action in select value from jsonb_array_elements(v_plan -> 'source_actions') loop
    if jsonb_typeof(v_action) is distinct from 'object'
       or v_action ->> 'enrollment_id' is null
       or not (p_payload -> 'followup_enrollment_ids' ? (v_action ->> 'enrollment_id'))
       or jsonb_typeof(v_action -> 'step_index') is distinct from 'number'
       or v_action ->> 'step_index' !~ '^[0-9]+$'
       or nullif(v_action ->> 'label', '') is null then
      return false;
    end if;
    v_action_key := (v_action ->> 'enrollment_id') || ':' || (v_action ->> 'step_index');
    if v_action_key = any(v_seen_actions) then return false; end if;
    v_seen_actions := array_append(v_seen_actions, v_action_key);
    if not ((v_action ->> 'enrollment_id') = any(v_action_enrollments)) then
      v_action_enrollments := array_append(v_action_enrollments, v_action ->> 'enrollment_id');
    end if;
    if v_plan ->> 'kind' = 'no_outbound' then
      if v_action - 'enrollment_id' - 'step_index' - 'label' - 'kind' <> '{}'::jsonb
         or v_action ->> 'kind' is distinct from 'no_outbound' then
        return false;
      end if;
    elsif v_action ->> 'kind' is null
       or v_action ->> 'kind' not in ('fixed_text', 'ai_guidance', 'no_outbound')
       or v_action - 'enrollment_id' - 'step_index' - 'label' - 'kind' - 'content' <> '{}'
       or (v_action ->> 'kind' <> 'no_outbound' and nullif(v_action ->> 'content', '') is null)
       or (v_action ->> 'kind' = 'no_outbound' and v_action ? 'content')
       or octet_length(coalesce(v_action ->> 'content', '')) > 4096 then
      return false;
    end if;
  end loop;
  if cardinality(v_action_enrollments) <> jsonb_array_length(v_plan -> 'enrollment_ids') then
    return false;
  end if;
  for v_id in select jsonb_array_elements_text(v_plan -> 'enrollment_ids') loop
    if not (v_id = any(v_action_enrollments)) then return false; end if;
  end loop;
  return true;
end;
$$;

revoke all on function public.fn_telegram_followup_payload_contract_ok(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_followup_payload_contract_ok(jsonb)
  to service_role;

create table if not exists public.telegram_followup_batch_receipts (
  id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  source_event_id uuid not null references public.event_log(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  decision_id uuid not null references public.telegram_inbound_response_decisions(id) on delete cascade,
  intent_event_id uuid not null unique references public.event_log(id) on delete cascade,
  command_hash text not null check (command_hash ~ '^[0-9a-f]{64}$'),
  response_kind text not null check (response_kind in ('single_response', 'no_outbound')),
  status text not null check (status in ('pending', 'sending', 'sent', 'ambiguous', 'settled', 'cancelled', 'failed')),
  claim_token uuid,
  claimed_until timestamptz,
  attempts integer not null default 0 check (attempts >= 0),
  external_message_id text,
  last_error_code text,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (organization_id, source_event_id),
  unique (organization_id, message_id),
  unique (organization_id, id),
  check (
    (status = 'sending' and claim_token is not null and claimed_until is not null)
    or (status <> 'sending' and claim_token is null and claimed_until is null)
  )
);

create table if not exists public.telegram_followup_batch_items (
  organization_id uuid not null references public.organizations(id) on delete cascade,
  receipt_id uuid not null,
  enrollment_id uuid not null references public.followup_enrollments(id) on delete cascade,
  initial_revision bigint not null check (initial_revision >= 0),
  step_count integer not null check (step_count between 1 and 500),
  created_at timestamptz not null default clock_timestamp(),
  released_at timestamptz,
  primary key (receipt_id, enrollment_id),
  foreign key (organization_id, receipt_id)
    references public.telegram_followup_batch_receipts(organization_id, id) on delete cascade
);

create unique index if not exists telegram_followup_batch_items_one_active_reservation
  on public.telegram_followup_batch_items (organization_id, enrollment_id)
  where released_at is null;
create index if not exists telegram_followup_batch_items_active_by_enrollment
  on public.telegram_followup_batch_items (organization_id, enrollment_id)
  where released_at is null;

alter table public.telegram_followup_batch_receipts enable row level security;
alter table public.telegram_followup_batch_items enable row level security;
revoke all on public.telegram_followup_batch_receipts from public, anon, authenticated, service_role;
revoke all on public.telegram_followup_batch_items from public, anon, authenticated, service_role;

comment on table public.telegram_followup_batch_receipts is
  'Replay receipt and durable one-response outbox state for one claim-fenced Telegram follow-up batch. Sending is at-least-once only when provider acceptance is known; uncertain outcomes remain reserved as ambiguous.';
comment on table public.telegram_followup_batch_items is
  'Enrollment reservations held by a Telegram batch response until atomic post-send settlement or an explicit terminal resolution.';

create or replace function public.fn_telegram_followup_batch_enrollment_reserved(
  p_organization_id uuid,
  p_enrollment_id uuid
) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.telegram_followup_batch_items i
     where i.organization_id = p_organization_id
       and i.enrollment_id = p_enrollment_id
       and i.released_at is null
  );
$$;

revoke all on function public.fn_telegram_followup_batch_enrollment_reserved(uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_followup_batch_enrollment_reserved(uuid, uuid)
  to service_role;

create or replace function public.fn_claim_due_followup_enrollments(p_limit int, p_lease_seconds int)
returns setof public.followup_enrollments
language sql
security definer
set search_path = public
as $$
  with orgs as (
    select distinct f.organization_id
      from public.followup_enrollments f
     where f.status in ('active', 'waiting_reply', 'dormente')
       and f.next_eval_at <= now()
       and exists (
         select 1 from public.organizations o
          where o.id = f.organization_id and o.status = 'active'
       )
       and not exists (
         select 1 from public.telegram_followup_clarifications c
          where c.organization_id = f.organization_id
            and f.id = any(c.candidate_enrollment_ids)
            and ((c.status = 'pending' and c.expires_at > now()) or c.status = 'resolved')
       )
       and not public.fn_telegram_followup_batch_enrollment_reserved(f.organization_id, f.id)
  ),
  fila as (
    select f.id, f.next_eval_at, f.posicao_na_org
      from orgs
      cross join lateral (
        select d.id, d.next_eval_at,
               row_number() over (order by d.next_eval_at) as posicao_na_org
          from public.followup_enrollments d
         where d.organization_id = orgs.organization_id
           and d.status in ('active', 'waiting_reply', 'dormente')
           and d.next_eval_at <= now()
           and (d.claimed_until is null or d.claimed_until < now())
           and not exists (
             select 1 from public.telegram_followup_clarifications c
              where c.organization_id = d.organization_id
                and d.id = any(c.candidate_enrollment_ids)
                and ((c.status = 'pending' and c.expires_at > now()) or c.status = 'resolved')
           )
           and not public.fn_telegram_followup_batch_enrollment_reserved(d.organization_id, d.id)
         order by d.next_eval_at
         limit p_limit
      ) f
  ),
  escolhidos as (
    select id from fila order by posicao_na_org, next_eval_at limit p_limit
  ),
  travados as (
    select e.id from public.followup_enrollments e
     where e.id in (select id from escolhidos)
     for update skip locked
  )
  update public.followup_enrollments e
     set claimed_until = now() + make_interval(secs => p_lease_seconds),
         updated_at = now()
   where e.id in (select id from travados)
     and (e.claimed_until is null or e.claimed_until < now())
  returning e.*;
$$;

revoke execute on function public.fn_claim_due_followup_enrollments(int, int)
  from public, anon, authenticated;
grant execute on function public.fn_claim_due_followup_enrollments(int, int)
  to service_role;

create or replace function public.fn_telegram_match_reply_batch_sequence_claimed(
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
  v_inner jsonb;
  v_first jsonb;
  v_action jsonb;
  v_flat_steps jsonb := '[]'::jsonb;
  v_enrollment_id uuid;
  v_revision bigint;
  v_current_node text;
  v_step_index integer;
  v_seen_ids jsonb := '[]'::jsonb;
  v_core_result jsonb;
  v_receipt public.telegram_followup_batch_receipts%rowtype;
  v_receipt_id uuid;
  v_decision_id uuid;
  v_intent_event_id uuid;
  v_response_plan jsonb;
  v_response_kind text;
  v_command_hash text;
  v_revisions jsonb := '[]'::jsonb;
  v_version_id uuid;
  v_previous_node text;
  v_action_count integer;
  v_action_enrollment_count integer;
  v_action_enrollment jsonb;
  v_total_steps integer := 0;
begin
  if p_event_id is null or p_claim_token is null or p_organization_id is null
     or p_archive_id is null or p_channel_session_id is null or p_message_id is null
     or p_contact_id is null or p_conversation_id is null
     or jsonb_typeof(p_steps) is distinct from 'array'
     or jsonb_array_length(p_steps) < 1 or jsonb_array_length(p_steps) > 100
     or octet_length(p_steps::text) > 262144
     or jsonb_typeof(p_intent) is distinct from 'object'
     or p_intent ->> 'kind' is distinct from 'followup_turn'
     or p_intent #>> '{payload,inbound_message_id}' is distinct from p_message_id::text
     or not public.fn_telegram_followup_payload_contract_ok(p_intent -> 'payload')
     or p_intent #> '{payload,followup_batch_response}' is null then
    raise exception 'telegram_followup_batch_sequence_input_invalid' using errcode = '22023';
  end if;

  v_response_plan := p_intent #> '{payload,followup_batch_response}';
  v_response_kind := v_response_plan ->> 'kind';
  v_command_hash := encode(
    extensions.digest(convert_to(jsonb_build_object(
      'steps', p_steps,
      'decision_context', p_decision_context,
      'intent', p_intent
    )::text, 'UTF8'), 'sha256'),
    'hex'
  );

  for v_item in select value from jsonb_array_elements(p_steps) loop
    if jsonb_typeof(v_item) is distinct from 'object'
       or v_item - 'enrollment_id' - 'revision' - 'steps' <> '{}'::jsonb
       or not (v_item ?& array['enrollment_id', 'revision', 'steps'])
       or v_item ->> 'enrollment_id' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or v_item ->> 'revision' !~ '^[0-9]+$'
       or jsonb_typeof(v_item -> 'steps') is distinct from 'array'
       or jsonb_array_length(v_item -> 'steps') < 1
       or jsonb_array_length(v_item -> 'steps') > 500 then
      raise exception 'telegram_followup_batch_sequence_enrollment_invalid' using errcode = '22023';
    end if;
    v_enrollment_id := (v_item ->> 'enrollment_id')::uuid;
    if v_seen_ids <> '[]'::jsonb
       and v_enrollment_id::text <= v_seen_ids ->> (jsonb_array_length(v_seen_ids) - 1) then
      raise exception 'telegram_followup_batch_sequence_ids_unsorted_or_duplicate' using errcode = '22023';
    end if;
    v_total_steps := v_total_steps + jsonb_array_length(v_item -> 'steps');
    if v_total_steps > 500 then
      raise exception 'telegram_followup_batch_sequence_too_many_steps' using errcode = '22023';
    end if;
    if p_intent #> '{payload,followup_enrollment_ids}' -> (jsonb_array_length(v_seen_ids))
       is distinct from to_jsonb(v_enrollment_id::text) then
      raise exception 'telegram_followup_batch_sequence_intent_ids_mismatch' using errcode = '22023';
    end if;
    v_seen_ids := v_seen_ids || jsonb_build_array(v_enrollment_id::text);
    v_first := v_item #> '{steps,0}';
    for v_step_index in 0..jsonb_array_length(v_item -> 'steps') - 1 loop
      v_inner := v_item #> array['steps', v_step_index::text];
      if jsonb_typeof(v_inner) is distinct from 'object'
         or v_inner - 'patch' - 'step' - 'saved_reply' <> '{}'::jsonb
         or not (v_inner ?& array['patch', 'step'])
         or jsonb_typeof(v_inner -> 'patch') is distinct from 'object'
         or jsonb_typeof(v_inner -> 'step') is distinct from 'object'
         or (v_inner -> 'step') - 'node_id' - 'idempotency_key' - 'event_type' - 'payload' <> '{}'::jsonb
         or nullif(v_inner #>> '{step,node_id}', '') is null
         or nullif(v_inner #>> '{step,idempotency_key}', '') is null
         or v_inner #>> '{step,event_type}' is null
         or jsonb_typeof(v_inner #> '{step,payload}') is distinct from 'object'
         or v_inner #>> '{step,event_type}' not in (
           'node_advanced', 'wait_started', 'action_recheck', 'turn_enqueued',
           'flow_completed', 'timing_plan_desistido'
         )
         or (v_step_index > 0 and v_inner ? 'saved_reply') then
        raise exception 'telegram_followup_batch_sequence_step_invalid' using errcode = '22023';
      end if;
      if v_step_index = 0 and (
        v_inner #>> '{step,event_type}' is distinct from 'node_advanced'
        or v_inner #>> '{step,node_id}' is null
      ) then
        raise exception 'telegram_followup_batch_sequence_match_reply_step_invalid' using errcode = '22023';
      end if;
    end loop;

    v_flat_steps := v_flat_steps || jsonb_build_array(
      jsonb_build_object(
        'enrollment_id', v_enrollment_id,
        'revision', (v_item ->> 'revision')::bigint,
        'patch', v_first -> 'patch',
        'step', jsonb_build_object(
          'node_id', v_first #>> '{step,node_id}',
          'event_type', 'inbound_woke',
          'payload', jsonb_build_object(
            'inbound_message_id', p_message_id,
            'applied_patch', v_first -> 'patch'
          )
        ),
        'saved_reply', v_first -> 'saved_reply'
      ) - case when v_first ? 'saved_reply' then '{}'::text[] else array['saved_reply'] end
    );
  end loop;

  if jsonb_array_length(v_seen_ids) <> jsonb_array_length(p_intent #> '{payload,followup_enrollment_ids}') then
    raise exception 'telegram_followup_batch_sequence_intent_ids_mismatch' using errcode = '22023';
  end if;

  v_core_result := public.fn_telegram_match_reply_batch_decide_claimed(
    p_event_id, p_claim_token, p_organization_id, p_archive_id,
    p_channel_session_id, p_message_id, p_contact_id, p_conversation_id,
    v_flat_steps, p_decision_context, p_intent
  );
  v_decision_id := (v_core_result ->> 'decision_id')::uuid;
  v_intent_event_id := (v_core_result ->> 'intent_event_id')::uuid;

  select * into v_receipt
    from public.telegram_followup_batch_receipts r
   where r.organization_id = p_organization_id and r.source_event_id = p_event_id
   for update;
  if v_core_result ->> 'replayed' = 'true' then
    if not found or v_receipt.command_hash is distinct from v_command_hash
       or v_receipt.decision_id is distinct from v_decision_id
       or v_receipt.intent_event_id is distinct from v_intent_event_id then
      raise exception 'telegram_followup_batch_sequence_replay_conflict' using errcode = 'PT409';
    end if;
    return jsonb_build_object(
      'status', 'applied', 'replayed', true, 'decision_id', v_decision_id,
      'intent_event_id', v_intent_event_id, 'receipt_id', v_receipt.id,
      'delivery_status', v_receipt.status
    );
  elsif found then
    raise exception 'telegram_followup_batch_sequence_orphan_receipt' using errcode = 'PT409';
  end if;

  for v_item in select value from jsonb_array_elements(p_steps) order by value ->> 'enrollment_id' loop
    v_enrollment_id := (v_item ->> 'enrollment_id')::uuid;
    select en.revision, en.current_node_id, en.version_id
      into v_revision, v_current_node, v_version_id
      from public.followup_enrollments en
     where en.organization_id = p_organization_id and en.id = v_enrollment_id
     for update;
    if not found then
      raise exception 'telegram_followup_batch_sequence_enrollment_missing' using errcode = 'PT409';
    end if;

    for v_step_index in 1..jsonb_array_length(v_item -> 'steps') - 1 loop
      v_inner := v_item #> array['steps', v_step_index::text];
      if v_current_node is distinct from (v_inner #>> '{step,node_id}') then
        raise exception 'telegram_followup_batch_sequence_node_stale' using errcode = 'PT409';
      end if;
      v_previous_node := v_item #>> array['steps', (v_step_index - 1)::text, 'step', 'node_id'];
      if not exists (
        select 1
          from public.followup_flow_versions fv
          cross join lateral jsonb_array_elements(
            case when jsonb_typeof(fv.graph -> 'edges') = 'array' then fv.graph -> 'edges' else '[]'::jsonb end
          ) edge
          cross join lateral jsonb_array_elements(
            case when jsonb_typeof(fv.graph -> 'nodes') = 'array' then fv.graph -> 'nodes' else '[]'::jsonb end
          ) node
         where fv.organization_id = p_organization_id and fv.id = v_version_id
           and edge ->> 'source' = v_previous_node and edge ->> 'target' = v_current_node
           and node ->> 'id' = v_current_node
      ) then
        raise exception 'telegram_followup_batch_sequence_edge_invalid' using errcode = 'PT409';
      end if;
      v_revision := public.fn_followup_apply_step(
        p_organization_id,
        v_enrollment_id,
        v_revision,
        v_inner -> 'patch',
        jsonb_build_object(
          'node_id', v_inner #>> '{step,node_id}',
          'event_type', v_inner #>> '{step,event_type}',
          'payload', v_inner #> '{step,payload}',
          'idempotency_key', 'telegram:' || p_event_id::text || ':'
            || v_enrollment_id::text || ':step:' || v_step_index::text
        )
      );
      select en.current_node_id into v_current_node
        from public.followup_enrollments en
       where en.organization_id = p_organization_id and en.id = v_enrollment_id;
    end loop;
    v_revisions := v_revisions || jsonb_build_array(jsonb_build_object(
      'enrollment_id', v_enrollment_id,
      'revision', v_revision
    ));
  end loop;

  select count(*), count(distinct value ->> 'enrollment_id')
    into v_action_count, v_action_enrollment_count
    from jsonb_array_elements(v_response_plan -> 'source_actions');
  if v_action_count <> jsonb_array_length(p_steps)
     or v_action_enrollment_count <> v_action_count then
    raise exception 'telegram_followup_batch_sequence_action_coverage_invalid' using errcode = '22023';
  end if;
  for v_action in select value from jsonb_array_elements(v_response_plan -> 'source_actions') loop
    select item.value into v_action_enrollment
      from jsonb_array_elements(p_steps) item(value)
     where item.value ->> 'enrollment_id' = v_action ->> 'enrollment_id';
    if v_action_enrollment is null
       or v_action ->> 'step_index' !~ '^[0-9]+$'
       or (v_action ->> 'step_index')::integer >= jsonb_array_length(v_action_enrollment -> 'steps') then
      raise exception 'telegram_followup_batch_sequence_action_step_invalid' using errcode = '22023';
    end if;
  end loop;

  v_receipt_id := gen_random_uuid();
  insert into public.telegram_followup_batch_receipts (
    id, organization_id, source_event_id, message_id, decision_id, intent_event_id,
    command_hash, response_kind, status
  ) values (
    v_receipt_id, p_organization_id, p_event_id, p_message_id, v_decision_id,
    v_intent_event_id, v_command_hash, v_response_kind,
    case when v_response_kind = 'no_outbound' then 'settled' else 'pending' end
  );

  for v_item in select value from jsonb_array_elements(p_steps) loop
    insert into public.telegram_followup_batch_items (
      organization_id, receipt_id, enrollment_id, initial_revision, step_count, released_at
    ) values (
      p_organization_id,
      v_receipt_id,
      (v_item ->> 'enrollment_id')::uuid,
      (v_item ->> 'revision')::bigint,
      jsonb_array_length(v_item -> 'steps'),
      case when v_response_kind = 'no_outbound' then clock_timestamp() else null end
    );
  end loop;

  return jsonb_build_object(
    'status', 'applied', 'replayed', false, 'decision_id', v_decision_id,
    'intent_event_id', v_intent_event_id, 'receipt_id', v_receipt_id,
    'delivery_status', case when v_response_kind = 'no_outbound' then 'settled' else 'pending' end,
    'revisions', v_revisions
  );
end;
$$;

revoke all on function public.fn_telegram_match_reply_batch_sequence_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, jsonb, jsonb, jsonb
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_match_reply_batch_sequence_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, jsonb, jsonb, jsonb
) to service_role;

comment on function public.fn_telegram_match_reply_batch_sequence_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, jsonb, jsonb, jsonb
) is
  'Applies all prepared Telegram match_reply continuation steps in order, stores a replay receipt and reserves selected enrollments against the cron in the same event-claim transaction.';

notify pgrst, 'reload schema';

commit;
