import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261204190000_9745_tag_telegram_claimed_message_events.sql",
  "utf8",
);
const baseline = readFileSync("supabase/baseline.sql", "utf8");

describe("source fence do follow-up Telegram", () => {
  it("marca a mensagem apenas quando há arquivo Telegram e claim ativo na mesma sessão", () => {
    expect(migration).toMatch(/after update of status on public\.webhook_events_log/);
    expect(migration).toMatch(/new\.provider is distinct from 'telegram'/);
    expect(migration).toMatch(/new\.status is distinct from 'processed'/);
    expect(migration).toMatch(/s\.provider = 'telegram'/);
    expect(migration).toMatch(/m\.created_at = new\.processed_at/);
    expect(migration).toMatch(/e\.status = 'processing'/);
    expect(migration).toMatch(/e\.claim_token is not null/);
    expect(migration).toMatch(/e\.entity_id = new\.id/);
    expect(migration).toMatch(/message_event\.entity_id = v_message_id/);
    expect(migration).toContain("telegram_claimed_ingress_event_id");
    expect(migration).toMatch(/if v_event_rows <> 1[\s\S]*telegram_message_received_event_missing/);
  });

  it("mantém migration e baseline idênticos antes da varredura final de anon", () => {
    const fragment = migration.trimEnd();
    const sweep = baseline.lastIndexOf("-- ---- VARREDURA anon: função nova nasce exposta");
    const finalDefinition = baseline.lastIndexOf(
      "create or replace function public.fn_tag_telegram_claimed_message_event",
    );
    expect(sweep).toBeGreaterThan(0);
    expect(baseline.slice(0, sweep)).toContain(fragment);
    expect(finalDefinition).toBeGreaterThan(0);
    expect(finalDefinition).toBeLessThan(sweep);
  });
});
