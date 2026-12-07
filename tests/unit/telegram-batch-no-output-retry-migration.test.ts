import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const migrationPath =
  'supabase/migrations/20261207010000_9766_telegram_batch_ai_no_output_retry.sql';
const migration = readFileSync(migrationPath, 'utf8');
const baseline = readFileSync('supabase/baseline.sql', 'utf8');

describe('retry fenced de IA sem saída no lote Telegram', () => {
  it('espelha a migration antes da varredura final de permissões', () => {
    const sweep = baseline.indexOf('-- ---- VARREDURA anon: função nova nasce exposta');
    expect(migration).toContain('-- manifest:');
    expect(migration).not.toMatch(/^begin;\s*$/m);
    expect(migration).not.toMatch(/^commit;\s*$/m);
    expect(sweep).toBeGreaterThan(0);
    expect(baseline.slice(0, sweep)).toContain(migration.trim());
  });

  it('exige claim vigente e só tenta novamente sem decrementar o orçamento', () => {
    expect(migration).toMatch(
      /fn_telegram_assert_followup_batch_job_claim\([\s\S]*?p_job_claim_acquired_at/,
    );
    expect(migration).toMatch(/status <> 'sending'[\s\S]*?claim_token is distinct from p_delivery_claim_token/);
    expect(migration).toMatch(/claimed_until <= v_now[\s\S]*?no_output_delivery_claim_lost/);
    expect(migration).toMatch(/v_job\.attempts >= v_job\.max_attempts[\s\S]*?fn_telegram_pause_followup_batch_no_send_for_job/);
    expect(migration).toMatch(/set status = 'pending'[\s\S]*?last_error_code = 'telegram_batch_ai_no_output'/);
    expect(migration).toMatch(/attempts = v_job\.attempts and attempts < max_attempts/);
    expect(migration).not.toMatch(/attempts\s*=\s*greatest\(attempts\s*-\s*1/);
    expect(migration).toContain("'reservations_preserved', true");
  });

  it('restringe a execução da RPC ao service_role', () => {
    expect(migration).toMatch(/revoke all on function[\s\S]*?from public, anon, authenticated, service_role/);
    expect(migration).toMatch(/grant execute on function[\s\S]*?to service_role/);
  });
});
