-- manifest: **Expande a identidade gerenciada de cada bot para a sessão canônica do core.** Backfill idempotente, conserva UUIDs como aliases e falha quando a identidade/credencial diverge.

-- Esta é somente a etapa EXPANDIR. A tabela legada ainda é a interface de
-- escrita até o cutover de aplicação; cada registro ganha uma sessão completa
-- antes de qualquer leitor ser transferido. Não remova nem renomeie a tabela
-- nesta migration.
do $$
begin
  if to_regclass('public.telegram_bot_connections') is null then
    raise exception 'telegram_expand_legacy_connections_table_missing';
  end if;

  if exists (
    select 1
      from public.telegram_bot_connections c
      join public.channel_sessions s
        on s.organization_id = c.organization_id
       and s.telegram_bot_connection_id = c.id
     where s.provider <> 'telegram'
        or (s.telegram_bot_id is not null and s.telegram_bot_id <> c.telegram_bot_id)
  ) then
    raise exception 'telegram_expand_alias_identity_mismatch' using errcode = '23514';
  end if;

  -- A native session may already own the provider identity. It can be adopted
  -- only when the saved credentials decrypt to the same Telegram token. Never
  -- select one credential by timestamp or ciphertext ordering.
  if exists (
    select 1
      from public.telegram_bot_connections c
      join public.channel_sessions s
        on s.organization_id = c.organization_id
       and s.provider = 'telegram'
       and s.telegram_bot_id = c.telegram_bot_id
       and s.archived_at is null
       and s.telegram_bot_connection_id is null
     where c.deleted_at is null
       and s.telegram_token_encrypted is not null
       and public.fn_decrypt_oauth(s.telegram_token_encrypted)
           is distinct from public.fn_decrypt_oauth(c.token_encrypted)
  ) then
    raise exception 'telegram_expand_native_managed_credential_mismatch' using errcode = '23514';
  end if;

  if exists (
    select 1
      from public.telegram_bot_connections c
      join public.channel_sessions s
        on s.organization_id = c.organization_id
       and s.provider = 'telegram'
       and s.telegram_bot_id = c.telegram_bot_id
       and s.archived_at is null
       and s.telegram_bot_connection_id is null
     where c.deleted_at is null
       and c.status = 'active'
       and s.status = 'WORKING'
       and c.webhook_path_token is not null
       and c.webhook_secret_encrypted is not null
       and (
         s.webhook_path_token is distinct from c.webhook_path_token
         or public.fn_decrypt_oauth(s.webhook_secret_encrypted)
             is distinct from public.fn_decrypt_oauth(c.webhook_secret_encrypted)
       )
  ) then
    raise exception 'telegram_expand_two_active_webhook_owners' using errcode = '23514';
  end if;

  if exists (
    select 1
      from public.telegram_bot_connections c
      join public.channel_sessions s
        on s.organization_id = c.organization_id
       and s.provider = 'telegram'
       and s.telegram_bot_id = c.telegram_bot_id
       and s.archived_at is null
       and s.telegram_bot_connection_id is null
     where c.deleted_at is null
       and c.status in ('paused', 'disconnected', 'error')
       and s.status = 'WORKING'
  ) then
    raise exception 'telegram_expand_native_legacy_state_conflict' using errcode = '23514';
  end if;

  if exists (
    select 1
      from public.telegram_bot_connections c
      join public.channel_sessions s on s.id = c.id
     where not exists (
       select 1 from public.channel_sessions mapped
        where mapped.organization_id = c.organization_id
          and mapped.telegram_bot_connection_id = c.id
     )
  ) then
    raise exception 'telegram_expand_legacy_uuid_session_id_collision' using errcode = '23505';
  end if;
end
$$;

-- No identity match: preserve the old UUID as both the first session ID and
-- the compatibility alias. An inactive bot receives a fresh webhook secret,
-- encrypted with the installation key; the activation flow rotates it again
-- before registering the remote webhook. Missing encryption configuration
-- aborts the whole migration rather than creating an unusable session.
insert into public.channel_sessions (
  id, organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
  telegram_token_encrypted, waha_session_name, engine, phone_number,
  display_name, webhook_path_token, webhook_secret_encrypted,
  status, status_reason, archived_at, created_at, updated_at, created_by, metadata
)
select c.id,
       c.organization_id,
       'telegram',
       c.id,
       c.telegram_bot_id,
       case when c.deleted_at is null and c.status <> 'deleted' then c.token_encrypted else null end,
       null,
       null,
       null,
       c.display_name,
       case
         when c.status = 'active' and c.deleted_at is null
           and c.webhook_path_token is not null
           and c.webhook_secret_encrypted is not null
           then c.webhook_path_token
         else replace(gen_random_uuid()::text, '-', '')
       end,
       case
         when c.status = 'active' and c.deleted_at is null
           and c.webhook_secret_encrypted is not null
           then c.webhook_secret_encrypted
         else public.fn_encrypt_oauth(encode(extensions.gen_random_bytes(32), 'base64'))
       end,
       case
         when c.status = 'active' and c.deleted_at is null
           and c.webhook_path_token is not null
           and c.webhook_secret_encrypted is not null then 'WORKING'
         when c.status = 'error' then 'FAILED'
         else 'STOPPED'
       end,
       case
         when c.status = 'active' and c.deleted_at is null
           and c.webhook_path_token is not null
           and c.webhook_secret_encrypted is not null then null
         when c.status = 'active' then 'telegram_webhook_pending'
         when c.status = 'paused' then 'telegram_paused'
         when c.status = 'disconnected' then 'telegram_disconnected'
         when c.status = 'error' then 'telegram_connection_error'
         when c.status = 'deleted' or c.deleted_at is not null then 'telegram_connection_deleted'
         when c.status = 'configured' then 'telegram_configured'
         else 'telegram_draft'
       end,
       coalesce(c.deleted_at, case when c.status = 'deleted' then c.updated_at else null end),
       c.created_at,
       c.updated_at,
       c.created_by,
       jsonb_build_object(
         'telegram', jsonb_build_object(
           'integration_mode', 'managed',
           'bot_username', c.bot_username,
           'token_last4', c.token_last4,
           'last_updated_by', c.updated_by
         ),
         'telegram_webhook_secret_rotation_required', not (
           c.status = 'active' and c.deleted_at is null
           and c.webhook_path_token is not null
           and c.webhook_secret_encrypted is not null
         )
       )
  from public.telegram_bot_connections c
 where not exists (
   select 1 from public.channel_sessions s
    where s.organization_id = c.organization_id
      and s.telegram_bot_connection_id = c.id
 )
   and not exists (
     select 1 from public.channel_sessions s
      where c.deleted_at is null
        and s.organization_id = c.organization_id
        and s.provider = 'telegram'
        and s.telegram_bot_id = c.telegram_bot_id
        and s.archived_at is null
        and s.telegram_bot_connection_id is null
   );

