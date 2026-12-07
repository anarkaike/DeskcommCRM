-- manifest: Pause a fenced Telegram follow-up batch for team review only after a known no-send terminal outcome; preserve reservations and alert atomically.

create or replace function public.fn_telegram_pause_followup_batch_no_send_for_job(
  p_job_id uuid,
  p_job_worker_id text,
  p_job_claim_acquired_at timestamptz,
  p_organization_id uuid,
  p_delivery_claim_token uuid,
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
  v_receipt_status text;
begin
  if p_reason is null or p_reason not in (
    'telegram_batch_ai_no_output',
    'telegram_batch_before_send_veto',
    'telegram_batch_permanent_send_guard'
  ) then
    raise exception 'telegram_followup_batch_pause_reason_invalid' using errcode = '22023';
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
    raise exception 'telegram_followup_batch_pause_receipt_missing' using errcode = '23503';
  end if;

  if p_reason = 'telegram_batch_ai_no_output' then
    if v_job.attempts < v_job.max_attempts then
      raise exception 'telegram_followup_batch_pause_attempts_not_exhausted' using errcode = 'PT409';
    end if;
    if v_receipt.status <> 'sending'
       or p_delivery_claim_token is null
       or v_receipt.claim_token is distinct from p_delivery_claim_token
       or v_receipt.claimed_until <= v_now then
      raise exception 'telegram_followup_batch_pause_state_invalid' using errcode = 'PT409';
    end if;
    v_receipt_status := 'failed';
  else
    if v_receipt.status <> 'sending'
       or p_delivery_claim_token is null
       or v_receipt.claim_token is distinct from p_delivery_claim_token
       or v_receipt.claimed_until <= v_now then
      raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
    end if;
    v_receipt_status := 'cancelled';
  end if;

  -- This operation is only for a call site that can prove the provider was
  -- never called/accepted. Any timeout or uncertain response uses the
  -- dedicated ambiguous transition instead and keeps its delivery token.
  if v_receipt.external_message_id is not null then
    raise exception 'telegram_followup_batch_pause_external_message_exists' using errcode = 'PT409';
  end if;

  update public.telegram_followup_batch_receipts
     set status = v_receipt_status,
         claim_token = null,
         claimed_until = null,
         last_error_code = p_reason,
         updated_at = v_now
   where id = v_receipt.id
     and organization_id = p_organization_id
     and status = v_receipt.status
     and claim_token is not distinct from v_receipt.claim_token;
  if not found then
    raise exception 'telegram_followup_batch_delivery_claim_lost' using errcode = 'PT409';
  end if;

  -- Keep telegram_followup_batch_items.released_at NULL. Cron and singular
  -- workers must not resume these steps until a human resolves the paused batch.
  update public.job_queue
     set status = 'dead', locked_by = null, locked_at = null,
         last_error = p_reason
   where id = p_job_id
     and organization_id = p_organization_id
     and kind = 'followup_turn'
     and status = 'running'
     and locked_by = p_job_worker_id
     and locked_at = p_job_claim_acquired_at;
  if not found then
    raise exception 'telegram_followup_batch_job_claim_lost' using errcode = 'PT409';
  end if;

  insert into public.agent_inbox_items (
    organization_id, kind, severity, title, body, ref_kind, ref_id
  ) values (
    p_organization_id,
    'job_dead',
    'critical',
    'Lote de follow-up do Telegram pausado para revisão',
    'kind=followup_turn; attempts=' || v_job.attempts
      || '; Motivo: ' || p_reason || '; as inscrições permanecem reservadas.',
    'job_queue',
    p_job_id
  );

  return jsonb_build_object(
    'status', 'paused_for_team',
    'receipt_id', v_receipt.id,
    'receipt_status', v_receipt_status,
    'reservations_preserved', true
  );
end;
$$;

revoke all on function public.fn_telegram_pause_followup_batch_no_send_for_job(
  uuid, text, timestamptz, uuid, uuid, text
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_pause_followup_batch_no_send_for_job(
  uuid, text, timestamptz, uuid, uuid, text
) to service_role;

notify pgrst, 'reload schema';
