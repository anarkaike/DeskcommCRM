-- manifest: **Canaliza o Telegram pela identidade de sessão do core e registra aliases do usuário em `contact_identities`.** Preenche `telegram_bot_id` sem tolerar colisões entre sessões e preserva contatos multibot legados ao mapear IDs por mensagens existentes.

-- A sessão canônica passa a carregar a identidade provider em todas as
-- conexões gerenciadas. Falha fechada: duas sessões não podem reivindicar um
-- mesmo bot, pois o Telegram mantém um único webhook por bot.
do $$
begin
  if exists (
    select 1
      from public.channel_sessions s
      join public.telegram_bot_connections c
        on c.organization_id = s.organization_id
       and c.id = s.telegram_bot_connection_id
     where s.provider = 'telegram'
       and s.telegram_bot_id is not null
       and s.telegram_bot_id <> c.telegram_bot_id
  ) then
    raise exception 'telegram_session_identity_mismatch' using errcode = '23514';
  end if;

  if exists (
    select coalesce(s.telegram_bot_id, c.telegram_bot_id)
      from public.channel_sessions s
      left join public.telegram_bot_connections c
        on c.organization_id = s.organization_id
       and c.id = s.telegram_bot_connection_id
     where s.provider = 'telegram'
       and s.archived_at is null
       and coalesce(s.telegram_bot_id, c.telegram_bot_id) is not null
     group by coalesce(s.telegram_bot_id, c.telegram_bot_id)
    having count(*) > 1
  ) then
    raise exception 'telegram_active_session_identity_collision' using errcode = '23505';
  end if;

  if exists (
    select 1
      from public.channel_sessions s
      join public.telegram_bot_connections c
        on c.organization_id = s.organization_id
       and c.id = s.telegram_bot_connection_id
      join public.channel_sessions other
        on other.webhook_path_token = c.webhook_path_token
       and other.id <> s.id
     where s.provider = 'telegram'
       and s.archived_at is null
       and c.status = 'active'
       and c.deleted_at is null
       and c.webhook_path_token is not null
       and c.webhook_secret_encrypted is not null
  ) then
    raise exception 'telegram_webhook_path_collision' using errcode = '23505';
  end if;
end
$$;

update public.channel_sessions s
   set telegram_bot_id = c.telegram_bot_id,
       telegram_token_encrypted = case when c.status = 'deleted' or c.deleted_at is not null then null else c.token_encrypted end,
       display_name = c.display_name,
       -- Core requires an opaque path even while stopped; keep its generated path
       -- unless an active legacy webhook path is being adopted.
       webhook_path_token = case when c.status = 'active' and c.deleted_at is null and c.webhook_path_token is not null and c.webhook_secret_encrypted is not null then c.webhook_path_token else s.webhook_path_token end,
       webhook_secret_encrypted = case when c.status = 'active' and c.deleted_at is null and c.webhook_path_token is not null and c.webhook_secret_encrypted is not null then c.webhook_secret_encrypted else s.webhook_secret_encrypted end,
       status = case when c.status = 'active' and c.deleted_at is null and c.webhook_path_token is not null and c.webhook_secret_encrypted is not null then 'WORKING' else 'STOPPED' end,
       status_reason = case
         when c.status = 'active' and c.deleted_at is null and c.webhook_path_token is not null and c.webhook_secret_encrypted is not null then null
         when c.status = 'paused' then 'telegram_paused'
         when c.status = 'disconnected' then 'telegram_disconnected'
         when c.status = 'deleted' or c.deleted_at is not null then 'telegram_connection_deleted'
         when c.status = 'error' then 'telegram_connection_error'
         else 'telegram_webhook_pending'
       end
  from public.telegram_bot_connections c
 where s.organization_id = c.organization_id
   and s.telegram_bot_connection_id = c.id
   and s.provider = 'telegram';

