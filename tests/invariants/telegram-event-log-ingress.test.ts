import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

const migration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129140000_9725_telegram_ingress_uses_event_log.sql",
    import.meta.url,
  ),
  "utf8",
);

describe("Telegram ingress: event durável único no event_log", () => {
  it("emite o evento quando a entrada é aceita e a migration reaplicada não duplica", () => {
    const slug = `telegram-core-ingress-${Date.now()}`;
    sql(`insert into public.organizations(slug,legal_name,display_name)
      values ('${slug}','Telegram Core Ingress','Telegram Core Ingress')`);
    const org = sql(`select id::text from public.organizations where slug='${slug}'`).trim();
    const session = sql(`with inserted as (insert into public.channel_sessions(
        organization_id,provider,telegram_bot_id,waha_session_name,engine,webhook_secret_encrypted,status
      ) values ('${org}','telegram','123456789','telegram-test','NOWEB',decode('00','hex'),'STOPPED')
      returning id) select id::text from inserted`).trim();
    const archiveId = sql(`with inserted as (insert into public.webhook_events_log(
        organization_id,channel_session_id,provider,raw_body,status,valid_signature,event_type
      ) values ('${org}','${session}','telegram','{"update_id":1}','received',false,'telegram.update.message')
      returning id) select id::text from inserted`).trim();

    sql(`update public.webhook_events_log set valid_signature=true where id='${archiveId}'`);
    const duplicateArchiveId = sql(`with inserted as (insert into public.webhook_events_log(
        organization_id,channel_session_id,provider,raw_body,status,valid_signature,event_type
      ) values ('${org}','${session}','telegram','{"update_id":1}','received',true,'telegram.update.message')
      returning id) select id::text from inserted`).trim();
    sql(`begin; ${migration} commit;`);

    expect(
      sql(`select count(*) from public.event_log
      where organization_id='${org}' and event_type='channel.update_received'
        and entity_kind='webhook_event' and metadata->>'idempotency_key'='telegram:123456789:update:1'`),
    ).toBe("1");
    expect(
      sql(`select metadata #>> '{retry_policy,max_attempts}' from public.event_log
      where organization_id='${org}' and event_type='channel.update_received'
        and metadata->>'idempotency_key'='telegram:123456789:update:1'`),
    ).toBe("8");
    expect(
      sql(`select status from public.webhook_events_log where id='${duplicateArchiveId}'`),
    ).toBe("processed");
    expect(sql(`select status from public.webhook_events_log where id='${archiveId}'`)).toBe(
      "received",
    );
  });

  it("marca colisão de update_id com corpo diferente como erro e mantém um único evento", () => {
    const slug = `telegram-core-ingress-conflict-${Date.now()}`;
    sql(`insert into public.organizations(slug,legal_name,display_name)
      values ('${slug}','Telegram Core Conflict','Telegram Core Conflict')`);
    const org = sql(`select id::text from public.organizations where slug='${slug}'`).trim();
    const session = sql(`with inserted as (insert into public.channel_sessions(
        organization_id,provider,telegram_bot_id,waha_session_name,engine,webhook_secret_encrypted,status
      ) values ('${org}','telegram','987654321','telegram-conflict-test','NOWEB',decode('00','hex'),'STOPPED')
      returning id) select id::text from inserted`).trim();
    const ownerArchiveId = sql(`with inserted as (insert into public.webhook_events_log(
        organization_id,channel_session_id,provider,raw_body,status,valid_signature,event_type
      ) values ('${org}','${session}','telegram','{"update_id":2,"message":{"text":"original"}}','received',true,'telegram.update.message')
      returning id) select id::text from inserted`).trim();
    const conflictArchiveId = sql(`with inserted as (insert into public.webhook_events_log(
        organization_id,channel_session_id,provider,raw_body,status,valid_signature,event_type
      ) values ('${org}','${session}','telegram','{"update_id":2,"message":{"text":"different"}}','received',true,'telegram.update.message')
      returning id) select id::text from inserted`).trim();

    expect(
      sql(`select count(*) from public.event_log
      where organization_id='${org}' and event_type='channel.update_received'
        and entity_kind='webhook_event'`),
    ).toBe("1");
    expect(
      sql(
        `select status||':'||error_message from public.webhook_events_log where id='${conflictArchiveId}'`,
      ),
    ).toBe("error:telegram_update_idempotency_conflict_payload_mismatch");
    expect(sql(`select status from public.webhook_events_log where id='${ownerArchiveId}'`)).toBe(
      "received",
    );
  });

  it("não emite evento para payload sem assinatura aceita nem para outro provider", () => {
    const slug = `telegram-core-ingress-filter-${Date.now()}`;
    sql(`insert into public.organizations(slug,legal_name,display_name)
      values ('${slug}','Telegram Core Filter','Telegram Core Filter')`);
    const org = sql(`select id::text from public.organizations where slug='${slug}'`).trim();
    sql(`insert into public.webhook_events_log(organization_id,provider,raw_body,status,valid_signature)
      values ('${org}','telegram','{}','received',false),('${org}','generic','{}','received',true)`);
    expect(
      sql(`select count(*) from public.event_log
      where organization_id='${org}' and event_type='channel.update_received'`),
    ).toBe("0");
  });
});
