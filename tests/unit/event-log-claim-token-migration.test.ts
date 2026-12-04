import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath = "supabase/migrations/20261203120000_9731_event_log_claim_token.sql";
const migration = existsSync(migrationPath) ? readFileSync(migrationPath, "utf8") : "";
const baseline = readFileSync("supabase/baseline.sql", "utf8");

describe("event_log claim token rollout guard", () => {
  it("backfills active claims before enforcing the status/token invariant", () => {
    const addColumn = migration.lastIndexOf("add column if not exists claim_token uuid");
    const backfill = migration.indexOf("set claim_token = gen_random_uuid()");
    const processingFilter =
      /where status = 'processing'\s+and claim_token is null/.exec(migration)?.index ?? -1;
    const invariant = migration.lastIndexOf("event_log_processing_claim_token_check");

    expect(addColumn).toBeGreaterThan(-1);
    expect(backfill).toBeGreaterThan(addColumn);
    expect(processingFilter).toBeGreaterThan(backfill);
    expect(invariant).toBeGreaterThan(processingFilter);
    expect(migration.slice(invariant)).toMatch(
      /status\s*=\s*'processing'[\s\S]*claim_token\s+is\s+not\s+null[\s\S]*status\s*<>\s*'processing'[\s\S]*claim_token\s+is\s+null/,
    );
  });

  it("mirrors the claim invariant in the install baseline", () => {
    expect(baseline.includes("add column if not exists claim_token uuid")).toBe(true);
    expect(baseline.includes("event_log_processing_claim_token_check")).toBe(true);
    const invariantMatches =
      /status\s*=\s*'processing'[\s\S]*claim_token\s+is\s+not\s+null[\s\S]*status\s*<>\s*'processing'[\s\S]*claim_token\s+is\s+null/.test(
        baseline,
      );
    expect(invariantMatches).toBe(true);
  });

  it("keeps repeated baseline backfills compatible with an already-installed claim guard", () => {
    // sonda-do-baseline: primeira-de-proposito — garante que a coluna antecede o primeiro backfill que a usa.
    const claimColumn = baseline.indexOf("add column if not exists claim_token uuid");
    const googleBackfill = baseline.indexOf(
      "update public.event_log\n   set status = 'done',\n       claim_token = null,\n       updated_at = now(),\n       last_error = 'superseded: Google acompanha a revisão atual do compromisso'",
    );
    const routingBackfill = baseline.indexOf(
      "update public.event_log e\n   set status = 'done',\n       claim_token = null,",
    );
    const routingIndex = baseline.indexOf(
      "create unique index if not exists event_log_routing_active_unique",
    );
    const claimGuard = baseline.indexOf(
      "event_log_processing_claim_token_check",
      routingIndex,
    );
    const routingFunction = baseline.indexOf(
      "create or replace function public.fn_request_channel_routing",
    );

    expect(claimColumn).toBeGreaterThan(-1);
    expect(claimGuard).toBeGreaterThan(-1);
    expect(googleBackfill).toBeGreaterThan(-1);
    expect(routingBackfill).toBeGreaterThan(-1);
    expect(routingIndex).toBeGreaterThan(-1);
    expect(routingFunction).toBeGreaterThan(-1);
    expect(claimColumn).toBeLessThan(googleBackfill);
    expect(googleBackfill).toBeLessThan(routingBackfill);
    expect(routingBackfill).toBeLessThan(routingIndex);
    expect(routingIndex).toBeLessThan(routingFunction);
    expect(claimGuard).toBeGreaterThan(routingIndex);

    const googleStatement = baseline.slice(
      googleBackfill,
      baseline.indexOf(";", googleBackfill) + 1,
    );
    const routingStatement = baseline.slice(
      routingBackfill,
      baseline.indexOf(";", routingBackfill) + 1,
    );
    expect(googleStatement).toMatch(/set status\s*=\s*'done',\s*claim_token\s*=\s*null/);
    expect(googleStatement).toMatch(/status\s+in\s*\(\s*'pending'\s*,\s*'processing'\s*\)/);
    expect(routingStatement).toMatch(/set status\s*=\s*'done',\s*claim_token\s*=\s*null/);
    expect(routingStatement).toMatch(/r\.n\s*>\s*1/);
  });
});
