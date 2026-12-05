-- Restore the pre-9727 Telegram extension identifier contract for an approved
-- application rollback. This does not reverse or edit migration history.
-- Pause Telegram ingress and all event-log/legacy consumers before execution.
begin;

-- Resolve every extension row to exactly one managed bot and confirm the
-- historical bot row still exists. Refuse partial or cross-tenant mappings.
do $telegram_legacy_rekey_preflight$
begin
  if exists (
    select 1
      from (
        select organization_id, connection_id from public.telegram_bot_bindings
        union all select organization_id, connection_id from public.telegram_bot_surface_capabilities
        union all select organization_id, connection_id from public.telegram_webhook_updates
        union all select organization_id, connection_id from public.telegram_case_pairing_challenges
        union all select organization_id, connection_id from public.telegram_case_operators
        union all select organization_id, connection_id from public.telegram_team_group_settings
        union all select organization_id, connection_id from public.telegram_case_alert_deliveries
        union all select organization_id, connection_id from public.telegram_case_interactions
      ) refs
      left join public.channel_sessions s
        on s.organization_id = refs.organization_id
       and s.provider = 'telegram'
       and (s.id = refs.connection_id or s.telegram_bot_connection_id = refs.connection_id)
      left join public.telegram_bot_connections c
        on c.organization_id = s.organization_id
       and c.id = s.telegram_bot_connection_id
     group by refs.organization_id, refs.connection_id
    having count(distinct s.id) <> 1
        or count(distinct c.id) <> 1
  ) then
    raise exception 'telegram_legacy_rekey_mapping_missing_or_ambiguous'
      using errcode = '23503',
        detail = 'Every extension reference must resolve to one managed Telegram session and its legacy bot-connection row.';
  end if;

  -- A mixture of canonical and alias references may collapse onto the same
  -- legacy key. Detect all known unique business keys before changing rows.
  if exists (
    with refs as (
      select 'telegram_bot_bindings'::text t, organization_id, connection_id, 'surface' k, surface v
        from public.telegram_bot_bindings
      union all select 'telegram_bot_surface_capabilities', organization_id, connection_id,
        'capability', surface || ':' || capability from public.telegram_bot_surface_capabilities
      union all select 'telegram_webhook_updates', organization_id, connection_id,
        'update', update_id::text from public.telegram_webhook_updates
      union all select 'telegram_case_operators', organization_id, connection_id,
        'telegram_user', telegram_user_id from public.telegram_case_operators
      union all select 'telegram_case_operators', organization_id, connection_id,
        'active_user', user_id::text from public.telegram_case_operators where revoked_at is null
      union all select 'telegram_team_group_settings', organization_id, connection_id,
        'group', group_chat_id from public.telegram_team_group_settings
      union all select 'telegram_case_interactions', organization_id, connection_id,
        'update', update_id::text from public.telegram_case_interactions where update_id is not null
    ), mapped as (
      select r.*, s.telegram_bot_connection_id legacy_id
        from refs r
        join public.channel_sessions s on s.organization_id = r.organization_id
         and s.provider = 'telegram'
         and (s.id = r.connection_id or s.telegram_bot_connection_id = r.connection_id)
    )
    select 1 from mapped
     group by t, organization_id, legacy_id, k, v
    having count(*) > 1
  ) then
    raise exception 'telegram_legacy_rekey_unique_collision'
      using errcode = '23505',
        detail = 'Canonical and legacy rows would collide under the pre-9727 connection key; no rows were changed.';
  end if;
end
$telegram_legacy_rekey_preflight$;

-- Drop FKs while IDs move; rebuild the alias contracts used by the older app.
alter table public.telegram_bot_surface_capabilities
  drop constraint if exists telegram_bot_surface_capabilities_binding_fk;

