-- manifest: Atomically applies one exact Telegram match_reply step and persists its immutable owner and durable intent.

begin;

create or replace function public.fn_telegram_match_reply_decide_claimed(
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
  p_step jsonb,
  p_decision_context jsonb,
  p_intent jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_message_sent_at timestamptz;
  v_contact_id uuid;
  v_enrollment public.followup_enrollments%rowtype;
  v_existing_step public.followup_enrollment_events%rowtype;
  v_existing_decision public.telegram_inbound_response_decisions%rowtype;
  v_step_key text;
  v_step_found boolean;
  v_decision_found boolean;
  v_step_result jsonb;
  v_decision_result jsonb;
  v_is_match_reply boolean;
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
     or p_revision is null
     or p_patch is null
     or jsonb_typeof(p_patch) is distinct from 'object'
     or jsonb_typeof(p_step) is distinct from 'object'
     or jsonb_typeof(p_step -> 'payload') is distinct from 'object'
     or jsonb_typeof(p_decision_context) is distinct from 'object'
     or jsonb_typeof(p_intent) is distinct from 'object'
     or jsonb_typeof(p_intent -> 'payload') is distinct from 'object' then
    raise exception 'telegram_match_reply_input_invalid' using errcode = '22023';
  end if;

  if nullif(p_step ->> 'node_id', '') is null
     or p_step ->> 'event_type' is distinct from 'inbound_woke'
     or p_step #>> '{payload,inbound_message_id}' is distinct from p_message_id::text
     or p_step #> '{payload,applied_patch}' is distinct from p_patch
     or p_decision_context ->> 'version' is distinct from '1'
     or p_decision_context ->> 'match_reply' is distinct from 'turn'
     or p_decision_context ->> 'menu_gate' is distinct from 'not_handled'
     or p_decision_context ->> 'human_gate' is distinct from 'not_pending'
     or p_decision_context ->> 'response_eligible' is distinct from 'yes'
     or p_intent ->> 'kind' is distinct from 'followup_turn'
     or p_intent ->> 'idempotency_key' is distinct from 'telegram-response:' || p_message_id::text
     or p_intent #>> '{payload,inbound_message_id}' is distinct from p_message_id::text
     or p_intent #>> '{payload,followup_enrollment_id}' is distinct from p_enrollment_id::text then
    raise exception 'telegram_match_reply_context_invalid' using errcode = '22023';
  end if;

  -- Retain the claim lock for every check and write in this transaction.
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  -- Preserve one lock order: claim, archive, exact message, service contact
  -- lock, then enrollment. Lock the message strongly now so the later 9748
  -- decision call does not upgrade a share lock while holding the contact lock.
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
    raise exception 'telegram_match_reply_archive_invalid' using errcode = '23503';
  end if;

  select m.sent_at into v_message_sent_at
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
     and m.contact_id = p_contact_id
     and m.conversation_id = p_conversation_id
     and m.channel_session_id = p_channel_session_id
     and m.direction = 'inbound'
   for update of m;
  if not found or v_message_sent_at is null then
    raise exception 'telegram_match_reply_message_invalid' using errcode = '23503';
  end if;

  select en.contact_id into v_contact_id
    from public.followup_enrollments en
   where en.organization_id = p_organization_id
     and en.id = p_enrollment_id;
  if not found or v_contact_id is distinct from p_contact_id then
    raise exception 'telegram_match_reply_enrollment_scope_mismatch' using errcode = '23503';
  end if;
  perform public.fn_service_lock(p_organization_id, p_contact_id);
  select * into v_enrollment
    from public.followup_enrollments en
   where en.organization_id = p_organization_id
     and en.id = p_enrollment_id
   for update;
  if not found or v_enrollment.contact_id is distinct from p_contact_id then
    raise exception 'telegram_match_reply_enrollment_scope_mismatch' using errcode = '23503';
  end if;

  v_step_key := 'telegram:' || p_event_id::text || ':'
    || p_enrollment_id::text || ':inbound_woke';
  select fe.* into v_existing_step
    from public.followup_enrollment_events fe
   where fe.organization_id = p_organization_id
     and fe.enrollment_id = p_enrollment_id
     and fe.idempotency_key = v_step_key;
  v_step_found := found;
  select d.* into v_existing_decision
    from public.telegram_inbound_response_decisions d
   where d.organization_id = p_organization_id
     and d.message_id = p_message_id
   for update;
  v_decision_found := found;

  if v_decision_found <> v_step_found then
    raise exception 'telegram_match_reply_partial_replay' using errcode = 'PT409';
  end if;

  if v_existing_decision.id is not null then
    if v_existing_decision.event_id is distinct from p_event_id
       or v_existing_decision.archive_id is distinct from p_archive_id
       or v_existing_decision.channel_session_id is distinct from p_channel_session_id
       or v_existing_decision.contact_id is distinct from p_contact_id
       or v_existing_decision.conversation_id is distinct from p_conversation_id
       or v_existing_decision.owner is distinct from 'followup'
       or v_existing_decision.decision_context is distinct from p_decision_context
       or v_existing_decision.intent_kind is distinct from 'followup_turn'
       or v_existing_decision.intent_idempotency_key is distinct from (p_intent ->> 'idempotency_key')
       or v_existing_decision.intent_payload is distinct from (p_intent -> 'payload')
       or v_existing_step.node_id is distinct from (p_step ->> 'node_id')
       or v_existing_step.event_type is distinct from 'inbound_woke'
       or v_existing_step.payload is distinct from (p_step -> 'payload') then
      raise exception 'telegram_match_reply_replay_conflict' using errcode = 'PT409';
    end if;

    v_step_result := public.fn_telegram_followup_apply_step_claimed(
      p_event_id, p_claim_token, p_organization_id, p_archive_id,
      p_channel_session_id, p_message_id, p_contact_id, p_conversation_id,
      p_enrollment_id, p_revision, p_patch, p_step
    );
    v_decision_result := public.fn_telegram_decide_inbound_claimed(
      p_event_id, p_claim_token, p_organization_id, p_archive_id,
      p_channel_session_id, p_message_id, p_contact_id, p_conversation_id,
      'followup', p_decision_context, p_intent
    );
    return jsonb_build_object(
      'status', 'applied', 'replayed', true,
      'revision', v_step_result -> 'revision',
      'owner', v_decision_result -> 'owner',
      'decision_id', v_decision_result -> 'decision_id',
      'intent_event_id', v_decision_result -> 'intent_event_id'
    );
  end if;

  if v_enrollment.status is distinct from 'waiting_reply'
     or v_enrollment.current_node_id is distinct from (p_step ->> 'node_id')
     or v_enrollment.revision is distinct from p_revision then
    return jsonb_build_object('status', 'stale', 'reason', 'enrollment_changed',
      'revision', v_enrollment.revision);
  end if;
  select exists (
    select 1
      from public.followup_flow_versions fv
      cross join lateral jsonb_array_elements(
        case
          when jsonb_typeof(fv.graph -> 'nodes') = 'array' then fv.graph -> 'nodes'
          else '[]'::jsonb
        end
      ) as n
     where fv.organization_id = p_organization_id
       and fv.id = v_enrollment.version_id
       and n ->> 'id' = v_enrollment.current_node_id
       and n ->> 'type' = 'match_reply'
  ) into v_is_match_reply;
  if not v_is_match_reply then
    return jsonb_build_object('status', 'stale', 'reason', 'node_not_match_reply',
      'revision', v_enrollment.revision);
  end if;
  if v_message_sent_at < v_enrollment.updated_at then
    return jsonb_build_object('status', 'stale', 'reason', 'message_before_wait',
      'revision', v_enrollment.revision);
  end if;

  v_step_result := public.fn_telegram_followup_apply_step_claimed(
    p_event_id, p_claim_token, p_organization_id, p_archive_id,
    p_channel_session_id, p_message_id, p_contact_id, p_conversation_id,
    p_enrollment_id, p_revision, p_patch, p_step
  );
  if v_step_result ->> 'status' is distinct from 'applied' then
    raise exception 'telegram_match_reply_step_incomplete' using errcode = 'PT409';
  end if;

  v_decision_result := public.fn_telegram_decide_inbound_claimed(
    p_event_id, p_claim_token, p_organization_id, p_archive_id,
    p_channel_session_id, p_message_id, p_contact_id, p_conversation_id,
    'followup', p_decision_context, p_intent
  );

  return jsonb_build_object(
    'status', 'applied', 'replayed', false,
    'revision', v_step_result -> 'revision',
    'owner', v_decision_result -> 'owner',
    'decision_id', v_decision_result -> 'decision_id',
    'intent_event_id', v_decision_result -> 'intent_event_id'
  );
end;
$$;

revoke all on function public.fn_telegram_match_reply_decide_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, bigint, jsonb, jsonb, jsonb, jsonb
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_match_reply_decide_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, bigint, jsonb, jsonb, jsonb, jsonb
) to service_role;

comment on function public.fn_telegram_match_reply_decide_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, bigint, jsonb, jsonb, jsonb, jsonb
) is
  'Atomically validates one current match_reply inbound against the waiting enrollment timestamp, applies one CAS/event, and persists the follow-up owner plus durable intent under the Telegram claim.';

notify pgrst, 'reload schema';

commit;
