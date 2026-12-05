-- Read-only preflight for the Telegram legacy-ID -> channel_sessions.id cutover.
-- Run against a disposable clone or a verified backup, never production as a
-- substitute for a rehearsed migration. This query emits identifiers/counts
-- only; it does not return bot tokens, webhook secrets, message payloads, or
-- Telegram user IDs.
--
-- Example: psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f scripts/fork/telegram-session-id-preflight.sql

with refs as (
  select 'telegram_bot_bindings'::text as source_table, id as source_row_id,
         organization_id, connection_id as legacy_id,
         'surface'::text as check_kind, surface as check_key
    from public.telegram_bot_bindings
  union all
  select 'telegram_bot_surface_capabilities', id, organization_id, connection_id,
         'surface_capability', surface || ':' || capability
    from public.telegram_bot_surface_capabilities
  union all
  select 'telegram_webhook_updates', id, organization_id, connection_id,
         'update_id', update_id::text
    from public.telegram_webhook_updates
  union all
  select 'telegram_case_pairing_challenges', id, organization_id, connection_id,
         'mapping_only', id::text
    from public.telegram_case_pairing_challenges
  union all
  select 'telegram_case_operators', id, organization_id, connection_id,
         'telegram_identity', telegram_user_id
    from public.telegram_case_operators
  union all
  select 'telegram_case_operators', id, organization_id, connection_id,
         'active_user', user_id::text
    from public.telegram_case_operators where revoked_at is null
  union all
  select 'telegram_team_group_settings', id, organization_id, connection_id,
         'group_chat', group_chat_id
    from public.telegram_team_group_settings
  union all
  select 'telegram_case_alert_deliveries', id, organization_id, connection_id,
         'mapping_only', id::text
    from public.telegram_case_alert_deliveries
  union all
  select 'telegram_case_interactions', id, organization_id, connection_id,
         'update_id', update_id::text
    from public.telegram_case_interactions where update_id is not null
  union all
  select 'telegram_case_interactions', id, organization_id, connection_id,
         'mapping_only', id::text
    from public.telegram_case_interactions
), mapped as (
  select r.source_table, r.source_row_id, r.organization_id, r.legacy_id,
         r.check_kind, r.check_key,
         count(s.id)::integer as session_match_count,
         min(s.id::text)::uuid as channel_session_id
    from refs r
    left join public.channel_sessions s
      on s.organization_id = r.organization_id
     and s.provider = 'telegram'
     and (s.id = r.legacy_id or s.telegram_bot_connection_id = r.legacy_id)
    group by r.source_table, r.source_row_id, r.organization_id, r.legacy_id,
             r.check_kind, r.check_key
), collision_groups as (
  select source_table, check_kind, organization_id, channel_session_id, check_key,
         count(*) as row_count
    from mapped
   where session_match_count = 1 and check_kind <> 'mapping_only'
   group by source_table, check_kind, organization_id, channel_session_id, check_key
  having count(*) > 1
), issues as (
  select distinct source_table, source_row_id, 'mapping'::text as issue_kind
    from mapped where session_match_count <> 1
  union all
  select distinct c.source_table, m.source_row_id, 'unique_collision'
    from collision_groups c
    join mapped m on m.source_table = c.source_table
                 and m.check_kind = c.check_kind
                 and m.organization_id = c.organization_id
                 and m.channel_session_id = c.channel_session_id
                 and m.check_key = c.check_key
), counts as (
  select source_table, count(distinct source_row_id) as referenced_rows,
         count(distinct source_row_id) filter (where session_match_count = 1) as mapped_rows,
         count(distinct source_row_id) filter (where session_match_count = 0) as unmapped_rows,
         count(distinct source_row_id) filter (where session_match_count > 1) as ambiguous_rows
    from mapped group by source_table
), issue_counts as (
  select source_table,
         count(distinct source_row_id) filter (where issue_kind = 'mapping') as mapping_issue_rows,
         count(distinct source_row_id) filter (where issue_kind = 'unique_collision') as unique_collision_rows,
         string_agg(source_row_id::text, ', ' order by source_row_id::text)
           filter (where issue_number <= 5) as sample_issue_row_ids
    from (
      select source_table, source_row_id, issue_kind,
             row_number() over (partition by source_table order by source_row_id::text, issue_kind) as issue_number
        from issues
    ) numbered
   group by source_table
), legacy_matches as (
  select c.id, count(s.id)::integer as match_count
    from public.telegram_bot_connections c
    left join public.channel_sessions s
      on s.organization_id = c.organization_id
     and s.provider = 'telegram'
     and (s.id = c.id or s.telegram_bot_connection_id = c.id)
   group by c.id
), legacy_summary as (
  select count(*) as source_rows,
         count(*) filter (where match_count = 1) as mapped_rows,
         count(*) filter (where match_count = 0) as unmapped_rows,
         count(*) filter (where match_count > 1) as ambiguous_rows
    from legacy_matches
)
select 'extension_table'::text as report_type, c.source_table,
       c.referenced_rows, c.mapped_rows, c.unmapped_rows, c.ambiguous_rows,
       coalesce(i.unique_collision_rows, 0) as duplicate_key_rows,
       i.sample_issue_row_ids
  from counts c left join issue_counts i using (source_table)
union all
select 'legacy_connection_table', 'telegram_bot_connections',
       source_rows, mapped_rows, unmapped_rows, ambiguous_rows, 0::bigint,
       null::text
  from legacy_summary
order by report_type, source_table;