alter table public.telegram_bot_bindings drop constraint if exists telegram_bot_bindings_session_fk;
alter table public.telegram_bot_bindings drop constraint if exists telegram_bot_bindings_session_alias_fk;
alter table public.telegram_webhook_updates drop constraint if exists telegram_webhook_updates_session_fk;
alter table public.telegram_webhook_updates drop constraint if exists telegram_webhook_updates_session_alias_fk;
alter table public.telegram_case_pairing_challenges drop constraint if exists telegram_case_pairing_challenges_session_fk;
alter table public.telegram_case_pairing_challenges drop constraint if exists telegram_case_pairing_challenges_session_alias_fk;
alter table public.telegram_case_operators drop constraint if exists telegram_case_operators_session_fk;
alter table public.telegram_case_operators drop constraint if exists telegram_case_operators_session_alias_fk;
alter table public.telegram_team_group_settings drop constraint if exists telegram_team_group_settings_session_fk;
alter table public.telegram_team_group_settings drop constraint if exists telegram_team_group_settings_session_alias_fk;
alter table public.telegram_case_alert_deliveries drop constraint if exists telegram_case_alert_deliveries_session_fk;
alter table public.telegram_case_alert_deliveries drop constraint if exists telegram_case_alert_deliveries_session_alias_fk;
alter table public.telegram_case_interactions drop constraint if exists telegram_case_interactions_session_fk;
alter table public.telegram_case_interactions drop constraint if exists telegram_case_interactions_session_alias_fk;

update public.telegram_bot_bindings t set connection_id = s.telegram_bot_connection_id
  from public.channel_sessions s where s.organization_id = t.organization_id and s.provider = 'telegram'
    and (s.id = t.connection_id or s.telegram_bot_connection_id = t.connection_id);
update public.telegram_bot_surface_capabilities t set connection_id = s.telegram_bot_connection_id
  from public.channel_sessions s where s.organization_id = t.organization_id and s.provider = 'telegram'
    and (s.id = t.connection_id or s.telegram_bot_connection_id = t.connection_id);
update public.telegram_webhook_updates t set connection_id = s.telegram_bot_connection_id
  from public.channel_sessions s where s.organization_id = t.organization_id and s.provider = 'telegram'
    and (s.id = t.connection_id or s.telegram_bot_connection_id = t.connection_id);
update public.telegram_case_pairing_challenges t set connection_id = s.telegram_bot_connection_id
  from public.channel_sessions s where s.organization_id = t.organization_id and s.provider = 'telegram'
    and (s.id = t.connection_id or s.telegram_bot_connection_id = t.connection_id);
update public.telegram_case_operators t set connection_id = s.telegram_bot_connection_id
  from public.channel_sessions s where s.organization_id = t.organization_id and s.provider = 'telegram'
    and (s.id = t.connection_id or s.telegram_bot_connection_id = t.connection_id);
update public.telegram_team_group_settings t set connection_id = s.telegram_bot_connection_id
  from public.channel_sessions s where s.organization_id = t.organization_id and s.provider = 'telegram'
    and (s.id = t.connection_id or s.telegram_bot_connection_id = t.connection_id);
update public.telegram_case_alert_deliveries t set connection_id = s.telegram_bot_connection_id
  from public.channel_sessions s where s.organization_id = t.organization_id and s.provider = 'telegram'
    and (s.id = t.connection_id or s.telegram_bot_connection_id = t.connection_id);
update public.telegram_case_interactions t set connection_id = s.telegram_bot_connection_id
  from public.channel_sessions s where s.organization_id = t.organization_id and s.provider = 'telegram'
    and (s.id = t.connection_id or s.telegram_bot_connection_id = t.connection_id);

alter table public.telegram_bot_bindings
  add constraint telegram_bot_bindings_session_alias_fk
  foreign key (organization_id, connection_id)
  references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
alter table public.telegram_webhook_updates
  add constraint telegram_webhook_updates_session_alias_fk
  foreign key (organization_id, connection_id)
  references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
alter table public.telegram_case_pairing_challenges
  add constraint telegram_case_pairing_challenges_session_alias_fk
  foreign key (organization_id, connection_id)
  references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
alter table public.telegram_case_operators
  add constraint telegram_case_operators_session_alias_fk
  foreign key (organization_id, connection_id)
  references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
alter table public.telegram_team_group_settings
  add constraint telegram_team_group_settings_session_alias_fk
  foreign key (organization_id, connection_id)
  references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
alter table public.telegram_case_alert_deliveries
  add constraint telegram_case_alert_deliveries_session_alias_fk
  foreign key (organization_id, connection_id)
  references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
alter table public.telegram_case_interactions
  add constraint telegram_case_interactions_session_alias_fk
  foreign key (organization_id, connection_id)
  references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
alter table public.telegram_bot_surface_capabilities
  add constraint telegram_bot_surface_capabilities_binding_fk
  foreign key (organization_id, connection_id, surface)
  references public.telegram_bot_bindings (organization_id, connection_id, surface) on delete cascade;

