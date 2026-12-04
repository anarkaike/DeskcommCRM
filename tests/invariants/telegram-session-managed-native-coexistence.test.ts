import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

const migration = readFileSync(
  new URL(
    "../../supabase/migrations/20261125180001_9719_telegram_bot_managed_and_native.sql",
    import.meta.url,
  ),
  "utf8",
);

describe("Telegram: coexistência de sessões managed/native", () => {
  it("substitui a regra nativa estrita e aceita cada identidade sem telefone", () => {
    const slug = `telegram-coexist-${Date.now()}`;
    sql(`insert into public.organizations(slug,legal_name,display_name)
      values ('${slug}','Telegram coexistence test','Telegram coexistence test')`);
    const organizationId = sql(`select id::text from public.organizations where slug='${slug}'`);

    // Recreate the official-native constraint from migration 9342, then apply
    // 9719 as an upgrade would. This validates the transition, not just baseline.
    sql(`alter table public.channel_sessions drop constraint if exists channel_sessions_provider_ref_check;
      alter table public.channel_sessions add constraint channel_sessions_provider_ref_check check (
        (provider = 'telegram' and telegram_bot_id is not null)
      )`);
    sql(`begin;\n${migration}\ncommit;`);
    sql(`begin;\n${migration}\ncommit;`);

    const nativeBotId = `${Date.now()}1`;
    const managedBotId = `${Date.now()}2`;
    sql(`insert into public.telegram_bot_connections (
      organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status
    ) values
      ('${organizationId}','${nativeBotId}','Native','\\x01'::bytea,'${nativeBotId.slice(-4)}','configured'),
      ('${organizationId}','${managedBotId}','Managed','\\x02'::bytea,'${managedBotId.slice(-4)}','configured')`);

    sql(`insert into public.channel_sessions (
      organization_id,provider,telegram_bot_id,telegram_bot_connection_id,
      telegram_token_encrypted,display_name,webhook_secret_encrypted,
      waha_session_name,engine,phone_number,status,status_reason
    ) values
      ('${organizationId}','telegram','${nativeBotId}',null,'\\x01'::bytea,'Native',
       '\\x03'::bytea,null,null,null,'STOPPED','test'),
      ('${organizationId}','telegram',null,
       (select id from public.telegram_bot_connections where organization_id='${organizationId}' and telegram_bot_id='${managedBotId}'),
       '\\x02'::bytea,'Managed','\\x04'::bytea,
       null,null,null,'STOPPED','test')`);

    expect(
      sql(`select string_agg(display_name || ':' || coalesce(telegram_bot_id,'managed') || ':' || coalesce(telegram_bot_connection_id::text,'native'), ',' order by display_name)
        from public.channel_sessions where organization_id='${organizationId}' and provider='telegram'`),
    ).toContain("Managed:managed:");
    expect(
      sql(
        `select count(*) from public.channel_sessions where organization_id='${organizationId}' and provider='telegram' and phone_number is null`,
      ),
    ).toBe("2");

    const definition = sql(`select pg_get_constraintdef(oid) from pg_constraint
      where conrelid='public.channel_sessions'::regclass and conname='channel_sessions_provider_ref_check'`);
    expect(definition).toContain("telegram_bot_id IS NOT NULL");
    expect(definition).toContain("telegram_bot_connection_id IS NOT NULL");
    expect(definition).toContain("phone_number IS NULL");
  });
});