-- The fork keyed message deliveries by connection id, while the core keys by
-- provider bot id. Convert historical IDs before replay can meet these rows.
-- Ambiguous/unresolvable data stops the migration; no message is deleted.
do $$
begin
  if exists (
    select 1
      from public.messages m
      join public.channel_sessions s
        on s.organization_id = m.organization_id
       and s.id = m.channel_session_id
       and s.provider = 'telegram'
     where m.external_id ~ '^telegram:[0-9a-fA-F-]{36}:-?[0-9]{1,20}:[0-9]{1,20}$'
       and coalesce(s.telegram_bot_id, '') !~ '^[0-9]{1,20}$'
  ) then
    raise exception 'telegram_legacy_external_id_bot_unresolved' using errcode = '23503';
  end if;

  if exists (
    select 1
      from public.messages m
      join public.channel_sessions s
        on s.organization_id = m.organization_id
       and s.id = m.channel_session_id
       and s.provider = 'telegram'
      join public.messages existing
        on existing.organization_id = m.organization_id
       and existing.external_id = 'tg:' || s.telegram_bot_id || ':'
         || split_part(m.external_id, ':', 3) || ':' || split_part(m.external_id, ':', 4)
       and existing.id <> m.id
     where m.external_id ~ '^telegram:[0-9a-fA-F-]{36}:-?[0-9]{1,20}:[0-9]{1,20}$'
  ) then
    raise exception 'telegram_legacy_external_id_collision' using errcode = '23505';
  end if;
end
$$;

update public.messages m
   set external_id = 'tg:' || s.telegram_bot_id || ':'
     || split_part(m.external_id, ':', 3) || ':' || split_part(m.external_id, ':', 4)
  from public.channel_sessions s
 where s.organization_id = m.organization_id
   and s.id = m.channel_session_id
   and s.provider = 'telegram'
   and m.external_id ~ '^telegram:[0-9a-fA-F-]{36}:-?[0-9]{1,20}:[0-9]{1,20}$';

