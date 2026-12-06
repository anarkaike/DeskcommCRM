import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261206101600_9759_telegram_followup_clarification_reservation.sql",
  "utf8",
);
const baseline = readFileSync("supabase/baseline.sql", "utf8");

describe("reserva das clarificações Telegram", () => {
  it("só deixa o cron reclamar candidatos sem reserva ativa, nas duas seleções", () => {
    const claimStart = migration.indexOf(
      "create or replace function public.fn_claim_due_followup_enrollments",
    );
    const claimEnd = migration.indexOf(
      "revoke execute on function public.fn_claim_due_followup_enrollments",
      claimStart,
    );
    const claim = migration.slice(claimStart, claimEnd);
    expect(claim).toMatch(/c\.status = 'pending' and c\.expires_at > now\(\)/);
    expect(claim.match(/\b(?:f|d)\.id = any\(c\.candidate_enrollment_ids\)/g)).toHaveLength(2);
    expect(claim).toContain("or c.status = 'resolved'");
    expect(claim).toContain("for update skip locked");
    expect(claim).toContain("and (e.claimed_until is null or e.claimed_until < now())");
  });

  it("serializa a abertura contra lease ativo e expira pergunta velha antes de reabrir", () => {
    expect(migration).toMatch(
      /before insert on public\.telegram_followup_clarifications[\s\S]*fn_telegram_guard_clarification_candidate_lease/,
    );
    expect(migration).toMatch(/claimed_until > clock_timestamp\(\)/);
    expect(migration).toMatch(
      /fn_telegram_open_followup_clarification_reserved[\s\S]*fn_event_log_assert_claim[\s\S]*set status = 'expired'[\s\S]*expires_at <= clock_timestamp\(\)[\s\S]*fn_telegram_open_followup_clarification_claimed/,
    );
    expect(migration).toMatch(
      /revoke all on function public\.fn_telegram_open_followup_clarification_claimed[\s\S]*from service_role/,
    );
    expect(migration).toContain("'applied'");
    expect(migration).toContain("status in ('pending', 'resolved')");
  });

  it("espelha a migration antes da varredura anon final", () => {
    const sweep = baseline.indexOf("-- ---- VARREDURA anon: função nova nasce exposta");
    expect(sweep).toBeGreaterThan(0);
    const expected = migration.replace(/^-- manifest:.*\n\n/, "").trim();
    const start = baseline.indexOf(expected);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(start).toBeLessThan(sweep);
  });
});
