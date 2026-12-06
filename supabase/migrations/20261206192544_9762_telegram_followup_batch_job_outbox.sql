-- manifest: Turn a completed, claim-owned Telegram batch intent into exactly one durable job on the existing agent worker queue.

begin;

create or replace function public.fn_telegram_enqueue_followup_batch_job_claimed(
  p_intent_event_id uuid,
  p_event_claim_token uuid,
  p_organization_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_intent public.event_log%rowtype;
  v_parent public.event_log%rowtype;
  v_receipt public.telegram_followup_batch_receipts%rowtype;
  v_decision public.telegram_inbound_response_decisions%rowtype;
  v_conversation public.conversations%rowtype;
  v_message public.messages%rowtype;
  v_demand_revision bigint;
  v_demand_closed_at timestamptz;
  v_boundary jsonb;
  v_payload jsonb;
  v_job_id uuid;
  v_replayed boolean := false;
begin
  if p_intent_event_id is null or p_event_claim_token is null or p_organization_id is null then
    raise exception 'telegram_followup_batch_job_input_invalid' using errcode = '22023';
  end if;

  perform public.fn_event_log_assert_claim(
    p_intent_event_id, p_event_claim_token, p_organization_id
  );
  select * into v_intent
    from public.event_log e
   where e.id = p_intent_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'telegram.inbound_response_intent'
     and e.entity_kind = 'message'
   for update;
  if not found then
    raise exception 'telegram_followup_batch_job_intent_missing' using errcode = '23503';
  end if;

  select * into v_receipt
    from public.telegram_followup_batch_receipts r
   where r.organization_id = p_organization_id
     and r.intent_event_id = p_intent_event_id
   for update;
  if not found then
    return jsonb_build_object('status', 'not_batch');
  end if;
  if v_receipt.response_kind = 'no_outbound' then
    return jsonb_build_object('status', 'no_outbound', 'receipt_id', v_receipt.id);
  end if;
  if v_receipt.response_kind <> 'single_response' then
    raise exception 'telegram_followup_batch_job_response_kind_invalid' using errcode = 'PT409';
  end if;

  if v_intent.payload ->> 'decision_id' is distinct from v_receipt.decision_id::text
     or v_intent.payload ->> 'source_event_id' is distinct from v_receipt.source_event_id::text
     or v_intent.payload ->> 'message_id' is distinct from v_receipt.message_id::text then
    raise exception 'telegram_followup_batch_job_intent_mismatch' using errcode = 'PT409';
  end if;

  select * into v_parent
    from public.event_log e
   where e.id = v_receipt.source_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event'
   for share;
  if not found then
    raise exception 'telegram_followup_batch_job_parent_missing' using errcode = '23503';
  end if;
  if v_parent.status <> 'done'
     or not coalesce(v_parent.consumed_by @> array['telegram-claimed-ingest']::text[], false) then
    return jsonb_build_object('status', 'parent_waiting', 'receipt_id', v_receipt.id);
  end if;

  select * into v_decision
    from public.telegram_inbound_response_decisions d
   where d.organization_id = p_organization_id
     and d.id = v_receipt.decision_id
     and d.intent_event_id = p_intent_event_id
     and d.event_id = v_receipt.source_event_id
     and d.message_id = v_receipt.message_id
     and d.owner = 'followup'
     and d.intent_kind = 'followup_turn'
     and v_intent.payload -> 'intent_payload' is not distinct from d.intent_payload
     and public.fn_telegram_followup_payload_contract_ok(d.intent_payload)
     and d.intent_payload #>> '{followup_batch_response,kind}' = 'single_response'
   for share;
  if not found then
    raise exception 'telegram_followup_batch_job_decision_mismatch' using errcode = 'PT409';
  end if;

  select * into v_conversation
    from public.conversations c
   where c.organization_id = p_organization_id
     and c.id = v_decision.conversation_id
     and c.contact_id = v_decision.contact_id
     and c.channel_session_id = v_decision.channel_session_id
     and c.status not in ('closed', 'resolved', 'archived')
   for share;
  if not found then
    raise exception 'telegram_followup_batch_job_conversation_mismatch' using errcode = 'PT409';
  end if;

  select * into v_message
    from public.messages m
   where m.organization_id = p_organization_id
     and m.id = v_receipt.message_id
     and m.contact_id = v_decision.contact_id
     and m.conversation_id = v_conversation.id
     and m.channel_session_id = v_conversation.channel_session_id
     and m.direction = 'inbound'
   for share;
  if not found
     or v_message.service_revision is null
     or v_message.service_revision <> v_conversation.service_revision
     or v_message.demanda_id is distinct from v_conversation.current_demanda_id then
    raise exception 'telegram_followup_batch_job_inbound_boundary_stale' using errcode = 'PT409';
  end if;

  if v_conversation.current_demanda_id is not null then
    select d.revision, d.fechada_em into v_demand_revision, v_demand_closed_at
    from public.demandas d
   where d.organization_id = p_organization_id
     and d.contact_id = v_conversation.contact_id
       and d.id = v_conversation.current_demanda_id
   for share;
    if not found or v_demand_revision is null or v_demand_closed_at is not null
       or v_message.demanda_revision is distinct from v_demand_revision then
      raise exception 'telegram_followup_batch_job_demand_boundary_invalid' using errcode = 'PT409';
    end if;
  end if;
  v_boundary := jsonb_build_object(
    'organization_id', p_organization_id,
    'contact_id', v_conversation.contact_id,
    'conversation_id', v_conversation.id,
    'service_revision', v_message.service_revision::float8,
    'demanda_id', v_message.demanda_id,
    'demanda_revision', v_message.demanda_revision::float8
  );
  v_payload := jsonb_build_object(
    'conversation_id', v_conversation.id,
    'contact_id', v_conversation.contact_id,
    'channel_session_id', v_conversation.channel_session_id,
    'inbound_message_id', v_receipt.message_id,
    'telegram_batch_receipt_id', v_receipt.id,
    'telegram_intent_event_id', p_intent_event_id,
    'service_boundary', v_boundary
  );

  insert into public.job_queue (
    organization_id, contact_id, kind, source_event_id, payload, priority, max_attempts
  ) values (
    p_organization_id, v_decision.contact_id, 'followup_turn', p_intent_event_id,
    v_payload, 100, 5
  ) on conflict (organization_id, source_event_id) where source_event_id is not null do nothing
  returning id into v_job_id;

  if v_job_id is null then
    v_replayed := true;
    select j.id into v_job_id
      from public.job_queue j
     where j.organization_id = p_organization_id
       and j.source_event_id = p_intent_event_id
       and j.kind = 'followup_turn'
       and j.contact_id = v_decision.contact_id
       and j.payload ->> 'telegram_batch_receipt_id' = v_receipt.id::text
       and j.payload ->> 'telegram_intent_event_id' = p_intent_event_id::text;
    if not found then
      raise exception 'telegram_followup_batch_job_replay_conflict' using errcode = 'PT409';
    end if;
  end if;

  return jsonb_build_object(
    'status', 'enqueued', 'receipt_id', v_receipt.id,
    'job_id', v_job_id, 'replayed', v_replayed
  );
end;
$$;

revoke all on function public.fn_telegram_enqueue_followup_batch_job_claimed(uuid, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_enqueue_followup_batch_job_claimed(uuid, uuid, uuid)
  to service_role;

notify pgrst, 'reload schema';

commit;
