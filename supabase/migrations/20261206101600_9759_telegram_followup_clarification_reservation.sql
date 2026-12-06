-- manifest: Keep Telegram clarification candidates out of the follow-up cron until selection effects settle; reject opens over active leases and expire stale questions.
begin;

-- A clarification with a recorded M2 selection is still awaiting application:
-- migration 9754 records the choice but does not yet apply the selected graph steps.
-- Keep both pending and resolved candidates reserved; only cancellation/expiration
-- or a future atomic settlement may release the rows.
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
         select 1
           from public.telegram_followup_clarifications c
          where c.organization_id = f.organization_id
            and f.id = any(c.candidate_enrollment_ids)
            and (
              (c.status = 'pending' and c.expires_at > now())
              or c.status = 'resolved'
            )
       )
  ),
  fila as (
    select f.id, f.next_eval_at, f.posicao_na_org
      from orgs
      cross join lateral (
        select d.id,
               d.next_eval_at,
               row_number() over (order by d.next_eval_at) as posicao_na_org
          from public.followup_enrollments d
         where d.organization_id = orgs.organization_id
           and d.status in ('active', 'waiting_reply', 'dormente')
           and d.next_eval_at <= now()
           and (d.claimed_until is null or d.claimed_until < now())
           and not exists (
             select 1
               from public.telegram_followup_clarifications c
              where c.organization_id = d.organization_id
                and d.id = any(c.candidate_enrollment_ids)
                and (
                  (c.status = 'pending' and c.expires_at > now())
                  or c.status = 'resolved'
                )
           )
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

-- The 9753 opener already locks candidate enrollment rows before inserting. This
-- trigger rechecks those locked rows at the insertion boundary so an enrollment
-- claimed by the cron cannot become a clarification candidate mid-turn.
create or replace function public.fn_telegram_guard_clarification_candidate_lease()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_candidate record;
  v_count integer := 0;
begin
  for v_candidate in
    select en.id, en.status, en.claimed_until
      from public.followup_enrollments en
     where en.organization_id = new.organization_id
       and en.id = any(new.candidate_enrollment_ids)
     order by en.id
     for update
  loop
    v_count := v_count + 1;
    if v_candidate.status is distinct from 'waiting_reply' then
      raise exception 'telegram_followup_clarification_candidate_stale'
        using errcode = 'PT409';
    end if;
    if v_candidate.claimed_until is not null
       and v_candidate.claimed_until > clock_timestamp() then
      raise exception 'telegram_followup_clarification_candidate_claimed'
        using errcode = 'PT409';
    end if;
  end loop;

  if v_count <> cardinality(new.candidate_enrollment_ids) then
    raise exception 'telegram_followup_clarification_candidate_missing'
      using errcode = 'PT409';
  end if;
  return new;
end;
$$;

revoke all on function public.fn_telegram_guard_clarification_candidate_lease()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_telegram_guard_clarification_candidate_lease
  on public.telegram_followup_clarifications;
create trigger trg_telegram_guard_clarification_candidate_lease
before insert on public.telegram_followup_clarifications
for each row execute function public.fn_telegram_guard_clarification_candidate_lease();

-- Expire an old unanswered clarification before the 9753 core opener checks the
-- one-pending-per-conversation rule. The core stays private to this wrapper so a
-- caller cannot skip expiry cleanup or the lease trigger.
create or replace function public.fn_telegram_open_followup_clarification_reserved(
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
begin
  perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id);

  update public.telegram_followup_clarifications
     set status = 'expired', updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and conversation_id = p_conversation_id
     and status = 'pending'
     and expires_at <= clock_timestamp();

  if exists (
    select 1
      from public.telegram_followup_clarifications c
     where c.organization_id = p_organization_id
       and c.conversation_id = p_conversation_id
       and c.status = 'resolved'
  ) then
    raise exception 'telegram_followup_clarification_settlement_pending'
      using errcode = 'PT409';
  end if;

  return public.fn_telegram_open_followup_clarification_claimed(
    p_event_id, p_claim_token, p_organization_id, p_archive_id,
    p_channel_session_id, p_message_id, p_contact_id, p_conversation_id,
    p_candidate_enrollment_ids, p_question, p_policy_version, p_decision_context
  );
end;
$$;

revoke all on function public.fn_telegram_open_followup_clarification_reserved(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid[], text, bigint, jsonb
) from public, anon, authenticated, service_role;
grant execute on function public.fn_telegram_open_followup_clarification_reserved(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid[], text, bigint, jsonb
) to service_role;

revoke all on function public.fn_telegram_open_followup_clarification_claimed(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid[], text, bigint, jsonb
) from service_role;

alter table public.telegram_followup_clarifications
  drop constraint if exists telegram_followup_clarifications_status_check;
alter table public.telegram_followup_clarifications
  add constraint telegram_followup_clarifications_status_check
  check (status in ('pending', 'resolved', 'applied', 'cancelled', 'expired'));

do $clarification_settlement_constraint$
declare
  v_constraint record;
begin
  for v_constraint in
    select conname
      from pg_constraint
     where conrelid = 'public.telegram_followup_clarifications'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) like '%resolved_enrollment_ids%'
  loop
    execute format(
      'alter table public.telegram_followup_clarifications drop constraint %I',
      v_constraint.conname
    );
  end loop;
end
$clarification_settlement_constraint$;

alter table public.telegram_followup_clarifications
  drop constraint if exists telegram_followup_clarifications_resolution_state_check;
alter table public.telegram_followup_clarifications
  add constraint telegram_followup_clarifications_resolution_state_check
  check (
    (status = 'pending' and resolution_message_id is null and resolved_enrollment_ids is null)
    or (status in ('resolved', 'applied') and resolution_message_id is not null and resolved_enrollment_ids is not null)
    or (status in ('cancelled', 'expired') and resolved_enrollment_ids is null)
  );

drop index if exists public.telegram_followup_clarifications_one_pending_per_conversation;
create unique index if not exists telegram_followup_clarifications_one_open_per_conversation
  on public.telegram_followup_clarifications (organization_id, conversation_id)
  where status in ('pending', 'resolved');

comment on column public.telegram_followup_clarifications.status is
  'pending = awaiting M2; resolved = selection recorded but follow-up effects still await atomic settlement; applied = settlement committed; cancelled/expired release candidate reservations.';

comment on function public.fn_telegram_open_followup_clarification_reserved(
  uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid, uuid[], text, bigint, jsonb
) is
  'Expires stale pending clarifications, rejects unresolved selected batches, and opens under the active event claim; candidate leases are checked at insert.';

notify pgrst, 'reload schema';

commit;