-- Keep the 9727 ambiguity and lifecycle guards, but make these RPC boundaries
-- persist the alias because the rolled-back application expects alias-keyed rows.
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
  v_session_matches integer;
begin
  if jsonb_typeof(p_bindings) is distinct from 'array' then
    raise exception 'telegram_bindings_must_be_array' using errcode = '22023';
  end if;

  select count(*)::integer into v_session_matches
    from public.channel_sessions s
   where s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and (s.id = p_connection_id or s.telegram_bot_connection_id = p_connection_id)
     and s.archived_at is null;
  if v_session_matches <> 1 then
    if v_session_matches > 1 then raise exception 'ambiguous_telegram_session_reference' using errcode = 'P0001'; end if;
    raise exception 'telegram_session_not_found' using errcode = 'P0002';
  end if;
  select s.id into v_session_id
    from public.channel_sessions s
   where s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and (s.id = p_connection_id or s.telegram_bot_connection_id = p_connection_id)
     and s.archived_at is null
   for update;

  delete from public.telegram_bot_bindings
   where organization_id = p_organization_id and connection_id = p_connection_id;

  for v_binding in select value from jsonb_array_elements(p_bindings)
  loop
    v_surface := v_binding ->> 'surface';
    if jsonb_typeof(v_binding -> 'capabilities') is distinct from 'array' then
      raise exception 'telegram_capabilities_must_be_array' using errcode = '22023';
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
         metadata = case when p_actor_user_id is null then coalesce(metadata, '{}'::jsonb)
           else jsonb_set(coalesce(metadata, '{}'::jsonb), '{telegram,last_updated_by}',
             to_jsonb(p_actor_user_id::text), true) end
   where id = v_session_id and organization_id = p_organization_id;
  return true;
end;
$$;
revoke execute on function public.fn_telegram_bot_save_bindings(uuid, uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.fn_telegram_bot_save_bindings(uuid, uuid, jsonb, uuid) to service_role;

create or replace function public.fn_telegram_case_operator_pair(
  p_organization_id uuid, p_connection_id uuid, p_code_hash text, p_telegram_user_id text
) returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_challenge public.telegram_case_pairing_challenges%rowtype;
  v_session_id uuid;
  v_session_matches integer;
begin
  if p_code_hash !~ '^[0-9a-f]{64}$' or p_telegram_user_id !~ '^[0-9]{1,20}$' then return null; end if;
  select count(*)::integer into v_session_matches
    from public.channel_sessions s
   where s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and (s.id = p_connection_id or s.telegram_bot_connection_id = p_connection_id)
     and s.status = 'WORKING' and s.archived_at is null
  ;
  if v_session_matches <> 1 then return null; end if;
  select s.id into v_session_id
    from public.channel_sessions s
   where s.organization_id = p_organization_id
     and s.provider = 'telegram'
     and (s.id = p_connection_id or s.telegram_bot_connection_id = p_connection_id)
     and s.status = 'WORKING' and s.archived_at is null
   for share;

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

comment on column public.telegram_bot_bindings.connection_id is
  'Legacy channel_sessions.telegram_bot_connection_id restored by the controlled Telegram application rollback procedure.';
comment on column public.telegram_bot_surface_capabilities.connection_id is
  'Legacy Telegram bot connection alias restored by the controlled application rollback procedure.';
comment on column public.telegram_webhook_updates.connection_id is
  'Legacy channel_sessions.telegram_bot_connection_id restored for the pre-9727 Telegram application contract.';
comment on column public.telegram_case_pairing_challenges.connection_id is
  'Legacy Telegram bot connection alias restored by the controlled application rollback procedure.';
comment on column public.telegram_case_operators.connection_id is
  'Legacy Telegram bot connection alias restored by the controlled application rollback procedure.';
comment on column public.telegram_team_group_settings.connection_id is
  'Legacy Telegram bot connection alias restored by the controlled application rollback procedure.';
comment on column public.telegram_case_alert_deliveries.connection_id is
  'Legacy Telegram bot connection alias restored by the controlled application rollback procedure.';
comment on column public.telegram_case_interactions.connection_id is
  'Legacy Telegram bot connection alias restored by the controlled application rollback procedure.';

notify pgrst, 'reload schema';
commit;
