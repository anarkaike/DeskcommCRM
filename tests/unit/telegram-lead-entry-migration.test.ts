import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20261204154600_9741_telegram_claim_fenced_lead_entry.sql";
const migration = readFileSync(migrationPath, "utf8");
const baseline = readFileSync("supabase/baseline.sql", "utf8");
const marker =
  "-- manifest: Decide reabertura ou nascimento de lead Telegram sob claim, com recibo, timeline e evento na mesma transacao.";

describe("Telegram claim-fenced lead entry migration", () => {
  const rpcStart = migration.indexOf(
    "create or replace function public.fn_telegram_lead_entry_claimed",
  );
  const rpcEnd = migration.indexOf("revoke all on function public.fn_telegram_lead_entry_claimed");
  const rpc = migration.slice(rpcStart, rpcEnd);

  it("locks the current claim and validates the exact Telegram archive and inbound identity", () => {
    expect(rpc).toMatch(
      /fn_event_log_assert_claim\([\s\S]*p_event_id, p_claim_token, p_organization_id/,
    );
    expect(rpc).toMatch(/event_type = 'channel\.update_received'[\s\S]*entity_id = p_archive_id/);
    expect(rpc).toMatch(/status = 'processed'[\s\S]*valid_signature is true/);
    expect(rpc).toMatch(
      /c\.channel = 'telegram'[\s\S]*m\.direction = 'inbound'[\s\S]*m\.body = v_body/,
    );
    expect(rpc).toMatch(
      /m\.metadata ->> 'telegram_user_id'[\s\S]*m\.metadata ->> 'telegram_chat_id'/,
    );
    expect(rpc).toMatch(/m\.external_id = 'tg:' \|\| v_bot_id[\s\S]*message_id/);
  });

  it("serializes decisions, refuses stale reopen fallback, and commits activity with the receipt", () => {
    expect(rpc).toMatch(
      /pg_advisory_xact_lock[\s\S]*p_organization_id::text \|\| ':' \|\| p_contact_id::text/,
    );
    expect(rpc).toMatch(/status = 'lost'[\s\S]*closed_at desc nulls last/);
    expect(rpc).toMatch(/settings ->> 'reabrir_perdido_dias'[\s\S]*settings ->> 'reabertura'/);
    expect(rpc).toMatch(/telegram_lead_reopen_plan_stale'[\s\S]*errcode = '40001'/);
    expect(rpc).toMatch(/fn_nascer_lead_da_mensagem/);
    expect(rpc).toMatch(/insert into public\.crm_lead_activities[\s\S]*lead_reopened/);
    expect(rpc).toMatch(/insert into public\.crm_lead_activities[\s\S]*lead_created/);
    expect(rpc).toMatch(/insert into public\.telegram_lead_entry_receipts/);
    expect(rpc.indexOf("select * into v_existing")).toBeLessThan(
      rpc.indexOf("pg_advisory_xact_lock"),
    );
  });

  it("restricts the RPC to service_role and mirrors only this migration in the baseline", () => {
    expect(migration).toMatch(
      /revoke all on function public\.fn_telegram_lead_entry_claimed\([\s\S]*from public, anon, authenticated/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_telegram_lead_entry_claimed\([\s\S]*to service_role/,
    );
    const start = baseline.indexOf(marker);
    const nextMigration = baseline.indexOf("-- manifest:", start + marker.length);
    const anonScan = baseline.indexOf(
      "-- ---- VARREDURA anon: função nova nasce exposta em quem ATUALIZA (migration 0116) ----",
      start,
    );
    expect(start).toBeGreaterThanOrEqual(0);
    expect(anonScan).toBeGreaterThan(start);
    const end = nextMigration > start && nextMigration < anonScan ? nextMigration : anonScan;
    expect(end).toBeGreaterThan(start);
    const fragment = baseline.slice(start, end);
    expect(fragment).not.toMatch(/^begin;\s*$/m);
    expect(fragment).not.toMatch(/^commit;\s*$/m);
    expect(migration).not.toMatch(/^begin;\s*$/m);
    expect(migration).not.toMatch(/^commit;\s*$/m);
    expect(fragment.trim()).toBe(migration.trim());
  });
});
