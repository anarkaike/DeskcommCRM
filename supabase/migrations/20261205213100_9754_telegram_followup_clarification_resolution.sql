-- manifest: Resolve M2 as a claim-fenced receipt while preserving M1 as the only source message and response owner.

begin;

alter table public.telegram_followup_clarifications
  add column if not exists resolution_requested_enrollment_ids uuid[],
  add column if not exists resolution_event_id uuid references public.event_log(id) on delete set null,
  add column if not exists resolution_archive_id uuid references public.webhook_events_log(id) on delete set null;

create unique index if not exists telegram_followup_clarifications_resolution_message_unique
  on public.telegram_followup_clarifications (organization_id, resolution_message_id)
  where resolution_message_id is not null;

create unique index if not exists telegram_followup_clarifications_resolution_event_unique
  on public.telegram_followup_clarifications (organization_id, resolution_event_id)
  where resolution_event_id is not null;

create unique index if not exists telegram_followup_clarifications_resolution_archive_unique
  on public.telegram_followup_clarifications (organization_id, resolution_archive_id)
  where resolution_archive_id is not null;

create or replace function public.fn_telegram_resolve_followup_clarification_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_clarification_id uuid,
  p_selected_enrollment_ids uuid[]
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_body jsonb;
  v_message_sent_at timestamptz;
  v_intent_event_payload jsonb;
  v_intent jsonb;
  v_updated_intent jsonb;
  v_clarification public.telegram_followup_clarifications%rowtype;
  v_decision public.telegram_inbound_response_decisions%rowtype;
  v_enrollment public.followup_enrollments%rowtype;
  v_item jsonb;
  v_source_body jsonb;
  v_source_sent_at timestamptz;
  v_source_payload jsonb;
  v_sorted_ids uuid[];
  v_requested uuid[];
  v_candidate_id uuid;
  v_resolution_state text;
  v_resolution_status text;
  v_replayed boolean := false;
