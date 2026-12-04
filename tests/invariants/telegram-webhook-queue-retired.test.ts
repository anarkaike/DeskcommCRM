import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { sql, tableExists } from "./gov-helpers";

const retirementMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129103100_9721_telegram_webhook_queue_retirement.sql",
    import.meta.url,
  ),
  "utf8",
);

describe("Telegram: retirada segura do consumidor da fila própria", () => {
  it("mantém os recibos legados inacessíveis a authenticated", () => {
    expect(
      sql(
        `select relrowsecurity from pg_class where oid = 'public.telegram_webhook_updates'::regclass`,
      ),
    ).toBe("t");
    expect(
      sql(
        `select has_table_privilege('authenticated', 'public.telegram_webhook_updates', 'SELECT')`,
      ),
    ).toBe("f");
    expect(() =>
      sql(`
      set role authenticated;
      select set_config('request.jwt.claims', '{"sub":"cccccccc-1111-4000-8000-000000000005"}', false);
      select count(*) from public.telegram_webhook_updates;
    `),
    ).toThrow(/permission denied for table telegram_webhook_updates/);
  });

  it("migra estados ao arquivo do core e mantém a tabela legada para rollback controlado", () => {
    const slug = `telegram-queue-retirement-${Date.now()}`;
    sql(`
      insert into public.organizations (slug, legal_name, display_name)
      values ('${slug}', 'Telegram Queue Test', 'Telegram Queue Test');

      create table if not exists public.telegram_webhook_updates (
        id uuid primary key default gen_random_uuid(),
        organization_id uuid not null references public.organizations(id) on delete cascade,
        connection_id uuid not null,
        update_id bigint not null,
        update_type text not null,
        payload jsonb not null,
        status text not null default 'pending',
        attempts integer not null default 0,
        last_error text,
        received_at timestamptz not null default now(),
        processed_at timestamptz
      );
    `);

    const org = sql(`select id from public.organizations where slug = '${slug}'`).trim();
    const connection = sql(`with inserted as (
      insert into public.telegram_bot_connections (
        organization_id, telegram_bot_id, display_name, token_encrypted, token_last4, status
      ) values ('${org}', '987654321', 'Migration Fixture', '\\x00'::bytea, '4321', 'configured')
      returning id
    ) select id from inserted`).trim();
    const session = sql(`with inserted as (
      insert into public.channel_sessions (
        organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
        webhook_secret_encrypted, engine, phone_number, waha_session_name
      ) values ('${org}', 'telegram', '${connection}', '987654321', '\\x00'::bytea, null, null, null)
      returning id
    ) select id from inserted`).trim();

    sql(`
      -- Run 9721 against its historical schema contract: immediately before
      -- the 9723/9727 rekey, queue.connection_id still referenced the bot row.
      alter table public.telegram_webhook_updates
        drop constraint if exists telegram_webhook_updates_session_fk;
      alter table public.telegram_webhook_updates
        drop constraint if exists telegram_webhook_updates_connection_org_fk;
      alter table public.telegram_webhook_updates
        add constraint telegram_webhook_updates_connection_org_fk
        foreign key (organization_id, connection_id)
        references public.telegram_bot_connections (organization_id, id) on delete cascade;

      insert into public.webhook_events_log (
        organization_id, channel_session_id, provider, raw_body, payload_parsed,
        valid_signature, external_id, status, event_type
      ) values (
        '${org}', '${session}', 'telegram', '{}', '{"update_id": 101}', true,
        'tg:987654321:update:101', 'received', 'telegram.update.message'
      );

      insert into public.telegram_webhook_updates (
        organization_id, connection_id, update_id, update_type, payload, status, attempts, received_at
      ) values
        ('${org}', '${connection}', 101, 'message', '{"update_id":101}', 'pending', 0, '2026-11-28T10:00:00Z'),
        ('${org}', '${connection}', 102, 'message', '{"update_id":102}', 'deferred', 1, '2026-11-28T10:01:00Z'),
        ('${org}', '${connection}', 103, 'message', '{"update_id":103}', 'processed', 1, '2026-11-28T10:02:00Z'),
        ('${org}', '${connection}', 104, 'message', '{"update_id":104}', 'error', 8, '2026-11-28T10:03:00Z');
    `);

    sql(retirementMigration);

    expect(tableExists("telegram_webhook_updates")).toBe(true);
    expect(
      sql(`select count(*) from public.telegram_webhook_updates where organization_id = '${org}'`),
    ).toBe("4");
    expect(
      sql(
        `select count(*) from public.webhook_events_log where organization_id = '${org}' and provider = 'telegram'`,
      ),
    ).toBe("4");
    expect(
      sql(`select status || ':' || coalesce(error_message, '')
      from public.webhook_events_log where organization_id = '${org}'
        and payload_parsed ->> 'update_id' = '102'`),
    ).toBe("error:telegram_legacy_deferred_waiting_for_activation");
    expect(
      sql(`select status from public.webhook_events_log where organization_id = '${org}'
      and payload_parsed ->> 'update_id' = '103'`),
    ).toBe("processed");
    expect(
      sql(`select status from public.webhook_events_log where organization_id = '${org}'
      and payload_parsed ->> 'update_id' = '104'`),
    ).toBe("dead");
    expect(
      sql(`select count(*) from public.webhook_events_log where organization_id = '${org}'
      and payload_parsed ->> 'update_id' = '101'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.webhook_events_log where organization_id = '${org}'
      and channel_session_id = '${session}' and provider = 'telegram'`),
    ).toBe("4");
    expect(
      sql(`select count(*) from public.telegram_webhook_updates where organization_id = '${org}'
      and connection_id = '${connection}'`),
    ).toBe("4");
  });
});
