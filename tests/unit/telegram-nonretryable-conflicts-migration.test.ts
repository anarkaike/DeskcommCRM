import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20261204180613_9743_telegram_claim_fenced_nonretryable_conflicts.sql";
const migration = readFileSync(migrationPath, "utf8");
const campaignReplyMigration = readFileSync(
  "supabase/migrations/20261204212619_9747_telegram_claim_fenced_campaign_reply.sql",
  "utf8",
);
const baseline = readFileSync("supabase/baseline.sql", "utf8");
const marker =
  "-- manifest: Use PT409 for stale Telegram claim/archive/plan conflicts so PostgREST does not retry the same immutable RPC arguments indefinitely; preserve local stale-demand recovery for both SQLSTATEs.";

describe("Telegram fenced stale conflicts migration", () => {
  it("keeps stale claims and plans out of PostgREST serialization retries", () => {
    expect(migration).toContain("fn_event_log_assert_claim");
    expect(migration).toContain("fn_telegram_opt_out_demands_claimed");
    expect(migration).toMatch(/event_log_claim_lost'[\s\S]*errcode = 'PT409'/);
    expect(migration).toMatch(/telegram_lead_plan_stale'[\s\S]*errcode = 'PT409'/);
    expect(migration).toMatch(/telegram_origin_click_ref_claim_lost'[\s\S]*errcode = 'PT409'/);
    expect(migration).not.toMatch(/using errcode\s*=\s*'40001'/i);
    expect(migration).toMatch(/exception when sqlstate '40001' or sqlstate 'PT409' then/);
    expect(campaignReplyMigration).toMatch(
      /telegram_campaign_reply_archive_not_processed'[\s\S]*errcode = 'PT409'/,
    );
    expect(campaignReplyMigration).not.toMatch(/using errcode\s*=\s*'40001'/i);
  });

  it("mirrors the complete forward migration before the final anon scan", () => {
    const start = baseline.indexOf(marker);
    const anonScan = baseline.indexOf(
      "-- ---- VARREDURA anon: função nova nasce exposta em quem ATUALIZA (migration 0116) ----",
      start,
    );
    expect(start).toBeGreaterThanOrEqual(0);
    expect(anonScan).toBeGreaterThan(start);
    expect(baseline.indexOf(migration.trim(), start)).toBeGreaterThanOrEqual(start);
    expect(baseline.indexOf(migration.trim(), start)).toBeLessThan(anonScan);
  });
});
