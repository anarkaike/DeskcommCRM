-- manifest: Fence Telegram batch delivery claim, settlement and ambiguity with the current job_queue claim, not the already-released event_log claim.

begin;

create or replace function public.fn_telegram_assert_followup_batch_job_claim(
  p_job_id uuid,
  p_job_worker_id text,
  p_job_claim_acquired_at timestamptz,
  p_organization_id uuid
) returns public.job_queue
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.job_queue%rowtype;
  v_intent public.event_log%rowtype;
  v_receipt public.telegram_followup_batch_receipts%rowtype;
  v_receipt_id text;
begin
  if p_job_id is null or nullif(btrim(p_job_worker_id), '') is null
     or p_job_claim_acquired_at is null or p_organization_id is null then
    raise exception 'telegram_followup_batch_job_claim_input_invalid' using errcode = '22023';
  end if;

  select j.* into v_job
    from public.job_queue j
   where j.id = p_job_id
     and j.organization_id = p_organization_id
     and j.kind = 'followup_turn'
     and j.status = 'running'
     and j.locked_by = p_job_worker_id
     and j.locked_at = p_job_claim_acquired_at
   for update;
  if not found then
    raise exception 'telegram_followup_batch_job_claim_lost' using errcode = 'PT409';
  end if;

  v_receipt_id := v_job.payload ->> 'telegram_batch_receipt_id';
  if v_job.source_event_id is null
     or v_job.payload ->> 'telegram_intent_event_id' is distinct from v_job.source_event_id::text
     or v_receipt_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'telegram_followup_batch_job_payload_invalid' using errcode = 'PT409';
  end if;

  -- Keep the same intent -> receipt lock order as the outbox enqueue/replay RPC.
  -- The job claim is locked first; then intent is shared-locked before receipt.
  select e.* into v_intent
    from public.event_log e
   where e.id = v_job.source_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'telegram.inbound_response_intent'
     and e.entity_kind = 'message'
   for share;
  if not found then
    raise exception 'telegram_followup_batch_job_intent_missing' using errcode = '23503';
  end if;

  select r.* into v_receipt
    from public.telegram_followup_batch_receipts r
   where r.id = v_receipt_id::uuid
     and r.organization_id = p_organization_id
     and r.intent_event_id = v_job.source_event_id
   for update;
  if not found then
    raise exception 'telegram_followup_batch_job_receipt_mismatch' using errcode = 'PT409';
  end if;

  return v_job;
end;
$$;

revoke all on function public.fn_telegram_assert_followup_batch_job_claim(uuid, text, timestamptz, uuid)
  from public, anon, authenticated, service_role;

