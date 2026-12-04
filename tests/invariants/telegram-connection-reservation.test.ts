import { describe, expect, it } from "vitest";

import { lastLine, sql } from "./gov-helpers";

function fixture() {
  const suffix = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
  const orgId =
    sql(`with inserted as (insert into public.organizations(slug,legal_name,display_name)
    values ('telegram-reservation-${suffix}','Telegram Reservation Test','Telegram Reservation Test')
    returning id) select id::text from inserted`).trim();
  const userId = sql(`with inserted as (insert into auth.users(id,email)
    values (gen_random_uuid(),'telegram-reservation-${suffix}@example.invalid') returning id)
    select id::text from inserted`).trim();
  sql(`insert into public.user_organizations(user_id,organization_id,role,accepted_at)
    values ('${userId}','${orgId}','admin',now())`);
  const connectionId = sql(`with inserted as (insert into public.telegram_bot_connections(
      organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status
    ) values ('${orgId}','${suffix}','Reservation test',decode('00','hex'),'${suffix.slice(-4)}','configured')
    returning id) select id::text from inserted`).trim();
  const sessionId = sql(`with inserted as (insert into public.channel_sessions(
      organization_id,provider,telegram_bot_connection_id,telegram_bot_id,
      webhook_secret_encrypted,engine,phone_number,waha_session_name
    ) values ('${orgId}','telegram','${connectionId}','${suffix}',decode('00','hex'),null,null,null)
    returning id) select id::text from inserted`).trim();
  return { orgId, userId, connectionId, sessionId, botId: suffix };
}

function reserveSql(
  input: ReturnType<typeof fixture>,
  key: string,
  hash: string,
  allowArchived = false,
) {
  return `set role authenticated;
    select set_config('request.jwt.claims', '{"sub":"${input.userId}","role":"authenticated"}', false);
    select public.fn_reserve_telegram_channel_connection(
      '${input.orgId}','${key}','${hash}','${input.sessionId}','${input.botId}',${allowArchived}
    );`;
}

describe("Telegram connection reservation uses core receipts and fences remote mutations", () => {
  it("rejects a second non-archived session for the same bot across organizations", () => {
    const input = fixture();
    const secondOrg = sql(`with inserted as (
      insert into public.organizations(slug,legal_name,display_name)
      values ('telegram-duplicate-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}',
        'Telegram Duplicate Test','Telegram Duplicate Test') returning id
    ) select id::text from inserted`).trim();

    try {
      expect(() =>
        sql(`insert into public.channel_sessions(
          organization_id,provider,telegram_bot_id,webhook_secret_encrypted,
          engine,phone_number,waha_session_name
        ) values ('${secondOrg}','telegram','${input.botId}',decode('00','hex'),null,null,null)`),
      ).toThrow(/channel_sessions_telegram_bot_id_ativo_unique|duplicate key/i);
    } finally {
      sql(`delete from public.organizations where id='${secondOrg}';
        delete from public.organizations where id='${input.orgId}';
        delete from auth.users where id='${input.userId}';`);
    }
  });

  it("serializes the same bot identity, rejects a competing lease, and releases after finish", () => {
    const input = fixture();
    const firstKey = sql("select gen_random_uuid()::text").trim();
    const competingKey = sql("select gen_random_uuid()::text").trim();
    const retryKey = sql("select gen_random_uuid()::text").trim();
    const hash = "a".repeat(64);

    try {
      const first = JSON.parse(lastLine(sql(reserveSql(input, firstKey, hash)))) as {
        receipt_id: string;
        lease_token: string;
      };
      expect(first.receipt_id).toBeTruthy();
      expect(first.lease_token).toBeTruthy();

      expect(() => sql(reserveSql(input, competingKey, "b".repeat(64)))).toThrow(
        /telegram_connection_in_progress/,
      );

      sql(`set role service_role;
        select public.fn_finish_telegram_channel_connection(
          '${input.orgId}','${first.receipt_id}','${first.lease_token}','failed'
        );`);
      const retry = JSON.parse(lastLine(sql(reserveSql(input, retryKey, "c".repeat(64))))) as {
        receipt_id: string;
        lease_token: string;
      };
      expect(retry.receipt_id).toBeTruthy();
      expect(retry.lease_token).toBeTruthy();

      sql(`set role service_role;
        select public.fn_finish_telegram_channel_connection(
          '${input.orgId}','${retry.receipt_id}','${retry.lease_token}','succeeded'
        );`);
      expect(
        sql(`select state from public.channel_connection_requests
          where organization_id='${input.orgId}' and id='${retry.receipt_id}'`),
      ).toBe("succeeded");
      expect(
        sql(`select count(*) from public.channel_connection_requests
          where organization_id='${input.orgId}' and provider='telegram'
            and provider_account_id='${input.botId}'`),
      ).toBe("2");
    } finally {
      sql(`delete from public.organizations where id='${input.orgId}';
        delete from auth.users where id='${input.userId}';`);
    }
  });

  it("permite reservar a mesma sessão arquivada para restauração explícita", () => {
    const input = fixture();
    const key = sql("select gen_random_uuid()::text").trim();
    const hash = "d".repeat(64);

    try {
      sql(`update public.channel_sessions set archived_at=now()
        where organization_id='${input.orgId}' and id='${input.sessionId}'`);

      expect(() => sql(reserveSql(input, key, hash))).toThrow(/telegram_connection_not_found/);
      const reservation = JSON.parse(lastLine(sql(reserveSql(input, key, hash, true)))) as {
        receipt_id: string;
        lease_token: string;
      };
      expect(reservation.receipt_id).toBeTruthy();
      expect(reservation.lease_token).toBeTruthy();

      sql(`set role service_role;
        update public.channel_sessions set archived_at=null, status='STOPPED',
          status_reason='telegram_configured'
        where organization_id='${input.orgId}' and id='${input.sessionId}';
        select public.fn_finish_telegram_channel_connection(
          '${input.orgId}','${reservation.receipt_id}','${reservation.lease_token}','succeeded'
        );`);

      expect(
        sql(`select id::text || '|' || coalesce(archived_at::text,'') || '|' || status_reason
          from public.channel_sessions where organization_id='${input.orgId}' and telegram_bot_id='${input.botId}'`),
      ).toBe(`${input.sessionId}||telegram_configured`);
      expect(
        sql(`select count(*) from public.channel_connection_requests
          where organization_id='${input.orgId}' and provider='telegram'
            and provider_account_id='${input.botId}' and state='succeeded'`),
      ).toBe("1");
    } finally {
      sql(`delete from public.organizations where id='${input.orgId}';
        delete from auth.users where id='${input.userId}';`);
    }
  });
});
