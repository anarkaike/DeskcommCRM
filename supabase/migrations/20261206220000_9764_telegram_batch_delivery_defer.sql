-- manifest: Requeues a fenced Telegram batch job before provider delivery and atomically returns its reservation lease when no send occurred.

create or replace function public.fn_telegram_defer_followup_batch_delivery_for_job(
  p_job_id uuid,
  p_job_worker_id text,
  p_job_claim_acquired_at timestamptz,
  p_organization_id uuid,
  p_delivery_claim_token uuid,
  p_run_after timestamptz,
  p_reason text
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
  if p_run_after is null or p_reason is null
     or p_reason not in (
       'telegram_parent_waiting',
       'telegram_delivery_busy',
       'telegram_before_send_deferred',
       'telegram_send_temporarily_rejected'
     ) then
    raise exception 'telegram_followup_batch_defer_input_invalid' using errcode = '22023';
  end if;
  v_run_after := greatest(p_run_after, v_now + interval '1 second');
  if v_run_after > v_now + interval '7 days' then
    raise exception 'telegram_followup_batch_defer_window_invalid' using errcode = '22023';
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
    raise exception 'telegram_followup_batch_defer_receipt_missing' using errcode = '23503';
  end if;

  if p_delivery_claim_token is null then
    if v_receipt.status = 'pending' then
      null;
    elsif v_receipt.status = 'sending' and v_receipt.claimed_until > v_now then
      v_run_after := greatest(v_run_after, v_receipt.claimed_until);
    elsif v_receipt.status = 'sending' and v_receipt.claimed_until <= v_now then
      update public.telegram_followup_batch_receipts
         set status = 'ambiguous', claim_token = null, claimed_until = null,
             last_error_code = 'telegram_delivery_lease_expired', updated_at = v_now
       where id = v_receipt.id and organization_id = p_organization_id
         and status = 'sending' and claimed_until <= v_now;
      if not found then
        raise exception 'telegram_followup_batch_defer_receipt_race' using errcode = 'PT409';
      end if;
      return jsonb_build_object('status', 'ambiguous', 'receipt_id', v_receipt.id);
    else
      raise exception 'telegram_followup_batch_defer_state_invalid' using errcode = 'PT409';
    end if;
  else
    if v_receipt.status <> 'sending'
       or v_receipt.claim_token is distinct from p_delivery_claim_token then
      raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
    end if;
    update public.telegram_followup_batch_receipts
       set status = 'pending', claim_token = null, claimed_until = null,
           attempts = greatest(attempts - 1, 0), last_error_code = p_reason, updated_at = v_now
     where id = v_receipt.id and organization_id = p_organization_id
       and status = 'sending' and claim_token = p_delivery_claim_token;
    if not found then
      raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
    end if;
  end if;

  update public.job_queue
     set status = 'pending', run_after = v_run_after,
         attempts = greatest(attempts - 1, 0), locked_by = null, locked_at = null,
         last_error = p_reason
   where id = p_job_id and organization_id = p_organization_id
     and kind = 'followup_turn' and status = 'running'
     and locked_by = p_job_worker_id and locked_at = p_job_claim_acquired_at;
  if not found then
    raise exception 'telegram_followup_batch_job_claim_lost' using errcode = 'PT409';
  end if;

  return jsonb_build_object('status', 'requeued', 'receipt_id', v_receipt.id, 'run_after', v_run_after);
end;
$$;

revoke all on function public.fn_telegram_defer_followup_batch_delivery_for_job(
  uuid, text, timestamptz, uuid, uuid, timestamptz, text
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_defer_followup_batch_delivery_for_job(
  uuid, text, timestamptz, uuid, uuid, timestamptz, text
) to service_role;

notify pgrst, 'reload schema';
