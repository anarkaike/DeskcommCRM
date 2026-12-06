import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20261203173000_9737_telegram_claim_fenced_satisfaction.sql";
const migration = readFileSync(migrationPath, "utf8");
const expiryMigration = readFileSync(
  "supabase/migrations/20261204183902_9744_telegram_satisfaction_expiry_after_lock.sql",
  "utf8",
);
const baseline = readFileSync("supabase/baseline.sql", "utf8");

describe("Telegram claim fenced satisfaction migration", () => {
  const rpcStart = migration.indexOf(
    "create or replace function public.fn_telegram_satisfaction_claimed",
  );
  const rpcEnd = migration.indexOf(
    "revoke all on function public.fn_telegram_satisfaction_claimed",
  );
  const rpc = migration.slice(rpcStart, rpcEnd);

  it("asserts the live claim and validates the archived Telegram message before receipt replay", () => {
    expect(rpc).toMatch(
      /fn_event_log_assert_claim\(p_event_id, p_claim_token, p_organization_id\)/,
    );
    expect(rpc).toMatch(/event_type = 'channel\.update_received'[\s\S]*entity_id = p_archive_id/);
    expect(rpc).toMatch(/status = 'processed'[\s\S]*valid_signature is true/);
    expect(rpc).toMatch(
      /p_message_id[\s\S]*m\.direction = 'inbound'[\s\S]*m\.body = v_archive_body/,
    );
    expect(rpc.indexOf("fn_event_log_assert_claim")).toBeLessThan(
      rpc.indexOf("select * into v_existing"),
    );
    expect(rpc.indexOf("telegram_satisfaction_message_scope_mismatch")).toBeLessThan(
      rpc.indexOf("select * into v_existing"),
    );
  });

  it("persists note, audit and idempotent receipt in the claim transaction", () => {
    expect(migration).toContain("primary key (organization_id, event_id)");
    expect(rpc).toMatch(
      /select \* into v_existing[\s\S]*return jsonb_build_object\([\s\S]*already_captured/,
    );
    for (const statement of [
      "update public.satisfacao_do_atendimento",
      "insert into public.api_audit_log",
      "insert into public.telegram_satisfaction_captures",
    ])
      expect(rpc).toContain(statement);
    expect(rpc).toMatch(/satisfacao\.nota_recebida[\s\S]*telegram_event_id/);
    expect(rpc).toMatch(/v_parsed_note[\s\S]*p_note is distinct from v_parsed_note/);
    expect(rpc).toMatch(/v_rating_text := regexp_replace[\s\S]*v_parsed_note := substring/);
    expect(rpc).not.toMatch(
      /status = 'respondida'[\s\S]*mensagem_da_resposta_id is distinct from p_message_id/,
    );
    expect(rpc).toMatch(/exception when sqlstate 'PT409'/);
    expect(rpc).not.toMatch(/exception when others/);
  });

  it("uses canonical close RPCs in one recoverable savepoint and preserves the legacy episode guard", () => {
    expect(rpc).toMatch(/fn_service_lock\(p_organization_id, p_contact_id\)/);
    expect(rpc).toMatch(/m\.service_revision = v_conversation\.service_revision/);
    expect(rpc).toMatch(
      /v_episode_count = 1[\s\S]*v_message\.service_revision = v_conversation\.service_revision[\s\S]*fn_service_status\([\s\S]*'closed'/,
    );
    expect(rpc).toMatch(/fn_demanda_encerrar\([\s\S]*'nao_procede'/);
    expect(rpc).toMatch(/exception when sqlstate 'PT409' then[\s\S]*v_reclosed := false/);
  });

  it("restricts the RPC to service role and mirrors its SQL in the baseline", () => {
    expect(migration).toMatch(
      /revoke all on function public\.fn_telegram_satisfaction_claimed\([\s\S]*from public, anon, authenticated/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_telegram_satisfaction_claimed\([\s\S]*to service_role/,
    );
    const marker =
      "-- manifest: Captures Telegram satisfaction replies and their close effects atomically under the current event claim.";
    expect(baseline).toContain(marker);
    const start = baseline.indexOf(marker);
    const end = baseline.indexOf(
      "-- ---- Recusa de prospecção Telegram (migration 9739) ----",
      start,
    );
    expect(
      end,
      "the final anon permission scan must follow the Telegram baseline fragment",
    ).toBeGreaterThan(start);
    const fragment = baseline.slice(start, end);
    expect(fragment).toContain(
      "create or replace function public.fn_telegram_satisfaction_claimed",
    );
    expect(fragment).not.toMatch(/^begin;\s*$/m);
    expect(fragment).not.toMatch(/^commit;\s*$/m);
    expect(migration).not.toMatch(/^begin;\s*$/m);
    expect(migration).not.toMatch(/^commit;\s*$/m);
    expect(fragment.slice(fragment.indexOf(marker) + marker.length).trim()).toBe(
      migration.replace(/^-- manifest:.*\n\n/, "").trim(),
    );
  });

  it("measures expiry after the request lock and mirrors the active override", () => {
    const marker =
      "-- manifest: Evaluate Telegram satisfaction expiry after claim and satisfaction row locks so a lock wait cannot admit a late score.";
    const rpcStart = expiryMigration.indexOf(
      "create or replace function public.fn_telegram_satisfaction_claimed",
    );
    const rpcEnd = expiryMigration.indexOf(
      "revoke all on function public.fn_telegram_satisfaction_claimed",
      rpcStart,
    );
    const activeRpc = expiryMigration.slice(rpcStart, rpcEnd);
    const requestLock = activeRpc.indexOf(
      "for update;",
      activeRpc.indexOf("select * into v_request"),
    );
    const capturedAt = activeRpc.indexOf("v_received_at := clock_timestamp();");

    expect(requestLock).toBeGreaterThan(-1);
    expect(capturedAt).toBeGreaterThan(requestLock);
    expect(capturedAt).toBeLessThan(activeRpc.indexOf("v_request.expira_em < v_received_at"));
    expect(activeRpc).not.toMatch(/v_received_at timestamptz\s*:=/);

    const baselineStart = baseline.indexOf(marker);
    const anonScan = baseline.indexOf(
      "-- ---- VARREDURA anon: função nova nasce exposta em quem ATUALIZA (migration 0116) ----",
      baselineStart,
    );
    expect(anonScan).toBeGreaterThan(baselineStart);
    expect(baseline.indexOf(expiryMigration.trim(), baselineStart)).toBeGreaterThanOrEqual(
      baselineStart,
    );
    expect(baseline.indexOf(expiryMigration.trim(), baselineStart)).toBeLessThan(anonScan);
  });
});