-- Adopt an unaliased native session only after the credential and active
-- webhook checks above pass. Keep its session UUID and conversation history;
-- expose the old connection UUID only as an alias for existing extension rows.
update public.channel_sessions s
   set telegram_bot_connection_id = c.id,
       telegram_token_encrypted = coalesce(s.telegram_token_encrypted, c.token_encrypted),
       display_name = coalesce(s.display_name, c.display_name),
       webhook_path_token = case
         when c.status = 'active' and c.deleted_at is null
          and c.webhook_path_token is not null and c.webhook_secret_encrypted is not null
          and s.status <> 'WORKING' then c.webhook_path_token
         else s.webhook_path_token
       end,
       webhook_secret_encrypted = case
         when c.status = 'active' and c.deleted_at is null
          and c.webhook_path_token is not null and c.webhook_secret_encrypted is not null
          and s.status <> 'WORKING' then c.webhook_secret_encrypted
         else s.webhook_secret_encrypted
       end,
       status = case
         when c.status = 'active' and c.deleted_at is null
          and c.webhook_path_token is not null and c.webhook_secret_encrypted is not null
          and s.status <> 'WORKING' then 'WORKING'
         else s.status
       end,
       status_reason = case
         when c.status = 'active' and c.deleted_at is null
          and c.webhook_path_token is not null and c.webhook_secret_encrypted is not null
          and s.status <> 'WORKING' then null
         else s.status_reason
       end,
       metadata = coalesce(s.metadata, '{}'::jsonb) || jsonb_build_object(
         'telegram', coalesce(s.metadata -> 'telegram', '{}'::jsonb) || jsonb_build_object(
           'integration_mode', 'managed',
           'bot_username', c.bot_username,
           'token_last4', c.token_last4,
           'last_updated_by', c.updated_by
         )
       )
  from public.telegram_bot_connections c
 where s.organization_id = c.organization_id
   and s.provider = 'telegram'
   and s.telegram_bot_id = c.telegram_bot_id
   and s.archived_at is null
   and s.telegram_bot_connection_id is null
   and c.deleted_at is null;

-- Existing linked sessions receive the same non-secret presentation metadata.
update public.channel_sessions s
   set metadata = coalesce(s.metadata, '{}'::jsonb) || jsonb_build_object(
     'telegram', coalesce(s.metadata -> 'telegram', '{}'::jsonb) || jsonb_build_object(
       'integration_mode', 'managed',
       'bot_username', c.bot_username,
       'token_last4', c.token_last4,
       'last_updated_by', c.updated_by
     )
   )
  from public.telegram_bot_connections c
 where s.organization_id = c.organization_id
   and s.telegram_bot_connection_id = c.id
   and s.provider = 'telegram';

-- Validate completeness, including deleted/draft rows, before allowing the
-- expand phase to complete. These identifiers are not secrets and make the
-- failure actionable without disclosing token or webhook-secret material.
do $$
begin
  if exists (
    select 1
      from public.telegram_bot_connections c
      left join public.channel_sessions s
        on s.organization_id = c.organization_id
       and s.telegram_bot_connection_id = c.id
       and s.provider = 'telegram'
     where s.id is null
  ) then
    raise exception 'telegram_expand_session_backfill_incomplete' using errcode = '23503';
  end if;

  if exists (
    select 1
      from public.channel_sessions s
     where s.provider = 'telegram'
       and s.telegram_bot_connection_id is not null
       and s.webhook_secret_encrypted is null
  ) then
    raise exception 'telegram_expand_session_webhook_secret_missing' using errcode = '23502';
  end if;
end
$$;

comment on column public.channel_sessions.telegram_bot_connection_id is
  'Temporary stable UUID alias for managed Telegram records during the expand/cutover window; channel_sessions owns all connection state.';

notify pgrst, 'reload schema';
