-- manifest: Record a missing loss reason as an idempotent claim-aware follow-up refusal, matching the generic stage writer.

create or replace function public.fn_telegram_followup_move_stage_claimed(
  p_event_id uuid,
  p_claim_token uuid,
  p_organization_id uuid,
  p_archive_id uuid,
  p_channel_session_id uuid,
  p_message_id uuid,
  p_contact_id uuid,
  p_conversation_id uuid,
  p_from_stage_id uuid,
  p_to_stage_id uuid,
  p_enrollment_id uuid,
  p_revision bigint,
  p_idempotency_key text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_payload jsonb;
  v_body jsonb;
  v_message public.messages%rowtype;
  v_enrollment public.followup_enrollments%rowtype;
  v_existing public.followup_enrollment_events%rowtype;
  v_lead public.crm_leads%rowtype;
  v_failure public.followup_enrollment_events%rowtype;
  v_from public.crm_stages%rowtype;
  v_to public.crm_stages%rowtype;
  v_pipeline_settings jsonb;
  v_won_reason text;
  v_won_reason_allowed boolean;
  v_position numeric;
  v_stage_event_id uuid;
  v_transition jsonb;
  v_reason text;
begin
  if p_event_id is null or p_claim_token is null or p_organization_id is null
     or p_archive_id is null or p_channel_session_id is null
     or p_message_id is null or p_contact_id is null or p_conversation_id is null
     or p_from_stage_id is null
     or p_to_stage_id is null or p_enrollment_id is null or p_revision is null
     or p_revision < 1 or p_idempotency_key is distinct from
       ('reactivity:' || p_event_id::text || ':' || p_enrollment_id::text || ':move_to_stage') then
    raise exception 'telegram_followup_stage_move_input_invalid' using errcode = '22023';
  end if;

  -- Row lock held through the lead mutation, receipt, event, timeline and audit.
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
    raise exception 'telegram_followup_stage_move_event_scope_mismatch' using errcode = '23503';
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
    raise exception 'telegram_followup_stage_move_archive_invalid' using errcode = '23503';
  end if;

  select m.* into v_message
    from public.messages m
    join public.conversations c
      on c.id = m.conversation_id and c.organization_id = m.organization_id
     and c.contact_id = p_contact_id and c.channel = 'telegram'
    join public.channel_sessions s
      on s.id = m.channel_session_id and s.organization_id = m.organization_id
     and s.provider = 'telegram'
   where m.id = p_message_id and m.organization_id = p_organization_id
     and m.conversation_id = p_conversation_id and m.channel_session_id = p_channel_session_id
     and m.contact_id = p_contact_id and m.direction = 'inbound' and m.type = 'text'
     and m.body = v_body #>> '{message,text}'
     and m.metadata ->> 'telegram_user_id' = v_body #>> '{message,from,id}'
     and m.metadata ->> 'telegram_chat_id' = v_body #>> '{message,chat,id}'
     and m.external_id = 'tg:' || s.telegram_bot_id || ':'
       || (v_body #>> '{message,chat,id}') || ':' || (v_body #>> '{message,message_id}')
   for update of m;
  if not found then
    raise exception 'telegram_followup_stage_move_message_invalid' using errcode = '23503';
  end if;

  select fe.* into v_existing
    from public.followup_enrollment_events fe
   where fe.organization_id = p_organization_id
     and fe.enrollment_id = p_enrollment_id
     and fe.idempotency_key = p_idempotency_key
   for update;
  if found then
    if v_existing.event_type is distinct from 'move_to_stage_on_reply'
       or v_existing.payload ->> 'from_stage_id' is distinct from p_from_stage_id::text
       or v_existing.payload ->> 'to_stage_id' is distinct from p_to_stage_id::text then
      raise exception 'telegram_followup_stage_move_replay_conflict' using errcode = 'PT409';
    end if;
    return jsonb_build_object(
      'status', 'already_applied',
      'lead_id', v_existing.payload ->> 'lead_id',
      'stage_event_id', v_existing.payload ->> 'stage_event_id'
    );
  end if;

  select fe.* into v_failure
    from public.followup_enrollment_events fe
   where fe.organization_id = p_organization_id
     and fe.enrollment_id = p_enrollment_id
     and fe.idempotency_key = p_idempotency_key || ':falha'
   for update;
  if found then
    if v_failure.event_type is distinct from 'move_to_stage_on_reply_failed'
       or v_failure.payload ->> 'de_stage_id' is distinct from p_from_stage_id::text
       or v_failure.payload ->> 'para_stage_id' is distinct from p_to_stage_id::text then
      raise exception 'telegram_followup_stage_move_failure_replay_conflict' using errcode = 'PT409';
    end if;
    return jsonb_build_object(
      'status', 'rejected',
      'reason', v_failure.payload ->> 'motivo'
    );
  end if;

  select e.* into v_enrollment
    from public.followup_enrollments e
   where e.id = p_enrollment_id
     and e.organization_id = p_organization_id
     and e.contact_id = p_contact_id
     and e.conversation_id = p_conversation_id
   for update;
  if not found or v_enrollment.revision is distinct from p_revision
     or v_enrollment.status not in ('active', 'waiting_reply') then
    raise exception 'telegram_followup_stage_move_enrollment_stale' using errcode = 'PT409';
  end if;

  select l.* into v_lead
    from public.crm_leads l
   where l.organization_id = p_organization_id
     and l.contact_id = p_contact_id
     and l.stage_id = p_from_stage_id
     and l.status = 'open'
   order by l.created_at desc, l.id
   limit 1
   for update;
  if not found then
    -- The selected card may have left the source stage between enrollment and
    -- this reply. Record the terminal refusal inside this same claim so replay
    -- cannot create a second receipt or move a different card.
    insert into public.followup_enrollment_events (
      organization_id, enrollment_id, node_id, event_type, payload, idempotency_key
    ) values (
      p_organization_id, p_enrollment_id, v_enrollment.current_node_id,
      'move_to_stage_on_reply_failed',
      jsonb_build_object(
        'de_stage_id', p_from_stage_id,
        'para_stage_id', p_to_stage_id,
        'motivo', 'sem_negocio_na_etapa'
      ),
      p_idempotency_key || ':falha'
    );
    return jsonb_build_object('status', 'rejected', 'reason', 'sem_negocio_na_etapa');
  end if;

  select s.* into v_from
    from public.crm_stages s
   where s.id = p_from_stage_id
     and s.organization_id = p_organization_id
     and s.pipeline_id = v_lead.pipeline_id
     and s.is_archived is not true;
  if not found then
    raise exception 'stage_not_found' using errcode = '23503';
  end if;

  select s.* into v_to
    from public.crm_stages s
   where s.id = p_to_stage_id
     and s.organization_id = p_organization_id
     and s.pipeline_id = v_lead.pipeline_id
     and s.is_archived is not true;
  if not found then
    raise exception 'stage_pipeline_mismatch' using errcode = '23503';
  end if;

  select p.settings into v_pipeline_settings
    from public.crm_pipelines p
   where p.id = v_lead.pipeline_id
     and p.organization_id = p_organization_id;

  -- Follow-up stage movement has no user-supplied reason. Preserve the same
  -- per-pipeline win-reason policy as moveLeadHandler; recurring value is not
  -- a proxy for a business reason.
  v_won_reason := nullif(btrim(v_lead.won_reason), '');
  if v_to.is_won and coalesce(jsonb_typeof(v_pipeline_settings -> 'won_reasons'), '') = 'array'
     and jsonb_array_length(v_pipeline_settings -> 'won_reasons') > 0
     and v_won_reason is not null then
    select exists (
      select 1
        from jsonb_array_elements(v_pipeline_settings -> 'won_reasons') as item(value)
       where jsonb_typeof(item.value) = 'string'
         and item.value #>> '{}' = v_won_reason
    ) into v_won_reason_allowed;
    if not v_won_reason_allowed then
      raise exception 'won_reason_invalid' using errcode = '23514';
    end if;
  end if;
  if v_to.is_won
     and coalesce((v_pipeline_settings ->> 'won_reason_required')::boolean, false)
     and v_won_reason is null then
    raise exception 'won_reason_required' using errcode = '23514';
  end if;

  -- Keep the generic moveLeadHandler contract: without a current or supplied
  -- lost reason, a move to the loss stage is a terminal business refusal. Do
  -- not throw and retry this same webhook forever; persist its claim-aware
  -- receipt without mutating the lead.
  if v_to.is_lost and coalesce(v_lead.lost_reason, '') = '' then
    insert into public.followup_enrollment_events (
      organization_id, enrollment_id, node_id, event_type, payload, idempotency_key
    ) values (
      p_organization_id, p_enrollment_id, v_enrollment.current_node_id,
      'move_to_stage_on_reply_failed',
      jsonb_build_object(
        'de_stage_id', p_from_stage_id,
        'para_stage_id', p_to_stage_id,
        'motivo', 'lost_reason_required'
      ),
      p_idempotency_key || ':falha'
    );
    return jsonb_build_object('status', 'rejected', 'reason', 'lost_reason_required');
  end if;

  select coalesce(min(l.position_in_stage) - 1000, 1000)
    into v_position
    from public.crm_leads l
   where l.organization_id = p_organization_id
     and l.stage_id = p_to_stage_id
     and l.status = 'open'
     and l.id <> v_lead.id;

  v_reason := 'Movido de ' || v_from.name || ' para ' || v_to.name;
  select public.fn_crm_lead_stage_transition_write(
    p_organization_id,
    v_lead.id,
    v_lead.updated_at,
    p_from_stage_id,
    p_to_stage_id,
    v_position,
    null,
    null,
    'telegram_webhook',
    'followup:' || p_enrollment_id::text,
    jsonb_build_object(
      'actor_type', 'webhook_source',
      'actor_id', 'followup:' || p_enrollment_id::text,
      'actor_kind', 'system'
    ),
    jsonb_build_object(
      'organization_id', p_organization_id,
      'lead_id', v_lead.id,
      'contact_id', p_contact_id,
      'source_module', 'crm',
      'source_id', v_lead.id,
      'type', 'stage_changed',
      'actor_kind', 'system',
      'reason', v_reason,
      'payload', jsonb_build_object(
        'from_stage_id', p_from_stage_id,
        'to_stage_id', p_to_stage_id,
        'pipeline_id', v_lead.pipeline_id
      )
    ),
    p_event_id,
    p_claim_token
  ) into v_transition;
  v_stage_event_id := nullif(v_transition ->> 'stage_event_id', '')::uuid;

  select l.* into v_lead
    from public.crm_leads l
   where l.id = v_lead.id and l.organization_id = p_organization_id;

  insert into public.followup_enrollment_events (
    organization_id, enrollment_id, node_id, event_type, payload, idempotency_key
  ) values (
    p_organization_id,
    p_enrollment_id,
    v_enrollment.current_node_id,
    'move_to_stage_on_reply',
    jsonb_build_object(
      'from_stage_id', p_from_stage_id,
      'to_stage_id', p_to_stage_id,
      'stage_event_id', v_stage_event_id,
      'lead_id', v_lead.id
    ),
    p_idempotency_key
  );

  insert into public.api_audit_log (
    organization_id, actor_user_id, actor_api_token_id, acting_as_platform_admin,
    actor_ip, actor_user_agent, action, resource_type, resource_id,
    request_id, bypassed_rls, metadata
  ) values (
    p_organization_id, null, null, false, null, null, 'lead.moved',
    'crm_lead', v_lead.id, 'followup:' || p_enrollment_id::text, false,
    jsonb_build_object(
      'from_stage_id', p_from_stage_id,
      'to_stage_id', p_to_stage_id,
      'position_in_stage', v_position,
      'actor_type', 'webhook_source',
      'actor_id', 'followup:' || p_enrollment_id::text
    )
  );

  return jsonb_build_object(
    'status', 'applied',
    'lead_id', v_lead.id,
    'stage_event_id', v_stage_event_id,
    'position_in_stage', v_position,
    'status_after', v_lead.status
  );
end;
$$;

revoke all on function public.fn_telegram_followup_move_stage_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, bigint, text
) from public, anon, authenticated;
grant execute on function public.fn_telegram_followup_move_stage_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, bigint, text
) to service_role;

notify pgrst, 'reload schema';
