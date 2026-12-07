-- manifest: Requeues known AI no-output attempts without releasing batch reservations, then pauses for team when the fenced job retry budget is exhausted.

create or replace function public.fn_telegram_retry_followup_batch_ai_no_output_for_job(
  p_job_id uuid,
  p_job_worker_id text,
  p_job_claim_acquired_at timestamptz,
  p_organization_id uuid,
  p_delivery_claim_token uuid,
  p_run_after timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.job_queue%rowtype;
  v_receipt public.telegram_followup_batch_receipts%rowtype;
  v_now timestamptz := clock_timestamp();
  v_run_after timestamptz;
begin
  if p_delivery_claim_token is null or p_run_after is null then
    raise exception 'telegram_followup_batch_no_output_retry_input_invalid' using errcode = '22023';
  end if;
  v_run_after := greatest(p_run_after, v_now + interval '1 second');
  if v_run_after > v_now + interval '7 days' then
    raise exception 'telegram_followup_batch_no_output_retry_window_invalid' using errcode = '22023';
  end if;

  v_job := public.fn_telegram_assert_followup_batch_job_claim(
    p_job_id, p_job_worker_id, p_job_claim_acquired_at, p_organization_id
  );
  select * into v_receipt
    from public.telegram_followup_batch_receipts r
   where r.organization_id = p_organization_id
     and r.intent_event_id = v_job.source_event_id
     and r.id = (v_job.payload ->> 'telegram_batch_receipt_id')::uuid
   for update;
  if not found then
    raise exception 'telegram_followup_batch_no_output_receipt_missing' using errcode = '23503';
  end if;
  if v_receipt.status <> 'sending'
     or v_receipt.claim_token is distinct from p_delivery_claim_token
     or v_receipt.claimed_until <= v_now
     or v_receipt.external_message_id is not null then
    raise exception 'telegram_followup_batch_no_output_delivery_claim_lost' using errcode = 'PT409';
  end if;

  if v_job.attempts >= v_job.max_attempts then
    return public.fn_telegram_pause_followup_batch_no_send_for_job(
      p_job_id, p_job_worker_id, p_job_claim_acquired_at,
      p_organization_id, p_delivery_claim_token, 'telegram_batch_ai_no_output'
    );
  end if;

  update public.telegram_followup_batch_receipts
     set status = 'pending', claim_token = null, claimed_until = null,
         last_error_code = 'telegram_batch_ai_no_output', updated_at = v_now
   where id = v_receipt.id and organization_id = p_organization_id
     and status = 'sending' and claim_token = p_delivery_claim_token
     and claimed_until > v_now;
  if not found then
    raise exception 'telegram_followup_batch_no_output_delivery_claim_lost' using errcode = 'PT409';
  end if;

  -- Keep both attempt counters: this is a real bounded AI attempt, not a wait or
  -- a transient transport retry. Active reservations stay held through replay.
  update public.job_queue
     set status = 'pending', run_after = v_run_after,
         locked_by = null, locked_at = null,
         last_error = 'telegram_batch_ai_no_output'
   where id = p_job_id and organization_id = p_organization_id
     and kind = 'followup_turn' and status = 'running'
     and locked_by = p_job_worker_id and locked_at = p_job_claim_acquired_at
     and attempts = v_job.attempts and attempts < max_attempts;
  if not found then
    raise exception 'telegram_followup_batch_job_claim_lost' using errcode = 'PT409';
  end if;

  return jsonb_build_object(
    'status', 'requeued', 'receipt_id', v_receipt.id,
    'run_after', v_run_after, 'attempts', v_job.attempts,
    'reservations_preserved', true
  );
end;
$$;

revoke all on function public.fn_telegram_retry_followup_batch_ai_no_output_for_job(
  uuid, text, timestamptz, uuid, uuid, timestamptz
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_retry_followup_batch_ai_no_output_for_job(
  uuid, text, timestamptz, uuid, uuid, timestamptz
) to service_role;

notify pgrst, 'reload schema';
