import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const path = "supabase/migrations/20261205182044_9751_telegram_match_reply_batch_decision.sql";
const migration = readFileSync(path, "utf8");
const baseline = readFileSync("supabase/baseline.sql", "utf8");
const start = migration.indexOf(
  "create or replace function public.fn_telegram_match_reply_batch_decide_claimed",
);
const end = migration.indexOf(
  "revoke all on function public.fn_telegram_match_reply_batch_decide_claimed",
);
const rpc = migration.slice(start, end);

describe("Telegram fenced batch match_reply decision persistence", () => {
  it("keeps the full migration in baseline before the final anon sweep", () => {
    const sweep = baseline.indexOf("-- ---- VARREDURA anon: função nova nasce exposta");
    expect(sweep).toBeGreaterThan(0);
    expect(baseline.slice(0, sweep)).toContain(migration.trim());
  });

  it("preserves the legacy singleton intent and validates exact sorted batch payloads", () => {
    expect(migration).toContain("fn_telegram_followup_payload_contract_ok");
    expect(migration).toContain("p_payload - 'followup_enrollment_id' - 'inbound_message_id'");
    expect(migration).toContain(
      "'followup_enrollment_ids', 'inbound_message_id', 'response_policy'",
    );
    expect(migration).toContain(
      "jsonb_typeof(p_payload -> 'policy_version') is distinct from 'number'",
    );
    expect(migration).toContain("v_id <= v_previous");
    expect(migration).toContain("if v_id is null");
    expect(migration).toContain(
      "grant execute on function public.fn_telegram_followup_payload_contract_ok(jsonb)",
    );
  });

  it("checks claim, Telegram receipt and exact message before sorted service/enrollment locks", () => {
    const claim = rpc.indexOf("fn_event_log_assert_claim");
    const archive = rpc.indexOf("from public.webhook_events_log");
    const message = rpc.indexOf("select m.sent_at");
    const receipt = rpc.indexOf("telegram_origin_receipts");
    const serviceLock = rpc.indexOf("fn_service_lock");
    const enrollmentLock = rpc.indexOf("for update", rpc.indexOf("select * into v_enrollment"));
    expect(claim).toBeGreaterThan(-1);
    expect(claim).toBeLessThan(archive);
    expect(archive).toBeLessThan(message);
    expect(message).toBeLessThan(receipt);
    expect(receipt).toBeLessThan(serviceLock);
    expect(serviceLock).toBeLessThan(enrollmentLock);
    expect(rpc).toContain("m.external_id = 'tg:' || s.telegram_bot_id");
    expect(rpc).toContain("v_message_sent_at < v_enrollment.updated_at");
    expect(rpc).toContain("n ->> 'type' = 'match_reply'");
  });

  it("prevalidates the whole batch, rejects partial replay and writes one intent", () => {
    const prevalidate = rpc.indexOf("-- Prevalidate the complete current set");
    const apply = rpc.indexOf("public.fn_followup_apply_step(");
    const decision = rpc.lastIndexOf("public.fn_telegram_decide_inbound_claimed(");
    expect(prevalidate).toBeGreaterThan(-1);
    expect(prevalidate).toBeLessThan(apply);
    expect(apply).toBeLessThan(decision);
    expect(rpc).toContain("telegram_match_reply_batch_partial_replay");
    expect(rpc).toContain("telegram_match_reply_batch_replay_conflict");
    expect(rpc).toContain("telegram_match_reply_batch_ids_unsorted_or_duplicate");
    expect(rpc).toContain("v_total_event_count <> v_existing_step_count");
  });

  it("saves only configured inbound replies in the same transaction without copying PII to events", () => {
    expect(rpc).toContain("telegram_match_reply_batch_saved_reply_target_mismatch");
    expect(rpc).toContain("telegram_match_reply_batch_saved_reply_value_mismatch");
    expect(rpc).toContain("v_item -> 'saved_reply'");
    expect(rpc).toContain("Keep PII out of the event");
    expect(rpc).toContain("public.fn_followup_apply_step(");
    expect(rpc).toContain("update public.contacts");
    expect(rpc).toContain("update public.crm_leads");
  });
});
