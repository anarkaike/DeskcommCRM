import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20261206230000_9765_telegram_batch_pause_known_no_send.sql";
const migration = readFileSync(migrationPath, "utf8");
const baseline = readFileSync("supabase/baseline.sql", "utf8");

describe("pausa terminal fenced de lote Telegram sem envio", () => {
  it("mantém migration forward-only espelhada no baseline", () => {
    const sweep = baseline.indexOf("-- ---- VARREDURA anon: função nova nasce exposta");

    expect(migration).toContain("-- manifest:");
    expect(migration).not.toMatch(/^begin;\s*$/m);
    expect(migration).not.toMatch(/^commit;\s*$/m);
    expect(sweep).toBeGreaterThan(0);
    expect(baseline.slice(0, sweep)).toContain(migration.trim());
  });

  it("só pausa ausência de saída conhecida, com fence e motivos fechados", () => {
    expect(migration).toMatch(
      /fn_telegram_assert_followup_batch_job_claim\([\s\S]*?p_job_claim_acquired_at/,
    );
    expect(migration).toContain("telegram_batch_ai_no_output");
    expect(migration).toContain("telegram_batch_before_send_veto");
    expect(migration).toContain("telegram_batch_permanent_send_guard");
    expect(migration).toMatch(
      /v_job\.attempts < v_job\.max_attempts[\s\S]*?pause_attempts_not_exhausted/,
    );
    expect(migration).toMatch(/status <> 'sending'[\s\S]*?p_delivery_claim_token is null[\s\S]*?claim_token is distinct from p_delivery_claim_token/);
    expect(migration).toMatch(/claimed_until <= v_now[\s\S]*?delivery_claim_lost/);
    expect(migration).toContain("pause_external_message_exists");
  });

  it("preserva reservas e registra dead-letter/aviso na mesma função", () => {
    expect(migration).toMatch(/set status = v_receipt_status[\s\S]*?last_error_code = p_reason/);
    expect(migration).toMatch(/Keep telegram_followup_batch_items\.released_at NULL/);
    expect(migration).toMatch(/set status = 'dead'[\s\S]*?locked_by = null, locked_at = null/);
    expect(migration).toMatch(
      /insert into public\.agent_inbox_items[\s\S]*?'job_dead'[\s\S]*?'job_queue'[\s\S]*?p_job_id/,
    );
    expect(migration).toMatch(/grant execute on function[\s\S]*?to service_role/);
    expect(migration).toMatch(/from public, anon, authenticated, service_role/);
  });
});
