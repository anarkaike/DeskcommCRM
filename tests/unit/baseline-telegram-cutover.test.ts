import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const baseline = readFileSync("supabase/baseline.sql", "utf8");
const managedTelegramMigration = readFileSync(
  "supabase/migrations/20261021072400_9703_telegram_inbox_runtime.sql",
  "utf8",
);

function statementContaining(marker: string): string {
  const markerIndex = baseline.indexOf(marker);
  if (markerIndex < 0) throw new Error(`baseline marker not found: ${marker}`);
  const statementStart = baseline.lastIndexOf("do $$", markerIndex);
  const statementEnd = baseline.indexOf("$$;", markerIndex);
  if (statementStart < 0 || statementEnd < markerIndex) {
    throw new Error(`baseline DO statement not found around: ${marker}`);
  }
  return baseline.slice(statementStart, statementEnd + 3);
}

describe("Telegram baseline cutover for managed sessions", () => {
  it("backfills managed bot IDs before the later official provider check", () => {
    const aliasColumn = managedTelegramMigration.indexOf(
      "add column if not exists telegram_bot_connection_id uuid",
    );
    const nativeColumn = managedTelegramMigration.indexOf(
      "add column if not exists telegram_bot_id text",
    );
    const mismatchPredicate = managedTelegramMigration.indexOf(
      "is distinct from c.telegram_bot_id",
    );
    const mismatchError = managedTelegramMigration.indexOf(
      "telegram_managed_session_identity_mismatch",
    );
    const backfill = managedTelegramMigration.indexOf("set telegram_bot_id = c.telegram_bot_id");
    const providerCheck = managedTelegramMigration.indexOf(
      "add constraint channel_sessions_provider_ref_check check (",
    );

    expect(aliasColumn).toBeGreaterThan(-1);
    expect(nativeColumn).toBeGreaterThan(aliasColumn);
    expect(mismatchPredicate).toBeGreaterThan(nativeColumn);
    expect(mismatchError).toBeGreaterThan(mismatchPredicate);
    expect(backfill).toBeGreaterThan(mismatchError);
    expect(providerCheck).toBeGreaterThan(backfill);
    expect(managedTelegramMigration.slice(providerCheck)).toMatch(
      /telegram_bot_id\s+is not null or telegram_bot_connection_id\s+is not null/,
    );
  });

  it("accepts native and managed session identities before the 9720 backfill", () => {
    const checkIndex = baseline.indexOf(
      "add constraint channel_sessions_provider_ref_check check (",
    );
    expect(checkIndex).toBeGreaterThan(-1);
    const checkEnd = baseline.indexOf("\n  );", checkIndex);
    const check = baseline.slice(checkIndex, checkEnd);
    // sonda-do-baseline: primeira-de-proposito — prova que a restrição já existe antes do backfill.
    const aliasColumn = baseline.indexOf("add column if not exists telegram_bot_connection_id");
    const backfill = baseline.indexOf("set telegram_bot_id = c.telegram_bot_id");

    expect(aliasColumn).toBeGreaterThan(-1);
    expect(aliasColumn).toBeLessThan(checkIndex);
    expect(check).toContain("phone_number is null");
    expect(check).toMatch(
      /telegram_bot_id\s+is not null or telegram_bot_connection_id\s+is not null/,
    );
    expect(backfill).toBeGreaterThan(checkIndex);
  });

  it("replaces the legacy extension FKs atomically in one baseline statement", () => {
    const block = statementContaining(
      "drop constraint if exists telegram_bot_bindings_connection_org_fk",
    );
    const legacy = [
      "telegram_bot_bindings_connection_org_fk",
      "telegram_webhook_updates_connection_org_fk",
      "telegram_case_pairing_challenges_connection_fk",
      "telegram_case_operators_connection_fk",
      "telegram_team_group_settings_connection_fk",
      "telegram_case_alert_deliveries_connection_fk",
      "telegram_case_interactions_connection_fk",
      "channel_sessions_telegram_connection_fk",
    ];
    const replacements = [
      "telegram_bot_bindings_session_alias_fk",
      "telegram_webhook_updates_session_alias_fk",
      "telegram_case_pairing_challenges_session_alias_fk",
      "telegram_case_operators_session_alias_fk",
      "telegram_team_group_settings_session_alias_fk",
      "telegram_case_alert_deliveries_session_alias_fk",
      "telegram_case_interactions_session_alias_fk",
    ];

    for (const name of legacy) expect(block).toContain(`drop constraint if exists ${name}`);
    for (const name of replacements) expect(block).toContain(`add constraint ${name}`);
  });

  it("replaces the webhook status check atomically during baseline update", () => {
    const block = statementContaining("drop constraint if exists webhook_events_log_status_check");
    expect(block).toContain("add constraint webhook_events_log_status_check");
    expect(block).toContain("'ignored'::text");
  });
});
