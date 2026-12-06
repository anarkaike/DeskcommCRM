import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20261204203000_9746_telegram_claim_fenced_followup_reactivity.sql";
const migration = readFileSync(migrationPath, "utf8");
const baseline = readFileSync("supabase/baseline.sql", "utf8");

describe("Telegram claim-fenced follow-up step", () => {
  const rpcStart = migration.indexOf(
    "create or replace function public.fn_telegram_followup_apply_step_claimed",
  );
  const rpcEnd = migration.indexOf(
    "revoke all on function public.fn_telegram_followup_apply_step_claimed",
  );
  const rpc = migration.slice(rpcStart, rpcEnd);

  it("validates the current claim and exact archive, message and origin receipt before any write", () => {
    expect(rpc).toMatch(
      /fn_event_log_assert_claim\(p_event_id, p_claim_token, p_organization_id\)/,
    );
    expect(rpc).toMatch(/event_type = 'channel\.update_received'[\s\S]*entity_id = p_archive_id/);
    expect(rpc).toMatch(/status = 'processed'[\s\S]*valid_signature is true/);
    expect(rpc).toMatch(
      /m\.id = p_message_id[\s\S]*m\.contact_id = p_contact_id[\s\S]*m\.external_id/,
    );
    expect(rpc).toMatch(
      /r\.event_id = p_event_id[\s\S]*r\.message_id = p_message_id[\s\S]*r\.outcome <> 'personal_contact'/,
    );
    expect(rpc).toMatch(
      /message_event\.entity_id = p_message_id[\s\S]*message_event\.payload ->> 'telegram_claimed_ingress_event_id' = p_event_id::text/,
    );
    expect(rpc.indexOf("fn_event_log_assert_claim")).toBeLessThan(
      rpc.indexOf("insert into public.followup_enrollment_events"),
    );
    expect(rpc).not.toMatch(/exception when others/);
  });

  it("serializes by contact, recognizes replay before CAS, and commits patch plus event atomically", () => {
    expect(rpc.indexOf("fn_service_lock(p_organization_id, p_contact_id)")).toBeLessThan(
      rpc.indexOf("for update;"),
    );
    expect(rpc.indexOf("select * into v_existing")).toBeLessThan(
      rpc.indexOf("v_enrollment.revision is distinct from p_revision"),
    );
    expect(rpc).toMatch(/return jsonb_build_object\('status', 'already_applied'/);
    expect(rpc).toMatch(/return jsonb_build_object\('status', 'stale'/);
    expect(rpc).toContain("public.fn_followup_apply_step(");
    expect(rpc).toMatch(/v_idempotency_key := 'telegram:' \|\| p_event_id::text/);
    expect(rpc).toMatch(/v_event_type not in \([\s\S]*'inbound_woke'[\s\S]*'handoff_resumed'/);
  });

  it("limits execution to service_role and mirrors the migration before the final anon sweep", () => {
    expect(migration).toMatch(
      /revoke all on function public\.fn_telegram_followup_apply_step_claimed\([\s\S]*from public, anon, authenticated, service_role/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_telegram_followup_apply_step_claimed\([\s\S]*to service_role/,
    );
    const marker =
      "-- manifest: Fence Telegram follow-up enrollment effects with the original webhook claim and source receipt.";
    const sweep = baseline.indexOf("-- ---- VARREDURA anon: função nova nasce exposta");
    expect(sweep).toBeGreaterThan(0);
    expect(baseline.slice(0, sweep)).toContain(marker);
    const start = baseline.indexOf(marker);
    const expected = migration.replace(/^-- manifest:.*\n\n/, "").trim();
    expect(start).toBeGreaterThanOrEqual(0);
    expect(baseline.indexOf(expected, start)).toBeGreaterThan(start);
    expect(baseline.indexOf(expected, start)).toBeLessThan(sweep);
    expect(migration).not.toMatch(/^begin;\s*$/m);
    expect(migration).not.toMatch(/^commit;\s*$/m);
  });
});
