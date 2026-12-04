-- manifest: Allows Telegram case operators to pair with read access alone; action and reply grants remain independently enforced.

create or replace function public.fn_telegram_case_operator_pair(
  p_organization_id uuid, p_connection_id uuid, p_code_hash text, p_telegram_user_id text
) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_challenge public.telegram_case_pairing_challenges%rowtype;
  v_session_id uuid;
  v_session_matches integer;
begin
  if p_code_hash !~ '^[0-9a-f]{64}$' or p_telegram_user_id !~ '^[0-9]{1,20}$' then return null; end if;
  select count(*)::integer into v_session_matches from public.channel_sessions s
   where s.organization_id=p_organization_id and s.provider='telegram'
     and (s.id=p_connection_id or s.telegram_bot_connection_id=p_connection_id)
     and s.status='WORKING' and s.archived_at is null;
  if v_session_matches <> 1 then return null; end if;
  select s.id into v_session_id from public.channel_sessions s
   where s.organization_id=p_organization_id and s.provider='telegram'
     and (s.id=p_connection_id or s.telegram_bot_connection_id=p_connection_id)
     and s.status='WORKING' and s.archived_at is null for share;
  select ch.* into v_challenge from public.telegram_case_pairing_challenges ch
    join public.user_organizations u on u.organization_id=ch.organization_id and u.user_id=ch.user_id
      and u.revoked_at is null and u.role in ('agent','manager','admin')
   where ch.organization_id=p_organization_id and ch.connection_id=v_session_id
     and ch.code_hash=p_code_hash and ch.consumed_at is null and ch.expires_at>now()
     and exists (
       select 1 from public.telegram_bot_bindings b
       join public.telegram_bot_surface_capabilities sc
         on sc.organization_id=b.organization_id and sc.connection_id=b.connection_id and sc.surface=b.surface
       where b.organization_id=p_organization_id and b.connection_id=v_session_id and b.surface='human_cases'
         and sc.capability='read_cases'
     )
   order by ch.created_at desc limit 1 for update of ch;
  if not found then return null; end if;
  update public.telegram_case_pairing_challenges set consumed_at=now() where id=v_challenge.id and consumed_at is null;
  if not found then return null; end if;
  update public.telegram_case_operators set revoked_at=now()
   where organization_id=p_organization_id and connection_id=v_session_id and user_id=v_challenge.user_id
     and revoked_at is null and telegram_user_id<>p_telegram_user_id;
  insert into public.telegram_case_operators (organization_id,connection_id,telegram_user_id,user_id,paired_at,revoked_at)
  values (p_organization_id,v_session_id,p_telegram_user_id,v_challenge.user_id,now(),null)
  on conflict (organization_id,connection_id,telegram_user_id)
  do update set user_id=excluded.user_id,paired_at=now(),revoked_at=null;
  return v_challenge.user_id;
end;
$$;
revoke execute on function public.fn_telegram_case_operator_pair(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function public.fn_telegram_case_operator_pair(uuid,uuid,text,text) to service_role;