create or replace function public.fn_telegram_claim_followup_batch_delivery_for_job(
  p_job_id uuid,
  p_job_worker_id text,
  p_job_claim_acquired_at timestamptz,
  p_organization_id uuid,
  p_lease_seconds integer default 90
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.job_queue%rowtype;
  v_receipt public.telegram_followup_batch_receipts%rowtype;
  v_intent public.event_log%rowtype;
  v_parent public.event_log%rowtype;
  v_delivery_token uuid;
  v_intent_event_id uuid;
  v_receipt_id uuid;
  v_now timestamptz := clock_timestamp();
begin
  if p_lease_seconds is null or p_lease_seconds < 15 or p_lease_seconds > 300 then
    raise exception 'telegram_followup_batch_delivery_claim_input_invalid' using errcode = '22023';
  end if;
  v_job := public.fn_telegram_assert_followup_batch_job_claim(
    p_job_id, p_job_worker_id, p_job_claim_acquired_at, p_organization_id
  );
  v_intent_event_id := v_job.source_event_id;
  v_receipt_id := (v_job.payload ->> 'telegram_batch_receipt_id')::uuid;

  select * into v_receipt
    from public.telegram_followup_batch_receipts r
   where r.id = v_receipt_id
     and r.organization_id = p_organization_id
     and r.intent_event_id = v_intent_event_id
   for update;
  if not found then
    raise exception 'telegram_followup_batch_delivery_receipt_missing' using errcode = '23503';
  end if;
  if v_receipt.response_kind = 'no_outbound' then
    return jsonb_build_object('status', 'no_outbound', 'receipt_id', v_receipt.id);
  end if;
  if v_receipt.response_kind <> 'single_response' then
    raise exception 'telegram_followup_batch_delivery_response_kind_invalid' using errcode = 'PT409';
  end if;

  select * into v_intent
    from public.event_log e
   where e.id = v_intent_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'telegram.inbound_response_intent'
     and e.entity_kind = 'message'
   for share;
  if not found then
    raise exception 'telegram_followup_batch_delivery_intent_missing' using errcode = '23503';
  end if;
  select * into v_parent
    from public.event_log e
   where e.id = v_receipt.source_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event'
   for share;
  if not found then
    raise exception 'telegram_followup_batch_delivery_parent_missing' using errcode = '23503';
  end if;
  if v_parent.status <> 'done'
     or not coalesce(v_parent.consumed_by @> array['telegram-claimed-ingest']::text[], false) then
    return jsonb_build_object('status', 'parent_waiting', 'receipt_id', v_receipt.id);
  end if;

  if v_receipt.status = 'settled' then
    return jsonb_build_object(
      'status', 'settled', 'receipt_id', v_receipt.id,
      'external_message_id', v_receipt.external_message_id
    );
  end if;
  if v_receipt.status = 'ambiguous' then
    return jsonb_build_object('status', 'ambiguous', 'receipt_id', v_receipt.id);
  end if;
  if v_receipt.status in ('cancelled', 'failed') then
    return jsonb_build_object('status', v_receipt.status, 'receipt_id', v_receipt.id);
  end if;
  if v_receipt.status = 'sending' then
    if v_receipt.claimed_until > v_now then
      return jsonb_build_object(
        'status', 'busy', 'receipt_id', v_receipt.id,
        'retry_at', v_receipt.claimed_until
      );
    end if;
    update public.telegram_followup_batch_receipts
       set status = 'ambiguous', claim_token = null, claimed_until = null,
           last_error_code = 'telegram_delivery_lease_expired', updated_at = v_now
     where id = v_receipt.id and organization_id = p_organization_id
       and status = 'sending' and claimed_until <= v_now;
    return jsonb_build_object('status', 'ambiguous', 'receipt_id', v_receipt.id);
  end if;
  if v_receipt.status <> 'pending' then
    raise exception 'telegram_followup_batch_delivery_state_invalid' using errcode = 'PT409';
  end if;

  v_delivery_token := gen_random_uuid();
  update public.telegram_followup_batch_receipts
     set status = 'sending', claim_token = v_delivery_token,
         last_delivery_claim_token = v_delivery_token,
         claimed_until = v_now + make_interval(secs => p_lease_seconds),
         attempts = attempts + 1, last_error_code = null, updated_at = v_now
   where id = v_receipt.id and organization_id = p_organization_id and status = 'pending';
  if not found then
    raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
  end if;

  return jsonb_build_object(
    'status', 'claimed', 'receipt_id', v_receipt.id,
    'delivery_claim_token', v_delivery_token,
    'claimed_until', v_now + make_interval(secs => p_lease_seconds),
    'intent_payload', v_intent.payload -> 'intent_payload'
  );
end;
$$;

create or replace function public.fn_telegram_settle_followup_batch_delivery_core(
  p_organization_id uuid,
  p_intent_event_id uuid,
  p_receipt_id uuid,
  p_delivery_claim_token uuid,
  p_external_message_id text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_intent public.event_log%rowtype;
  v_parent public.event_log%rowtype;
  v_receipt public.telegram_followup_batch_receipts%rowtype;
  v_item record;
  v_action jsonb;
  v_action_event public.followup_enrollment_events%rowtype;
  v_enrollment public.followup_enrollments%rowtype;
  v_idempotency_key text;
  v_now timestamptz := clock_timestamp();
begin
  if p_intent_event_id is null or p_organization_id is null
     or p_receipt_id is null or p_delivery_claim_token is null
     or nullif(btrim(p_external_message_id), '') is null
     or octet_length(p_external_message_id) > 200 then
    raise exception 'telegram_followup_batch_delivery_settle_input_invalid' using errcode = '22023';
  end if;

  select * into v_intent
    from public.event_log e
   where e.id = p_intent_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'telegram.inbound_response_intent'
     and e.entity_kind = 'message'
   for share;
  if not found then
    raise exception 'telegram_followup_batch_delivery_intent_missing' using errcode = '23503';
  end if;

  select * into v_receipt
    from public.telegram_followup_batch_receipts r
   where r.id = p_receipt_id
     and r.organization_id = p_organization_id
     and r.intent_event_id = p_intent_event_id
   for update;
  if not found then
    raise exception 'telegram_followup_batch_delivery_receipt_missing' using errcode = '23503';
  end if;
  if v_receipt.status = 'settled' then
    if v_receipt.last_delivery_claim_token is distinct from p_delivery_claim_token
       or v_receipt.external_message_id is distinct from p_external_message_id then
      raise exception 'telegram_followup_batch_delivery_settle_conflict' using errcode = 'PT409';
    end if;
    return jsonb_build_object('status', 'settled', 'replayed', true);
  end if;
  if v_receipt.status = 'sending'
     and (v_receipt.claim_token is distinct from p_delivery_claim_token
       or v_receipt.claimed_until <= v_now) then
    raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
  elsif v_receipt.status = 'ambiguous'
     and v_receipt.last_delivery_claim_token is distinct from p_delivery_claim_token then
    raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
  elsif v_receipt.status not in ('sending', 'ambiguous') then
    raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
  end if;

  select * into v_parent
    from public.event_log e
   where e.id = v_receipt.source_event_id
     and e.organization_id = p_organization_id
     and e.event_type = 'channel.update_received'
     and e.entity_kind = 'webhook_event'
   for share;
  if not found or v_parent.status <> 'done'
     or not coalesce(v_parent.consumed_by @> array['telegram-claimed-ingest']::text[], false) then
    raise exception 'telegram_followup_batch_delivery_parent_not_done' using errcode = 'PT409';
  end if;

  for v_item in
    select i.enrollment_id, e.contact_id
      from public.telegram_followup_batch_items i
      join public.followup_enrollments e
        on e.organization_id = i.organization_id and e.id = i.enrollment_id
     where i.organization_id = p_organization_id
       and i.receipt_id = p_receipt_id
       and i.released_at is null
     order by e.contact_id, i.enrollment_id
     for update of i, e
  loop
    perform public.fn_service_lock(p_organization_id, v_item.contact_id);
    select * into v_enrollment
      from public.followup_enrollments e
     where e.organization_id = p_organization_id and e.id = v_item.enrollment_id
     for update;

    select action.value into v_action
      from jsonb_array_elements(
        v_intent.payload #> '{intent_payload,followup_batch_response,source_actions}'
      ) action(value)
     where action.value ->> 'enrollment_id' = v_item.enrollment_id::text;
    if v_action is null then
      raise exception 'telegram_followup_batch_delivery_action_missing' using errcode = 'PT409';
    end if;

    if v_action ->> 'kind' in ('fixed_text', 'ai_guidance') then
      if v_action ->> 'step_index' !~ '^[0-9]+$' then
        raise exception 'telegram_followup_batch_delivery_action_index_invalid' using errcode = 'PT409';
      end if;
      v_idempotency_key := 'telegram:' || v_receipt.source_event_id::text || ':'
        || v_item.enrollment_id::text || ':step:' || (v_action ->> 'step_index');
      select * into v_action_event
        from public.followup_enrollment_events e
       where e.organization_id = p_organization_id
         and e.enrollment_id = v_item.enrollment_id
         and e.idempotency_key = v_idempotency_key
         and e.event_type = 'turn_enqueued'
         and e.payload ->> 'purpose' = 'send_message'
       for share;
      if not found or v_enrollment.current_node_id is distinct from v_action_event.node_id
         or v_enrollment.status <> 'active' then
        raise exception 'telegram_followup_batch_delivery_action_stale' using errcode = 'PT409';
      end if;

      insert into public.followup_enrollment_events (
        organization_id, enrollment_id, node_id, event_type, payload, idempotency_key
      ) values (
        p_organization_id, v_item.enrollment_id, v_action_event.node_id, 'action_sent',
        jsonb_build_object(
          'telegram_batch_receipt_id', p_receipt_id,
          'external_message_id', p_external_message_id
        ),
        'telegram_batch:' || p_receipt_id::text || ':' || v_item.enrollment_id::text || ':action_sent'
      ) on conflict (enrollment_id, idempotency_key)
        where idempotency_key is not null do nothing;

      if not exists (
        select 1 from public.followup_enrollment_events e
         where e.organization_id = p_organization_id
           and e.enrollment_id = v_item.enrollment_id
           and e.idempotency_key = 'telegram_batch:' || p_receipt_id::text || ':'
             || v_item.enrollment_id::text || ':action_sent'
           and e.node_id = v_action_event.node_id
           and e.event_type = 'action_sent'
           and e.payload ->> 'external_message_id' = p_external_message_id
      ) then
        raise exception 'telegram_followup_batch_delivery_action_replay_conflict' using errcode = 'PT409';
      end if;
    elsif v_action ->> 'kind' <> 'no_outbound' then
      raise exception 'telegram_followup_batch_delivery_action_kind_invalid' using errcode = 'PT409';
    end if;
  end loop;

  update public.telegram_followup_batch_items
     set released_at = v_now
   where organization_id = p_organization_id and receipt_id = p_receipt_id
     and released_at is null;
  update public.telegram_followup_batch_receipts
     set status = 'settled', claim_token = null, claimed_until = null,
         external_message_id = p_external_message_id, last_error_code = null, updated_at = v_now
   where id = p_receipt_id and organization_id = p_organization_id
     and status in ('sending', 'ambiguous')
     and last_delivery_claim_token = p_delivery_claim_token
     and (status = 'ambiguous' or claim_token = p_delivery_claim_token);
  if not found then
    raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
  end if;

  return jsonb_build_object('status', 'settled', 'replayed', false);
end;
$$;

create or replace function public.fn_telegram_settle_followup_batch_delivery_for_job(
  p_job_id uuid,
  p_job_worker_id text,
  p_job_claim_acquired_at timestamptz,
  p_organization_id uuid,
  p_delivery_claim_token uuid,
  p_external_message_id text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.job_queue%rowtype;
  v_receipt_id uuid;
begin
  v_job := public.fn_telegram_assert_followup_batch_job_claim(
    p_job_id, p_job_worker_id, p_job_claim_acquired_at, p_organization_id
  );
  v_receipt_id := (v_job.payload ->> 'telegram_batch_receipt_id')::uuid;
  return public.fn_telegram_settle_followup_batch_delivery_core(
    p_organization_id, v_job.source_event_id, v_receipt_id,
    p_delivery_claim_token, p_external_message_id
  );
end;
$$;

create or replace function public.fn_telegram_mark_followup_batch_delivery_ambiguous_core(
  p_organization_id uuid,
  p_intent_event_id uuid,
  p_receipt_id uuid,
  p_delivery_claim_token uuid,
  p_error_code text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_receipt public.telegram_followup_batch_receipts%rowtype;
begin
  if p_intent_event_id is null or p_organization_id is null
     or p_receipt_id is null or p_delivery_claim_token is null
     or p_error_code not in ('telegram_transport_uncertain', 'telegram_timeout', 'telegram_response_unparseable') then
    raise exception 'telegram_followup_batch_delivery_ambiguous_input_invalid' using errcode = '22023';
  end if;
  select * into v_receipt
    from public.telegram_followup_batch_receipts r
   where r.id = p_receipt_id and r.organization_id = p_organization_id
     and r.intent_event_id = p_intent_event_id
   for update;
  if not found then
    raise exception 'telegram_followup_batch_delivery_receipt_missing' using errcode = '23503';
  end if;
  if v_receipt.status = 'ambiguous' then
    if v_receipt.last_delivery_claim_token is distinct from p_delivery_claim_token then
      raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
    end if;
    return jsonb_build_object('status', 'ambiguous', 'replayed', true);
  end if;
  if v_receipt.status <> 'sending'
     or v_receipt.claim_token is distinct from p_delivery_claim_token then
    raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
  end if;
  update public.telegram_followup_batch_receipts
     set status = 'ambiguous', claim_token = null, claimed_until = null,
         last_error_code = p_error_code, updated_at = clock_timestamp()
   where id = p_receipt_id and organization_id = p_organization_id
     and status = 'sending' and claim_token = p_delivery_claim_token;
  if not found then
    raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
  end if;
  return jsonb_build_object('status', 'ambiguous', 'replayed', false);
end;
$$;

create or replace function public.fn_telegram_mark_followup_batch_delivery_ambiguous_for_job(
  p_job_id uuid,
  p_job_worker_id text,
  p_job_claim_acquired_at timestamptz,
  p_organization_id uuid,
  p_delivery_claim_token uuid,
  p_error_code text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.job_queue%rowtype;
  v_receipt_id uuid;
begin
  v_job := public.fn_telegram_assert_followup_batch_job_claim(
    p_job_id, p_job_worker_id, p_job_claim_acquired_at, p_organization_id
  );
  v_receipt_id := (v_job.payload ->> 'telegram_batch_receipt_id')::uuid;
  return public.fn_telegram_mark_followup_batch_delivery_ambiguous_core(
    p_organization_id, v_job.source_event_id, v_receipt_id,
    p_delivery_claim_token, p_error_code
  );
end;
$$;

revoke all on function public.fn_telegram_settle_followup_batch_delivery_core(uuid, uuid, uuid, uuid, text)
  from public, anon, authenticated, service_role;
revoke all on function public.fn_telegram_mark_followup_batch_delivery_ambiguous_core(uuid, uuid, uuid, uuid, text)
  from public, anon, authenticated, service_role;

revoke execute on function public.fn_telegram_claim_followup_batch_delivery(uuid, uuid, uuid, integer) from service_role;
revoke execute on function public.fn_telegram_settle_followup_batch_delivery(uuid, uuid, uuid, uuid, uuid, text) from service_role;
revoke execute on function public.fn_telegram_mark_followup_batch_delivery_ambiguous(uuid, uuid, uuid, uuid, uuid, text) from service_role;

revoke all on function public.fn_telegram_claim_followup_batch_delivery_for_job(uuid, text, timestamptz, uuid, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_claim_followup_batch_delivery_for_job(uuid, text, timestamptz, uuid, integer) to service_role;

revoke all on function public.fn_telegram_settle_followup_batch_delivery_for_job(uuid, text, timestamptz, uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_settle_followup_batch_delivery_for_job(uuid, text, timestamptz, uuid, uuid, text) to service_role;

revoke all on function public.fn_telegram_mark_followup_batch_delivery_ambiguous_for_job(uuid, text, timestamptz, uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_mark_followup_batch_delivery_ambiguous_for_job(uuid, text, timestamptz, uuid, uuid, text) to service_role;

notify pgrst, 'reload schema';

commit;
