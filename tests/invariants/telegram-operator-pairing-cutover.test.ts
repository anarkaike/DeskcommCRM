import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

const expandMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129110000_9722_telegram_sessions_expand.sql",
    import.meta.url,
  ),
  "utf8",
);
const foreignKeysMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129120000_9723_telegram_extension_fks_to_sessions.sql",
    import.meta.url,
  ),
  "utf8",
);
const coreBindingsMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129130000_9724_telegram_bindings_core_session.sql",
    import.meta.url,
  ),
  "utf8",
);
const legacyPairingMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261021072800_9707_telegram_human_cases_operators.sql",
    import.meta.url,
  ),
  "utf8",
);
const readOnlyPairingMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261201110000_9730_telegram_read_only_case_operator_pairing.sql",
    import.meta.url,
  ),
  "utf8",
);

function runMigration(migration: string) {
  sql(`begin;\n${migration}\ncommit;`);
}

describe("Telegram: operador pareia pela sessão core após o cutover", () => {
  it("aceita sessão WORKING mesmo se a conexão legada foi pausada e recusa quando a sessão core para", async () => {
    const stamp = Date.now();
    sql(`insert into private.app_secrets(name,value)
      values ('nuvemshop_oauth_key','telegram-pairing-cutover-test-key-32chars')
      on conflict(name) do update set value=excluded.value`);
    const orgSlug = `telegram-pairing-cutover-${stamp}`;
    sql(`
      insert into public.organizations(slug,legal_name,display_name)
      values ('${orgSlug}','Telegram Pairing Cutover','Telegram Pairing Cutover')
    `);
    const orgId = sql(`select id::text from public.organizations where slug='${orgSlug}'`).trim();
    const userId = "6c814f5b-4588-47ec-b326-7c09f53c44a9";
    const botId = String(stamp);
    const activeCodeHash = "a".repeat(64);
    const stoppedCodeHash = "b".repeat(64);

    sql(`
      insert into auth.users(id,email) values ('${userId}','pairing-cutover-${stamp}@invariant.test')
      on conflict(id) do nothing;
      insert into public.user_organizations(organization_id,user_id,role,accepted_at)
      values ('${orgId}','${userId}','agent',now());
      insert into public.telegram_bot_connections(
        organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status,
        webhook_path_token,webhook_secret_encrypted
      ) values (
        '${orgId}','${botId}','Cutover test bot',public.fn_encrypt_oauth('synthetic-token-${stamp}'),
        '${botId.slice(-4)}','active','synthetic-path-${stamp}',
        public.fn_encrypt_oauth('synthetic-webhook-secret-${stamp}')
      );
    `);

    runMigration(expandMigration);
    runMigration(foreignKeysMigration);
    const legacyPairingFunction = legacyPairingMigration.match(
      /create or replace function public\.fn_telegram_case_operator_pair\([\s\S]*?\n\$\$;/i,
    )?.[0];
    if (!legacyPairingFunction) throw new Error("legacy_telegram_pairing_rpc_not_found");
    sql(legacyPairingFunction);
    runMigration(coreBindingsMigration);
    runMigration(coreBindingsMigration);
    runMigration(readOnlyPairingMigration);

    const connectionId = sql(
      `select id::text from public.telegram_bot_connections where telegram_bot_id='${botId}'`,
    ).trim();
    const sessionId = sql(
      `select id::text from public.channel_sessions where telegram_bot_id='${botId}' and organization_id='${orgId}'`,
    ).trim();
    expect(sql(`select status from public.channel_sessions where id='${sessionId}'`)).toBe(
      "WORKING",
    );

    sql(`
      insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
      values ('${orgId}','${connectionId}','human_cases');
      insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
      values ('${orgId}','${connectionId}','human_cases','read_cases');
      insert into public.telegram_case_pairing_challenges(
        organization_id,connection_id,user_id,code_hash,expires_at
      ) values ('${orgId}','${connectionId}','${userId}','${activeCodeHash}',now()+interval '5 minutes');
      update public.telegram_bot_connections set status='paused' where id='${connectionId}';
    `);

    expect(
      sql(`select public.fn_telegram_case_operator_pair(
        '${orgId}'::uuid,'${connectionId}'::uuid,'${activeCodeHash}','123456789'
      )::text`),
    ).toBe(userId);
    expect(
      sql(`select telegram_user_id from public.telegram_case_operators
        where organization_id='${orgId}' and connection_id='${connectionId}' and revoked_at is null`),
    ).toBe("123456789");
    expect(
      sql(`select consumed_at is not null from public.telegram_case_pairing_challenges
      where organization_id='${orgId}' and connection_id='${connectionId}' and code_hash='${activeCodeHash}'`),
    ).toBe("t");

    // Pairing keeps a SHARE lock on the canonical session until its caller
    // commits. Revocation must take UPDATE on that same row before locking
    // challenges, so neither operation can leave a newly paired stale operator.
    const concurrentPairHash = "d".repeat(64);
    sql(`insert into public.telegram_case_pairing_challenges(
      organization_id,connection_id,user_id,code_hash,expires_at
    ) values ('${orgId}','${connectionId}','${userId}','${concurrentPairHash}',now()+interval '5 minutes')`);
    const pool = new Pool({
      host: "127.0.0.1",
      port: Number(process.env.TEST_DB_PORT ?? 54329),
      user: "postgres",
      password: process.env.TEST_DB_PASSWORD ?? "postgres",
      database: process.env.TEST_DB_DATABASE ?? "postgres",
      max: 3,
    });
    try {
      const pairing = await pool.connect();
      const revocation = await pool.connect();
      const observer = await pool.connect();
      try {
        await pairing.query("begin");
        const paired = await pairing.query<{ user_id: string | null }>(
          "select public.fn_telegram_case_operator_pair($1,$2,$3,$4)::text as user_id",
          [orgId, connectionId, concurrentPairHash, "1122334455"],
        );
        expect(paired.rows[0]?.user_id).toBe(userId);

        await revocation.query("begin");
        const pid = await revocation.query<{ pid: number }>("select pg_backend_pid() as pid");
        const waitingForPairing = revocation.query(
          "select telegram_bot_connection_id from public.channel_sessions where organization_id=$1 and telegram_bot_connection_id=$2 and provider='telegram' and archived_at is null for update",
          [orgId, connectionId],
        );
        let waitEvent: string | null = null;
        for (let attempt = 0; attempt < 40 && waitEvent !== "Lock"; attempt++) {
          const observed = await observer.query<{ wait_event_type: string | null }>(
            "select wait_event_type from pg_stat_activity where pid=$1",
            [pid.rows[0]?.pid],
          );
          waitEvent = observed.rows[0]?.wait_event_type ?? null;
          if (waitEvent !== "Lock") await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(waitEvent).toBe("Lock");
        await pairing.query("commit");
        await waitingForPairing;
        await revocation.query(
          "select id from public.telegram_case_pairing_challenges where organization_id=$1 and connection_id=$2 for update",
          [orgId, connectionId],
        );
        await revocation.query(
          "delete from public.telegram_case_pairing_challenges where organization_id=$1 and connection_id=$2 and consumed_at is null",
          [orgId, connectionId],
        );
        await revocation.query(
          "update public.telegram_case_operators set revoked_at=now() where organization_id=$1 and connection_id=$2 and revoked_at is null",
          [orgId, connectionId],
        );
        await revocation.query("commit");
      } finally {
        await pairing.query("rollback").catch(() => undefined);
        await revocation.query("rollback").catch(() => undefined);
        await observer.query("rollback").catch(() => undefined);
        pairing.release();
        revocation.release();
        observer.release();
      }
    } finally {
      await pool.end();
    }
    expect(
      sql(`select count(*) from public.telegram_case_operators
      where organization_id='${orgId}' and connection_id='${connectionId}' and revoked_at is null`),
    ).toBe("0");
    const postRevokeHash = "e".repeat(64);
    sql(`insert into public.telegram_case_pairing_challenges(
      organization_id,connection_id,user_id,code_hash,expires_at
    ) values ('${orgId}','${connectionId}','${userId}','${postRevokeHash}',now()+interval '5 minutes')`);
    expect(
      sql(`select public.fn_telegram_case_operator_pair(
        '${orgId}'::uuid,'${connectionId}'::uuid,'${postRevokeHash}','123456789'
      )::text`),
    ).toBe(userId);

    // Exercise the opposite lock winner: if revocation owns the session first,
    // pairing must wait, observe its deleted challenge, and return no operator.
    const revokedFirstHash = "f".repeat(64);
    sql(`insert into public.telegram_case_pairing_challenges(
      organization_id,connection_id,user_id,code_hash,expires_at
    ) values ('${orgId}','${connectionId}','${userId}','${revokedFirstHash}',now()+interval '5 minutes')`);
    const reversePool = new Pool({
      host: "127.0.0.1",
      port: Number(process.env.TEST_DB_PORT ?? 54329),
      user: "postgres",
      password: process.env.TEST_DB_PASSWORD ?? "postgres",
      database: process.env.TEST_DB_DATABASE ?? "postgres",
      max: 3,
    });
    try {
      const revocation = await reversePool.connect();
      const pairing = await reversePool.connect();
      const observer = await reversePool.connect();
      try {
        await revocation.query("begin");
        await revocation.query(
          "select telegram_bot_connection_id from public.channel_sessions where organization_id=$1 and telegram_bot_connection_id=$2 and provider='telegram' and archived_at is null for update",
          [orgId, connectionId],
        );
        await revocation.query(
          "select id from public.telegram_case_pairing_challenges where organization_id=$1 and connection_id=$2 for update",
          [orgId, connectionId],
        );
        const pid = await pairing.query<{ pid: number }>("select pg_backend_pid() as pid");
        await pairing.query("begin");
        const waitingForRevocation = pairing.query<{ user_id: string | null }>(
          "select public.fn_telegram_case_operator_pair($1,$2,$3,$4)::text as user_id",
          [orgId, connectionId, revokedFirstHash, "123456789"],
        );
        let waitEvent: string | null = null;
        for (let attempt = 0; attempt < 40 && waitEvent !== "Lock"; attempt++) {
          const observed = await observer.query<{ wait_event_type: string | null }>(
            "select wait_event_type from pg_stat_activity where pid=$1",
            [pid.rows[0]?.pid],
          );
          waitEvent = observed.rows[0]?.wait_event_type ?? null;
          if (waitEvent !== "Lock") await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(waitEvent).toBe("Lock");
        await revocation.query(
          "delete from public.telegram_case_pairing_challenges where organization_id=$1 and connection_id=$2 and consumed_at is null",
          [orgId, connectionId],
        );
        await revocation.query("commit");
        expect((await waitingForRevocation).rows[0]?.user_id).toBeNull();
        await pairing.query("commit");
      } finally {
        await revocation.query("rollback").catch(() => undefined);
        await pairing.query("rollback").catch(() => undefined);
        await observer.query("rollback").catch(() => undefined);
        revocation.release();
        pairing.release();
        observer.release();
      }
    } finally {
      await reversePool.end();
    }
    expect(
      sql(`select count(*) from public.telegram_case_operators
      where organization_id='${orgId}' and connection_id='${connectionId}' and revoked_at is null`),
    ).toBe("1");

    const replyOnlyCodeHash = "9".repeat(64);
    sql(`delete from public.telegram_bot_surface_capabilities
      where organization_id='${orgId}' and connection_id='${connectionId}' and capability='read_cases';
      insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
      values ('${orgId}','${connectionId}','human_cases','reply_to_cases');
      insert into public.telegram_case_pairing_challenges(
        organization_id,connection_id,user_id,code_hash,expires_at
      ) values ('${orgId}','${connectionId}','${userId}','${replyOnlyCodeHash}',now()+interval '5 minutes');`);
    expect(
      sql(`select coalesce(public.fn_telegram_case_operator_pair(
        '${orgId}'::uuid,'${connectionId}'::uuid,'${replyOnlyCodeHash}','123456789'
      )::text,'not_paired')`),
    ).toBe("not_paired");
    sql(`delete from public.telegram_bot_surface_capabilities
      where organization_id='${orgId}' and connection_id='${connectionId}' and capability='reply_to_cases';
      insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
      values ('${orgId}','${connectionId}','human_cases','read_cases');`);

    sql(`
      update public.channel_sessions set status='STOPPED',status_reason='operator_cutover_test'
      where id='${sessionId}';
      update public.telegram_bot_connections set status='active' where id='${connectionId}';
      insert into public.telegram_case_pairing_challenges(
        organization_id,connection_id,user_id,code_hash,expires_at
      ) values ('${orgId}','${connectionId}','${userId}','${stoppedCodeHash}',now()+interval '5 minutes');
    `);
    expect(
      sql(`select coalesce(public.fn_telegram_case_operator_pair(
        '${orgId}'::uuid,'${connectionId}'::uuid,'${stoppedCodeHash}','987654321'
      )::text,'not_paired')`),
    ).toBe("not_paired");
    expect(
      sql(`select count(*) from public.telegram_case_operators
      where organization_id='${orgId}' and connection_id='${connectionId}' and revoked_at is null`),
    ).toBe("1");

    sql(`
      update public.channel_sessions set status='WORKING',status_reason=null where id='${sessionId}';
      update public.user_organizations set revoked_at=now()
        where organization_id='${orgId}' and user_id='${userId}';
      insert into public.telegram_case_pairing_challenges(
        organization_id,connection_id,user_id,code_hash,expires_at
      ) values ('${orgId}','${connectionId}','${userId}','${"c".repeat(64)}',now()+interval '5 minutes');
    `);
    expect(
      sql(`select coalesce(public.fn_telegram_case_operator_pair(
        '${orgId}'::uuid,'${connectionId}'::uuid,'${"c".repeat(64)}','555555555'
      )::text,'not_paired')`),
    ).toBe("not_paired");
    expect(
      sql(`select count(*) from public.telegram_case_operators
      where organization_id='${orgId}' and connection_id='${connectionId}' and revoked_at is null`),
    ).toBe("1");
  });
});
