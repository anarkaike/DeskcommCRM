import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261205120959_9749_telegram_match_reply_decision_atomic.sql",
  "utf8",
);
const followupPayloadMigration = readFileSync(
  "supabase/migrations/20261205121000_9750_telegram_followup_intent_payload_contract.sql",
  "utf8",
);
const baseline = readFileSync("supabase/baseline.sql", "utf8");
const ownerPrecedenceMigration = readFileSync(
  "supabase/migrations/20261206014415_9757_telegram_followup_owner_precedence.sql",
  "utf8",
);
const rpcStart = migration.indexOf(
  "create or replace function public.fn_telegram_match_reply_decide_claimed",
);
const rpcEnd = migration.indexOf(
  "revoke all on function public.fn_telegram_match_reply_decide_claimed",
);
const rpc = migration.slice(rpcStart, rpcEnd);

describe("Telegram fenced match_reply decision persistence RPC", () => {
  it("mantém owner follow-up antes dos gates de humano/menu no SQL e no baseline", () => {
    expect(baseline).toContain(ownerPrecedenceMigration.trim());
    const match = ownerPrecedenceMigration.indexOf("p_decision_context ->> 'match_reply' = 'turn'");
    const human = ownerPrecedenceMigration.indexOf("p_decision_context ->> 'human_gate' = 'owns'");
    const menu = ownerPrecedenceMigration.indexOf("p_decision_context ->> 'menu_gate' = 'handled'");
    expect(match).toBeGreaterThan(-1);
    expect(match).toBeLessThan(human);
    expect(human).toBeLessThan(menu);
    expect(ownerPrecedenceMigration).toContain(
      "p_decision_context ->> 'menu_gate' is distinct from 'handled'",
    );
    expect(ownerPrecedenceMigration).toContain(
      "p_decision_context ->> 'human_gate' is distinct from 'owns'",
    );
  });

  it("keeps the migration and baseline byte-for-byte in sync", () => {
    expect(baseline).toContain(migration.trim());
    expect(baseline).toContain(followupPayloadMigration.trim());
  });

  it("defines a closed, two-UUID payload for the follow-up intent", () => {
    expect(followupPayloadMigration).toContain("begin;");
    expect(followupPayloadMigration).toContain(
      "lock table public.telegram_inbound_response_decisions in share row exclusive mode;",
    );
    expect(followupPayloadMigration).toContain(
      "intent_payload - 'followup_enrollment_id' - 'inbound_message_id' = '{}'::jsonb",
    );
    expect(followupPayloadMigration).toContain("followup_enrollment_id");
    expect(followupPayloadMigration).toContain("inbound_message_id");
    expect(followupPayloadMigration).toContain(
      "validate constraint telegram_inbound_response_followup_payload_check",
    );
    expect(followupPayloadMigration.trimEnd().endsWith("commit;")).toBe(true);
  });

  it("checks claim, exact source, service lock and enrollment lock in order", () => {
    const claim = rpc.indexOf("fn_event_log_assert_claim");
    const archive = rpc.indexOf("from public.webhook_events_log");
    const message = rpc.indexOf("select m.sent_at");
    const messageLock = rpc.indexOf("for update of m");
    const serviceLock = rpc.indexOf("fn_service_lock");
    const enrollmentLock = rpc.indexOf("for update", rpc.indexOf("select * into v_enrollment"));

    expect(claim).toBeGreaterThan(-1);
    expect(claim).toBeLessThan(archive);
    expect(archive).toBeLessThan(message);
    expect(message).toBeLessThan(messageLock);
    expect(messageLock).toBeLessThan(serviceLock);
    expect(message).toBeLessThan(serviceLock);
    expect(serviceLock).toBeLessThan(enrollmentLock);
    expect(rpc).toContain("v_message_sent_at < v_enrollment.updated_at");
    expect(rpc).toContain("m.conversation_id = p_conversation_id");
    expect(rpc).toMatch(/followup_flow_versions[\s\S]*n ->> 'type' = 'match_reply'/);
  });

  it("applies the fenced step before the owner intent and fails closed on partial replay", () => {
    const step = rpc.indexOf("fn_telegram_followup_apply_step_claimed");
    const decision = rpc.indexOf("fn_telegram_decide_inbound_claimed");

    expect(step).toBeGreaterThan(-1);
    expect(decision).toBeGreaterThan(step);
    expect(rpc).toContain("telegram_match_reply_partial_replay");
    expect(rpc).toContain("telegram_match_reply_step_incomplete");
    expect(rpc).toContain(
      "v_existing_decision.decision_context is distinct from p_decision_context",
    );
  });

  it("validates the caller-supplied follow-up decision envelope and its service-role ACL", () => {
    // This RPC validates source/state and persists an application decision atomically.
    // The canonical graph matcher and menu/human gates must be executed by its caller;
    // these sentinel fields are not proof that the response matched a configured branch.
    expect(rpc).toContain("p_decision_context ->> 'match_reply' is distinct from 'turn'");
    expect(rpc).toContain("p_decision_context ->> 'menu_gate' is distinct from 'not_handled'");
    expect(rpc).toContain("p_decision_context ->> 'human_gate' is distinct from 'not_pending'");
    expect(rpc).toContain("p_decision_context ->> 'response_eligible' is distinct from 'yes'");
    expect(rpc).toContain("p_intent #>> '{payload,followup_enrollment_id}'");
    expect(migration).toMatch(
      /revoke all on function public\.fn_telegram_match_reply_decide_claimed\([\s\S]*grant execute on function public\.fn_telegram_match_reply_decide_claimed\([\s\S]*to service_role;/,
    );
    expect(migration).toContain(") to service_role;");
  });
});
