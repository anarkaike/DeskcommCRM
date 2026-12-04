import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20261203170000_9736_telegram_claim_fenced_prospecting_deferral.sql";
const migration = readFileSync(migrationPath, "utf8");
const baseline = readFileSync("supabase/baseline.sql", "utf8");

function fragmentoDoManifest(sql: string, marker: string): string {
  const markerIndex = sql.indexOf(marker);
  if (markerIndex < 0) return "";
  const bodyStart = sql.indexOf("\n", markerIndex) + 1;
  const nextMarker = sql.indexOf("\n-- manifest:", bodyStart);
  return sql.slice(bodyStart, nextMarker < 0 ? undefined : nextMarker).trim();
}

describe("Telegram prospecting deferral migration", () => {
  const rpc = migration.slice(
    migration.lastIndexOf("create or replace function public.fn_telegram_prospecting_defer_claimed"),
    migration.indexOf("revoke all on function public.fn_telegram_prospecting_defer_claimed"),
  );

  it("asserts and locks the live claim before validating or writing", () => {
    expect(rpc).toMatch(
      /fn_event_log_assert_claim\(p_event_id, p_claim_token, p_organization_id\)/,
    );
    expect(rpc).toMatch(/event_type = 'channel.update_received'[\s\S]*entity_id = p_archive_id/);
    expect(rpc).toMatch(/status = 'processed'[\s\S]*valid_signature is true/);
    expect(rpc).toMatch(/direction = 'inbound'[\s\S]*m\.body = v_body/);
  });

  it("returns the same task receipt on replay and scopes follow-up cancellation to prospecting", () => {
    expect(migration).toContain("primary key (organization_id, event_id)");
    expect(rpc).toMatch(
      /select \* into v_existing[\s\S]*return jsonb_build_object\('status', 'replayed'/,
    );
    expect(rpc.indexOf("return jsonb_build_object('status', 'replayed'")).toBeLessThan(
      rpc.indexOf("telegram_defer_assignee_invalid"),
    );
    expect(rpc).toMatch(
      /e\.conversation_id = p_conversation_id[\s\S]*jsonb_typeof\(c\.metadata->'prospecting_campaign_id'\) = 'string'[\s\S]*btrim\(c\.metadata->>'prospecting_campaign_id'\) <> ''/,
    );
    expect(rpc).not.toMatch(/metadata\s*\?\s*'prospecting_campaign_id'/);
    expect(rpc).toMatch(/on conflict \(enrollment_id, idempotency_key\)[\s\S]*do nothing/);
    expect(rpc).not.toMatch(/delete from public\.followup_/i);
  });

  it("commits task, audit, activity, cancellation, and receipt in one RPC", () => {
    for (const statement of [
      "insert into public.crm_tasks",
      "insert into public.api_audit_log",
      "insert into public.crm_lead_activities",
      "update public.followup_enrollments",
      "insert into public.followup_enrollment_events",
      "insert into public.telegram_prospecting_deferrals",
      "perform public.emit_event(",
    ])
      expect(rpc).toContain(statement);
    expect(rpc).toMatch(/crm_task\.created[\s\S]*to_user_id[\s\S]*p_organization_id/);
    expect(migration).toMatch(
      /revoke all on function public\.fn_telegram_prospecting_defer_claimed\([\s\S]*from public, anon, authenticated/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_telegram_prospecting_defer_claimed\([\s\S]*to service_role/,
    );
  });

  it("keeps the migration SQL in the baseline without transaction wrappers", () => {
    const marker =
      "-- manifest: Applies Telegram prospecting deferral (task, audit, lead activity, and prospecting follow-up cancellation) under one event claim.";
    const fragment = fragmentoDoManifest(baseline, marker);
    expect(baseline).toContain(marker);
    expect(fragment).toContain(
      "create or replace function public.fn_telegram_prospecting_defer_claimed",
    );
    expect(fragment).toContain("primary key (organization_id, event_id)");
    expect(fragment).not.toMatch(/^begin;\s*$/m);
    expect(fragment).not.toMatch(/^commit;\s*$/m);
    expect(migration).not.toMatch(/^begin;\s*$/m);
    expect(migration).not.toMatch(/^commit;\s*$/m);
    const migrationBody = fragmentoDoManifest(migration, marker).trim();
    expect(migrationBody).toBe(fragment);
  });
});