-- Telegram identity in the shared table is `<bot_id>:<user_id>`. It is scoped
-- by bot because `contacts.social_identity` remains one field per CRM contact.
create or replace function public.fn_identificador_canonico(p_canal text, p_valor text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  with perfil as (
    select nullif(
      regexp_replace(
        regexp_replace(
          regexp_replace(
            regexp_replace(lower(btrim(coalesce(p_valor, ''))), '^https?://', ''),
            '^(www\.|m\.)?(instagram\.com|facebook\.com|fb\.com|fb\.me)/', ''),
          '[?#].*$', ''),
        '/+$', ''),
      '') as v
  ),
  limpo as (select nullif(regexp_replace(perfil.v, '^@+', ''), '') as v from perfil)
  select case
    when p_canal = 'instagram' then
      case when l.v ~ '^[a-z0-9._]{1,30}$' and l.v !~ '^\.+$' then l.v else null end
    when p_canal = 'facebook' then
      case when l.v ~ '^[a-z0-9._-]{1,64}$' then l.v else null end
    when p_canal = 'telegram' then
      case when l.v ~ '^[0-9]{1,20}:[0-9]{1,20}$' then l.v else null end
    else null
  end
  from limpo l;
$$;
revoke execute on function public.fn_identificador_canonico(text, text) from public, anon;
grant execute on function public.fn_identificador_canonico(text, text) to authenticated, service_role;

alter table public.contact_identities drop constraint if exists contact_identities_canal_check;
alter table public.contact_identities add constraint contact_identities_canal_check
  check (canal in ('instagram', 'facebook', 'telegram'));
alter table public.contact_identities drop constraint if exists contact_identities_identificador_canonico;
alter table public.contact_identities add constraint contact_identities_identificador_canonico
  check (
    identificador = public.fn_identificador_canonico(canal, identificador)
    and char_length(identificador) between 1 and 320
  );

-- Both native and managed adapters call this single resolver. The legacy
-- `telegram:<user>` contact is checked once for existing installs, then linked
-- through the core identity catalog so the same person is not split by bot.
create or replace function public.fn_upsert_telegram_contact(
  p_org uuid, p_identity text, p_display_name text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_contact_id uuid;
  v_identifier text;
  v_user_id text;
  v_identity_contact_id uuid;
begin
  if p_identity ~ '^telegram:[0-9]{1,20}:[0-9]{1,20}$' then
    v_identifier := substring(p_identity from '^telegram:(.*)$');
    v_user_id := split_part(v_identifier, ':', 2);

    select ci.contact_id into v_contact_id
      from public.contact_identities ci
      join public.contacts c on c.organization_id = ci.organization_id and c.id = ci.contact_id
     where ci.organization_id = p_org and ci.canal = 'telegram'
       and ci.identificador = v_identifier
       and c.is_merged_into is null and not coalesce(c.is_anonymized, false);
    if found then
      update public.contacts set display_name = coalesce(display_name, nullif(p_display_name, '')),
        updated_at = now()
       where id = v_contact_id and organization_id = p_org;
      return v_contact_id;
    end if;

    -- Compatibility bridge for messages/contacts created before 9718. The
    -- migration normally pre-populates this alias; this path closes races and
    -- handles a contact created during a rolling deployment.
    select c.id into v_contact_id from public.contacts c
     where c.organization_id = p_org and c.social_identity = 'telegram:' || v_user_id
       and c.is_merged_into is null and not coalesce(c.is_anonymized, false)
     limit 1;
    if found then
      insert into public.contact_identities (organization_id, contact_id, canal, identificador)
      values (p_org, v_contact_id, 'telegram', v_identifier)
      on conflict (organization_id, canal, identificador) do nothing;
      select ci.contact_id into v_identity_contact_id from public.contact_identities ci
       where ci.organization_id = p_org and ci.canal = 'telegram' and ci.identificador = v_identifier;
      if v_identity_contact_id <> v_contact_id then
        raise exception 'telegram_identity_owned_by_another_contact' using errcode = '23505';
      end if;
      return v_contact_id;
    end if;

    insert into public.contacts (organization_id, source, social_identity, display_name, source_metadata)
    values (p_org, 'telegram', p_identity, nullif(p_display_name, ''), jsonb_build_object('telegram', true))
    on conflict (organization_id, social_identity) where social_identity is not null and is_merged_into is null
    do update set display_name = coalesce(contacts.display_name, excluded.display_name), updated_at = now()
    returning id into v_contact_id;

    insert into public.contact_identities (organization_id, contact_id, canal, identificador)
    values (p_org, v_contact_id, 'telegram', v_identifier)
    on conflict (organization_id, canal, identificador) do nothing;
    select ci.contact_id into v_identity_contact_id from public.contact_identities ci
     where ci.organization_id = p_org and ci.canal = 'telegram' and ci.identificador = v_identifier;
    if v_identity_contact_id <> v_contact_id then
      raise exception 'telegram_identity_owned_by_another_contact' using errcode = '23505';
    end if;
    return v_contact_id;
  end if;

  -- Group identities are intentionally not person identities in
  -- `contact_identities`; keep the existing group-contact contract.
  insert into public.contacts (organization_id, source, social_identity, display_name, source_metadata)
  values (p_org, 'telegram', p_identity, nullif(p_display_name, ''), jsonb_build_object('telegram', true))
  on conflict (organization_id, social_identity) where social_identity is not null and is_merged_into is null
  do update set display_name = coalesce(contacts.display_name, excluded.display_name), updated_at = now()
  returning id into v_contact_id;
  return v_contact_id;
end;
$$;
revoke all on function public.fn_upsert_telegram_contact(uuid, text, text) from public, anon, authenticated;
grant execute on function public.fn_upsert_telegram_contact(uuid, text, text) to service_role;

-- Backfill native contacts whose identity already includes the bot, and fork
-- contacts whose legacy `telegram:<user>` identity is still referenced by
-- messages on one or more bot sessions. Preserve a shared contact as shared.
do $$
begin
  if exists (
    with candidatos as (
      select c.organization_id,
             coalesce(c.is_merged_into, c.id) as contact_id,
             split_part(c.social_identity, ':', 2) || ':' || split_part(c.social_identity, ':', 3) as identificador
        from public.contacts c
       where c.social_identity ~ '^telegram:[0-9]{1,20}:[0-9]{1,20}$'
         and not coalesce(c.is_anonymized, false)
      union all
      select c.organization_id,
             coalesce(c.is_merged_into, c.id),
             coalesce(s.telegram_bot_id, bc.telegram_bot_id) || ':' || (m.metadata ->> 'telegram_user_id')
        from public.contacts c
        join public.messages m on m.organization_id = c.organization_id and m.contact_id = c.id
        join public.channel_sessions s on s.organization_id = m.organization_id and s.id = m.channel_session_id
        left join public.telegram_bot_connections bc
          on bc.organization_id = s.organization_id and bc.id = s.telegram_bot_connection_id
       where c.social_identity ~ '^telegram:[0-9]{1,20}$'
         and m.metadata ->> 'telegram_user_id' ~ '^[0-9]{1,20}$'
         and coalesce(s.telegram_bot_id, bc.telegram_bot_id) ~ '^[0-9]{1,20}$'
         and s.provider = 'telegram'
         and not coalesce(c.is_anonymized, false)
    )
    select 1 from candidatos x
    join public.contacts dono on dono.organization_id = x.organization_id and dono.id = x.contact_id
     where dono.is_merged_into is not null or coalesce(dono.is_anonymized, false)
  ) then
    raise exception 'telegram_identity_backfill_target_unavailable' using errcode = 'P0002';
  end if;

  if exists (
    with candidatos as (
      select c.organization_id,
             coalesce(c.is_merged_into, c.id) as contact_id,
             split_part(c.social_identity, ':', 2) || ':' || split_part(c.social_identity, ':', 3) as identificador
        from public.contacts c
       where c.social_identity ~ '^telegram:[0-9]{1,20}:[0-9]{1,20}$'
         and not coalesce(c.is_anonymized, false)
      union all
      select c.organization_id,
             coalesce(c.is_merged_into, c.id),
             coalesce(s.telegram_bot_id, bc.telegram_bot_id) || ':' || (m.metadata ->> 'telegram_user_id')
        from public.contacts c
        join public.messages m on m.organization_id = c.organization_id and m.contact_id = c.id
        join public.channel_sessions s on s.organization_id = m.organization_id and s.id = m.channel_session_id
        left join public.telegram_bot_connections bc
          on bc.organization_id = s.organization_id and bc.id = s.telegram_bot_connection_id
       where c.social_identity ~ '^telegram:[0-9]{1,20}$'
         and m.metadata ->> 'telegram_user_id' ~ '^[0-9]{1,20}$'
         and coalesce(s.telegram_bot_id, bc.telegram_bot_id) ~ '^[0-9]{1,20}$'
         and s.provider = 'telegram'
         and not coalesce(c.is_anonymized, false)
    )
    select 1 from candidatos group by organization_id, identificador
    having count(distinct contact_id) > 1
  ) then
    raise exception 'telegram_contact_identity_collision' using errcode = '23505';
  end if;
end
$$;

with candidatos as (
  select c.organization_id,
         coalesce(c.is_merged_into, c.id) as contact_id,
         split_part(c.social_identity, ':', 2) || ':' || split_part(c.social_identity, ':', 3) as identificador,
         c.created_at,
         c.id
    from public.contacts c
   where c.social_identity ~ '^telegram:[0-9]{1,20}:[0-9]{1,20}$'
     and not coalesce(c.is_anonymized, false)
  union all
  select c.organization_id,
         coalesce(c.is_merged_into, c.id),
         coalesce(s.telegram_bot_id, bc.telegram_bot_id) || ':' || (m.metadata ->> 'telegram_user_id'),
         c.created_at,
         c.id
    from public.contacts c
    join public.messages m on m.organization_id = c.organization_id and m.contact_id = c.id
    join public.channel_sessions s on s.organization_id = m.organization_id and s.id = m.channel_session_id
    left join public.telegram_bot_connections bc
      on bc.organization_id = s.organization_id and bc.id = s.telegram_bot_connection_id
   where c.social_identity ~ '^telegram:[0-9]{1,20}$'
     and m.metadata ->> 'telegram_user_id' ~ '^[0-9]{1,20}$'
     and coalesce(s.telegram_bot_id, bc.telegram_bot_id) ~ '^[0-9]{1,20}$'
     and s.provider = 'telegram'
     and not coalesce(c.is_anonymized, false)
), elegiveis as (
  select distinct on (x.organization_id, x.identificador)
         x.organization_id, x.contact_id, x.identificador
    from candidatos x
    join public.contacts dono
      on dono.organization_id = x.organization_id and dono.id = x.contact_id
     and dono.is_merged_into is null and not coalesce(dono.is_anonymized, false)
   where public.fn_identificador_canonico('telegram', x.identificador) is not null
   order by x.organization_id, x.identificador, x.created_at, x.id
)
insert into public.contact_identities (organization_id, contact_id, canal, identificador)
select organization_id, contact_id, 'telegram', identificador from elegiveis
on conflict (organization_id, canal, identificador) do nothing;

notify pgrst, 'reload schema';