begin
  if p_event_id is null or p_claim_token is null or p_organization_id is null
     or p_archive_id is null or p_channel_session_id is null or p_message_id is null
     or p_contact_id is null or p_conversation_id is null or p_clarification_id is null
     or p_selected_enrollment_ids is null
     or cardinality(p_selected_enrollment_ids) > 30 then
    raise exception 'telegram_followup_clarification_resolution_input_invalid' using errcode = '22023';
  end if;

  select array_agg(id order by id)
    into v_sorted_ids
    from unnest(p_selected_enrollment_ids) ids(id);
  v_sorted_ids := coalesce(v_sorted_ids, array[]::uuid[]);
  if v_sorted_ids is distinct from p_selected_enrollment_ids
     or cardinality(v_sorted_ids) <> (
       select count(distinct id)::integer from unnest(p_selected_enrollment_ids) ids(id)
     ) then
    raise exception 'telegram_followup_clarification_resolution_selection_invalid' using errcode = '22023';
  end if;
  v_requested := coalesce(v_sorted_ids, array[]::uuid[]);

  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  select e.payload into v_event_payload
    from public.event_log e
   where e.id = p_event_id and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event' and e.entity_id = p_archive_id;
  if not found
     or v_event_payload ->> 'provider' is distinct from 'telegram'
     or v_event_payload ->> 'channel_session_id' is distinct from p_channel_session_id::text
     or v_event_payload ->> 'webhook_event_id' is distinct from p_archive_id::text then
    raise exception 'telegram_followup_clarification_resolution_event_scope_mismatch' using errcode = '23503';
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
    raise exception 'telegram_followup_clarification_resolution_archive_invalid' using errcode = '23503';
  end if;

  select m.sent_at into v_message_sent_at
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id and c.channel = 'telegram'
    join public.channel_sessions s
      on s.id = m.channel_session_id and s.organization_id = m.organization_id
     and s.provider = 'telegram'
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
    raise exception 'telegram_followup_clarification_resolution_message_invalid' using errcode = '23503';
  end if;

  if not exists (
    select 1 from public.event_log e
     where e.organization_id = p_organization_id and e.event_type = 'message.received'
       and e.entity_kind = 'message' and e.entity_id = p_message_id
       and e.payload ->> 'telegram_claimed_ingress_event_id' = p_event_id::text
  ) then
    raise exception 'telegram_followup_clarification_resolution_receipt_invalid' using errcode = '23503';
  end if;

  select c.* into v_clarification
    from public.telegram_followup_clarifications c
   where c.organization_id = p_organization_id and c.id = p_clarification_id
   for update;
  if not found
     or v_clarification.conversation_id is distinct from p_conversation_id
     or v_clarification.channel_session_id is distinct from p_channel_session_id
     or v_clarification.contact_id is distinct from p_contact_id then
    raise exception 'telegram_followup_clarification_resolution_scope_mismatch' using errcode = '23503';
  end if;

  if v_clarification.resolution_message_id is not null then
    if v_clarification.resolution_message_id is distinct from p_message_id
       or v_clarification.resolution_event_id is distinct from p_event_id
       or v_clarification.resolution_archive_id is distinct from p_archive_id
       or v_clarification.resolution_requested_enrollment_ids is distinct from v_requested then
      raise exception 'telegram_followup_clarification_resolution_replay_conflict' using errcode = 'PT409';
    end if;
    return jsonb_build_object(
      'status', v_clarification.status,
      'clarification_id', v_clarification.id,
      'source_message_id', v_clarification.source_message_id,
      'resolution_message_id', v_clarification.resolution_message_id,
      'selected_enrollment_ids', to_jsonb(v_clarification.resolution_requested_enrollment_ids),
      'intent_event_id', v_clarification.intent_event_id,
      'replayed', true
    );
  end if;
  if v_clarification.status is distinct from 'pending' then
    raise exception 'telegram_followup_clarification_not_pending' using errcode = 'PT409';
  end if;
  if cardinality(v_requested) > 0 and exists (
    select 1 from unnest(v_requested) selected(id)
     where not (selected.id = any(v_clarification.candidate_enrollment_ids))
  ) then
    raise exception 'telegram_followup_clarification_resolution_selection_outside_snapshot' using errcode = 'PT409';
  end if;

  select w.raw_body::jsonb into v_source_body
    from public.webhook_events_log w
   where w.id = v_clarification.source_archive_id
     and w.organization_id = p_organization_id
     and w.channel_session_id = v_clarification.channel_session_id
     and w.provider = 'telegram' and w.status = 'processed'
     and w.valid_signature is true and w.raw_body is not null
   for share;
  if not found
     or jsonb_typeof(v_source_body) is distinct from 'object'
     or v_source_body #>> '{message,chat,type}' is distinct from 'private'
     or v_source_body #>> '{message,text}' is null
     or v_source_body #>> '{message,from,is_bot}' = 'true' then
    raise exception 'telegram_followup_clarification_source_archive_invalid' using errcode = '23503';
  end if;

  select e.payload into v_source_payload
    from public.event_log e
   where e.id = v_clarification.source_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event'
     and e.entity_id = v_clarification.source_archive_id;
  if not found
     or v_source_payload ->> 'provider' is distinct from 'telegram'
     or v_source_payload ->> 'channel_session_id' is distinct from v_clarification.channel_session_id::text
     or not exists (
       select 1 from public.event_log child
        where child.organization_id = p_organization_id
          and child.event_type = 'message.received' and child.entity_kind = 'message'
          and child.entity_id = v_clarification.source_message_id
          and child.payload ->> 'telegram_claimed_ingress_event_id' = v_clarification.source_event_id::text
     ) then
    raise exception 'telegram_followup_clarification_source_event_invalid' using errcode = '23503';
  end if;

  select m.sent_at into v_source_sent_at
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id and c.organization_id = m.organization_id
     and c.contact_id = v_clarification.contact_id and c.channel = 'telegram'
    join public.channel_sessions s
      on s.id = m.channel_session_id and s.organization_id = m.organization_id
     and s.provider = 'telegram'
   where m.id = v_clarification.source_message_id and m.organization_id = p_organization_id
     and m.contact_id = v_clarification.contact_id
     and m.conversation_id = v_clarification.conversation_id
     and m.channel_session_id = v_clarification.channel_session_id
     and m.direction = 'inbound' and m.type = 'text'
     and m.body = v_source_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_source_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_source_body #>> '{message,chat,id}'
     and m.external_id = 'tg:' || s.telegram_bot_id || ':'
       || (v_source_body #>> '{message,chat,id}') || ':' || (v_source_body #>> '{message,message_id}')
   for update of m;
  if not found or v_source_sent_at is null then
    raise exception 'telegram_followup_clarification_source_message_invalid' using errcode = '23503';
  end if;

  select d.* into v_decision
    from public.telegram_inbound_response_decisions d
   where d.organization_id = p_organization_id
     and d.message_id = v_clarification.source_message_id
   for update;
  if not found
     or v_decision.event_id is distinct from v_clarification.source_event_id
     or v_decision.archive_id is distinct from v_clarification.source_archive_id
     or v_decision.channel_session_id is distinct from v_clarification.channel_session_id
     or v_decision.contact_id is distinct from v_clarification.contact_id
     or v_decision.conversation_id is distinct from v_clarification.conversation_id
     or v_decision.owner is distinct from 'followup'
     or v_decision.intent_kind is distinct from 'followup_turn'
     or v_decision.intent_idempotency_key is distinct from 'telegram-response:' || v_clarification.source_message_id::text
     or v_decision.intent_payload ->> 'response_resolution' is distinct from 'clarification_pending'
     or v_decision.intent_payload ->> 'inbound_message_id' is distinct from v_clarification.source_message_id::text
     or v_decision.intent_event_id is distinct from v_clarification.intent_event_id then
    raise exception 'telegram_followup_clarification_source_decision_invalid' using errcode = '23503';
  end if;

  select e.payload into v_intent_event_payload
    from public.event_log e
   where e.id = v_clarification.intent_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'telegram.inbound_response_intent'
     and e.entity_kind = 'message'
     and e.entity_id = v_clarification.source_message_id
     and e.status = 'pending' and e.claim_token is null
     and e.payload ->> 'owner' = 'followup'
     and e.payload ->> 'message_id' = v_clarification.source_message_id::text
   for update;
  if not found then
    raise exception 'telegram_followup_clarification_intent_unavailable' using errcode = 'PT409';
  end if;
  v_intent := v_intent_event_payload -> 'intent_payload';
  if jsonb_typeof(v_intent) is distinct from 'object'
     or v_intent_event_payload ->> 'intent_kind' is distinct from 'followup_turn'
     or v_intent_event_payload ->> 'intent_idempotency_key' is distinct from v_decision.intent_idempotency_key
     or v_intent ->> 'inbound_message_id' is distinct from v_clarification.source_message_id::text
     or v_intent ->> 'response_resolution' is distinct from 'clarification_pending' then
    raise exception 'telegram_followup_clarification_intent_invalid' using errcode = '23503';
  end if;

  if v_clarification.expires_at <= now() then
    v_resolution_status := 'expired';
    v_resolution_state := 'expired';
  elsif cardinality(v_requested) = 0 then
    v_resolution_status := 'cancelled';
    v_resolution_state := 'cancelled';
  else
    for v_candidate_id in select unnest(v_requested) order by 1 loop
      select item into v_item
        from jsonb_array_elements(v_clarification.candidate_snapshot) item
       where item ->> 'enrollment_id' = v_candidate_id::text;
      if not found then
        raise exception 'telegram_followup_clarification_resolution_selection_outside_snapshot' using errcode = 'PT409';
      end if;
      select en.* into v_enrollment
        from public.followup_enrollments en
       where en.organization_id = p_organization_id and en.id = v_candidate_id
       for update;
      if not found
         or v_enrollment.status is distinct from 'waiting_reply'
         or v_enrollment.revision::text is distinct from v_item ->> 'revision'
         or v_enrollment.version_id::text is distinct from v_item ->> 'version_id'
         or v_enrollment.current_node_id is distinct from v_item ->> 'node_id'
         or v_enrollment.pointer_id::text is distinct from v_item ->> 'pointer_id'
         or v_source_sent_at < v_enrollment.updated_at
         or not exists (
           select 1 from public.followup_flow_versions fv
           cross join lateral jsonb_array_elements(
             case when jsonb_typeof(fv.graph -> 'nodes') = 'array'
               then fv.graph -> 'nodes' else '[]'::jsonb end
           ) n
            where fv.organization_id = p_organization_id
              and fv.id = v_enrollment.version_id
              and n ->> 'id' = v_enrollment.current_node_id
              and n ->> 'type' = 'match_reply'
         ) then
        raise exception 'telegram_followup_clarification_candidate_stale' using errcode = 'PT409';
      end if;
    end loop;
    v_resolution_status := 'resolved';
    v_resolution_state := 'resolved';
  end if;

  v_updated_intent := v_intent;
  if v_resolution_status = 'resolved' then
    v_updated_intent := v_intent || jsonb_build_object(
        'followup_enrollment_ids', to_jsonb(v_requested),
        'response_resolution', 'clarification_answer'
    );
  end if;

  update public.event_log
     set payload = v_intent_event_payload || jsonb_build_object(
       'resolution_state', v_resolution_state,
       'resolution_message_id', p_message_id,
       'resolution_event_id', p_event_id,
       'resolution_archive_id', p_archive_id,
       'resolution_requested_enrollment_ids', to_jsonb(v_requested),
       'intent_payload', v_updated_intent
     )
   where id = v_clarification.intent_event_id
     and organization_id = p_organization_id
     and status = 'pending' and claim_token is null;
  if not found then
    raise exception 'telegram_followup_clarification_intent_unavailable' using errcode = 'PT409';
  end if;

  update public.telegram_followup_clarifications
     set status = v_resolution_status,
         resolution_message_id = p_message_id,
         resolution_event_id = p_event_id,
         resolution_archive_id = p_archive_id,
         resolution_requested_enrollment_ids = v_requested,
         resolved_enrollment_ids = case when v_resolution_status = 'resolved' then v_requested else null end,
         updated_at = now()
   where organization_id = p_organization_id and id = p_clarification_id
     and status = 'pending' and resolution_message_id is null;
  if not found then
    raise exception 'telegram_followup_clarification_resolution_race' using errcode = 'PT409';
  end if;

  return jsonb_build_object(
    'status', v_resolution_status,
    'clarification_id', p_clarification_id,
    'source_message_id', v_clarification.source_message_id,
    'resolution_message_id', p_message_id,
    'selected_enrollment_ids', to_jsonb(v_requested),
    'intent_event_id', v_clarification.intent_event_id,
    'replayed', v_replayed
  );
end;
$$;

revoke all on function public.fn_telegram_resolve_followup_clarification_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid[]
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_resolve_followup_clarification_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid[]
) to service_role;

comment on function public.fn_telegram_resolve_followup_clarification_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid[]
) is
  'Resolves one Telegram follow-up clarification under M2 claim; M1 remains the immutable source message and sole response owner while one existing intent transitions atomically.';

notify pgrst, 'reload schema';

commit;
