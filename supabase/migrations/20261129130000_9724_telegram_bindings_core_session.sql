-- manifest: **A gravação de permissões passa a validar e atualizar a sessão canônica.** Mantém a assinatura RPC para compatibilidade da UI e dos callers internos.

create or replace function public.fn_telegram_bot_save_bindings(
  p_organization_id uuid,
  p_connection_id uuid,
  p_bindings jsonb,
  p_actor_user_id uuid
) returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_binding jsonb;
  v_capability jsonb;
  v_surface text;
  v_session_id uuid;
begin
  if jsonb_typeof(p_bindings) is distinct from 'array' then
    raise exception 'bindings_must_be_array' using errcode = '22023';
  end if;

  select s.id into v_session_id
    from public.channel_sessions s
   where s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and coalesce(s.telegram_bot_connection_id, s.id) = p_connection_id
     and s.archived_at is null
   for update;
  if v_session_id is null then
    raise exception 'telegram_session_not_found' using errcode = 'P0002';
  end if;

  delete from public.telegram_bot_bindings
   where organization_id = p_organization_id and connection_id = p_connection_id;

  for v_binding in select value from jsonb_array_elements(p_bindings)
  loop
    v_surface := v_binding ->> 'surface';
    if jsonb_typeof(v_binding -> 'capabilities') is distinct from 'array' then
      raise exception 'capabilities_must_be_array' using errcode = '22023';
    end if;
    insert into public.telegram_bot_bindings (
      organization_id, connection_id, surface, created_by, updated_by
    ) values (
      p_organization_id, p_connection_id, v_surface, p_actor_user_id, p_actor_user_id
    );
    for v_capability in select value from jsonb_array_elements(v_binding -> 'capabilities')
    loop
      insert into public.telegram_bot_surface_capabilities (
        organization_id, connection_id, surface, capability, created_by
      ) values (
        p_organization_id, p_connection_id, v_surface, v_capability #>> '{}', p_actor_user_id
      );
    end loop;
  end loop;

  update public.channel_sessions
     set status = case when status = 'WORKING' then 'WORKING' else 'STOPPED' end,
         status_reason = case when status = 'WORKING' then status_reason else 'telegram_configured' end,
         updated_at = now(),
         metadata = jsonb_set(
           coalesce(metadata, '{}'::jsonb),
           '{telegram,last_updated_by}',
           to_jsonb(p_actor_user_id::text),
           true
         )
   where id = v_session_id and organization_id = p_organization_id;
  return true;
end;
$$;

revoke execute on function public.fn_telegram_bot_save_bindings(uuid, uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.fn_telegram_bot_save_bindings(uuid, uuid, jsonb, uuid) to service_role;

-- Pairing must consult the canonical session after the connection cutover.
-- Lock the session before the challenge so lifecycle changes and operator revocation serialize safely.
create or replace function public.fn_telegram_case_operator_pair(
  p_organization_id uuid, p_connection_id uuid, p_code_hash text, p_telegram_user_id text
) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_challenge public.telegram_case_pairing_challenges%rowtype;
  v_session_id uuid;
begin
  if p_code_hash !~ '^[0-9a-f]{64}$' or p_telegram_user_id !~ '^[0-9]{1,20}$' then return null; end if;

  select s.id into v_session_id
    from public.channel_sessions s
   where s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and coalesce(s.telegram_bot_connection_id, s.id) = p_connection_id
     and s.status = 'WORKING'
     and s.archived_at is null
   for share;
  if v_session_id is null then return null; end if;

  select ch.* into v_challenge
    from public.telegram_case_pairing_challenges ch
    join public.user_organizations u on u.organization_id=ch.organization_id and u.user_id=ch.user_id
      and u.revoked_at is null and u.role in ('agent','manager','admin')
   where ch.organization_id=p_organization_id and ch.connection_id=p_connection_id
     and ch.code_hash=p_code_hash and ch.consumed_at is null and ch.expires_at>now()
     and exists (
       select 1 from public.telegram_bot_bindings b
        join public.telegram_bot_surface_capabilities sc
          on sc.organization_id=b.organization_id and sc.connection_id=b.connection_id and sc.surface=b.surface
        where b.organization_id=p_organization_id and b.connection_id=p_connection_id and b.surface='human_cases'
        group by b.connection_id
        having bool_or(sc.capability='read_cases') and bool_or(sc.capability='reply_to_cases')
     )
   order by ch.created_at desc limit 1 for update of ch;
  if not found then return null; end if;

  update public.telegram_case_pairing_challenges set consumed_at=now()
   where id=v_challenge.id and consumed_at is null;
  if not found then return null; end if;
  update public.telegram_case_operators set revoked_at=now()
   where organization_id=p_organization_id and connection_id=p_connection_id and user_id=v_challenge.user_id
     and revoked_at is null and telegram_user_id<>p_telegram_user_id;
  insert into public.telegram_case_operators (organization_id,connection_id,telegram_user_id,user_id,paired_at,revoked_at)
  values (p_organization_id,p_connection_id,p_telegram_user_id,v_challenge.user_id,now(),null)
  on conflict (organization_id,connection_id,telegram_user_id)
  do update set user_id=excluded.user_id,paired_at=now(),revoked_at=null;
  return v_challenge.user_id;
end;
$$;

revoke execute on function public.fn_telegram_case_operator_pair(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function public.fn_telegram_case_operator_pair(uuid,uuid,text,text) to service_role;

notify pgrst, 'reload schema';
