-- manifest: **Transfere a propriedade relacional das extensões Telegram para `channel_sessions`.** IDs legados continuam estáveis como alias durante a compatibilidade de aplicação.

-- Migration 9722 must have backfilled every managed record first. Keep the
-- alias unique so existing extension rows can reference the canonical core row
-- without rewriting their public/foreign identifiers during this phase.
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
    raise exception 'telegram_fk_cutover_session_alias_missing' using errcode = '23503';
  end if;
end
$$;

create unique index if not exists channel_sessions_org_telegram_legacy_alias_unique
  on public.channel_sessions (organization_id, telegram_bot_connection_id);

alter table public.telegram_bot_bindings
  drop constraint if exists telegram_bot_bindings_connection_org_fk;
alter table public.telegram_webhook_updates
  drop constraint if exists telegram_webhook_updates_connection_org_fk;
alter table public.telegram_case_pairing_challenges
  drop constraint if exists telegram_case_pairing_challenges_connection_fk;
alter table public.telegram_case_operators
  drop constraint if exists telegram_case_operators_connection_fk;
alter table public.telegram_team_group_settings
  drop constraint if exists telegram_team_group_settings_connection_fk;
alter table public.telegram_case_alert_deliveries
  drop constraint if exists telegram_case_alert_deliveries_connection_fk;
alter table public.telegram_case_interactions
  drop constraint if exists telegram_case_interactions_connection_fk;
alter table public.channel_sessions
  drop constraint if exists channel_sessions_telegram_connection_fk;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'telegram_bot_bindings_session_alias_fk') then
    alter table public.telegram_bot_bindings add constraint telegram_bot_bindings_session_alias_fk
      foreign key (organization_id, connection_id)
      references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'telegram_webhook_updates_session_alias_fk') then
    alter table public.telegram_webhook_updates add constraint telegram_webhook_updates_session_alias_fk
      foreign key (organization_id, connection_id)
      references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'telegram_case_pairing_challenges_session_alias_fk') then
    alter table public.telegram_case_pairing_challenges add constraint telegram_case_pairing_challenges_session_alias_fk
      foreign key (organization_id, connection_id)
      references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'telegram_case_operators_session_alias_fk') then
    alter table public.telegram_case_operators add constraint telegram_case_operators_session_alias_fk
      foreign key (organization_id, connection_id)
      references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'telegram_team_group_settings_session_alias_fk') then
    alter table public.telegram_team_group_settings add constraint telegram_team_group_settings_session_alias_fk
      foreign key (organization_id, connection_id)
      references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'telegram_case_alert_deliveries_session_alias_fk') then
    alter table public.telegram_case_alert_deliveries add constraint telegram_case_alert_deliveries_session_alias_fk
      foreign key (organization_id, connection_id)
      references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'telegram_case_interactions_session_alias_fk') then
    alter table public.telegram_case_interactions add constraint telegram_case_interactions_session_alias_fk
      foreign key (organization_id, connection_id)
      references public.channel_sessions (organization_id, telegram_bot_connection_id) on delete cascade;
  end if;
end
$$;

comment on index public.channel_sessions_org_telegram_legacy_alias_unique is
  'Compatibility target for Telegram extension foreign keys while they retain stable legacy UUIDs; channel_sessions owns the referenced connection record.';

notify pgrst, 'reload schema';
