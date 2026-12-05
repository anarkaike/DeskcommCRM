-- manifest: Store one versioned organization policy for resolving Telegram messages that match multiple follow-ups.

create or replace function public.fn_definir_politica_followup_telegram(
  p_org uuid,
  p_policy text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings jsonb;
  v_current jsonb;
  v_previous_version bigint := 0;
  v_version bigint;
begin
  if p_org is null
     or p_policy is null
     or p_policy not in ('all_recognized', 'clarify_ambiguous', 'one_at_a_time') then
    raise exception 'telegram_followup_response_policy_invalid' using errcode = '22023';
  end if;

  select case when jsonb_typeof(o.settings) = 'object'
         then o.settings else '{}'::jsonb end
    into v_settings
    from public.organizations o
   where o.id = p_org
   for update;
  if not found then
    raise exception 'telegram_followup_response_policy_organization_missing' using errcode = '23503';
  end if;

  v_current := v_settings #> '{telegram,followup_reply}';
  if jsonb_typeof(v_current -> 'version') = 'number'
     and v_current ->> 'version' ~ '^[1-9][0-9]*$' then
    v_previous_version := (v_current ->> 'version')::bigint;
  end if;

  if v_current ->> 'policy' = p_policy and v_previous_version > 0 then
    v_version := v_previous_version;
  else
    v_version := v_previous_version + 1;
  end if;

  update public.organizations o
     set settings = jsonb_set(
       v_settings,
       '{telegram}',
       jsonb_set(
         case when jsonb_typeof(v_settings -> 'telegram') = 'object'
           then v_settings -> 'telegram' else '{}'::jsonb end,
         '{followup_reply}',
         jsonb_build_object('policy', p_policy, 'version', v_version),
         true
       ),
       true
     )
   where o.id = p_org;

  return jsonb_build_object('policy', p_policy, 'version', v_version);
end;
$$;

comment on function public.fn_definir_politica_followup_telegram(uuid, text) is
  'Atomically updates the organization-wide Telegram multi-follow-up response policy and increments its version only when the policy changes.';

revoke all on function public.fn_definir_politica_followup_telegram(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.fn_definir_politica_followup_telegram(uuid, text)
  to service_role;

notify pgrst, 'reload schema';
