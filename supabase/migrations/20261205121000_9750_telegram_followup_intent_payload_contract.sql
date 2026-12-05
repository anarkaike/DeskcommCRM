-- manifest: Restrict a durable followup_turn intent to the enrollment and exact inbound message it advances.

begin;

-- Block concurrent writes before checking legacy rows, so the preflight and
-- validated constraint cover one stable table state.
lock table public.telegram_inbound_response_decisions in share row exclusive mode;

do $$
declare
  v_has_legacy_payload boolean;
begin
  select exists (
    select 1
      from public.telegram_inbound_response_decisions d
     where d.intent_kind = 'followup_turn'
       and not (
         jsonb_typeof(d.intent_payload) = 'object'
         and d.intent_payload ?& array['followup_enrollment_id', 'inbound_message_id']
         and d.intent_payload - 'followup_enrollment_id' - 'inbound_message_id' = '{}'::jsonb
         and coalesce(d.intent_payload ->> 'followup_enrollment_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
         and coalesce(d.intent_payload ->> 'inbound_message_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
       )
  ) into v_has_legacy_payload;
  if v_has_legacy_payload then
    raise exception 'telegram_inbound_response_followup_payload_legacy_invalid'
      using errcode = '23514';
  end if;

  if not exists (
    select 1
      from pg_constraint
     where conrelid = 'public.telegram_inbound_response_decisions'::regclass
       and conname = 'telegram_inbound_response_followup_payload_check'
  ) then
    alter table public.telegram_inbound_response_decisions
      add constraint telegram_inbound_response_followup_payload_check
      check (
        intent_kind <> 'followup_turn'
        or (
          jsonb_typeof(intent_payload) = 'object'
          and intent_payload ?& array['followup_enrollment_id', 'inbound_message_id']
          and intent_payload - 'followup_enrollment_id' - 'inbound_message_id' = '{}'::jsonb
          and coalesce(intent_payload ->> 'followup_enrollment_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
          and coalesce(intent_payload ->> 'inbound_message_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
        )
      ) not valid;
  end if;
end;
$$;

alter table public.telegram_inbound_response_decisions
  validate constraint telegram_inbound_response_followup_payload_check;

commit;
