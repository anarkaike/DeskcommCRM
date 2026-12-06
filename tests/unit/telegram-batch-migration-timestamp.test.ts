import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20261206170000_9760_telegram_followup_batch_sequence_receipt.sql";
const migrationName = migrationPath.split("/").at(-1)!;
const migration = readFileSync(migrationPath, "utf8");
const baseline = readFileSync("supabase/baseline.sql", "utf8");
const deferMigrationPath =
  "supabase/migrations/20261206220000_9764_telegram_batch_delivery_defer.sql";
const deferMigrationName = deferMigrationPath.split("/").at(-1)!;
const deferMigration = readFileSync(deferMigrationPath, "utf8");

describe("identidade e baseline da migration de reserva batch Telegram", () => {
  it("mantém timestamp único e a ordem dependente após a migration oficial 9666", () => {
    const names = readdirSync("supabase/migrations").filter((name) => name.endsWith(".sql"));
    const timestamp = migrationName.split("_")[0]!;
    const sameTimestamp = names.filter((name) => name.startsWith(`${timestamp}_`));

    expect(timestamp).toBe("20261206170000");
    expect(timestamp).not.toBe("20261206160000");
    expect(sameTimestamp).toEqual([migrationName]);
    expect(timestamp < "20261206180000").toBe(true);
    expect(names).toContain("20261206160000_9666_fila_da_varredura_de_saude.sql");
    expect(names).toContain("20261206180000_9761_telegram_followup_batch_delivery_settlement.sql");
  });

  it("espelha o SQL integralmente no baseline antes da varredura anon", () => {
    const sweep = baseline.indexOf("-- ---- VARREDURA anon: função nova nasce exposta");
    expect(sweep).toBeGreaterThan(0);
    expect(baseline.slice(0, sweep)).toContain(migration.trim());
  });

  it("mantém a reprogramação fenced e idempotente no baseline", () => {
    const sqlBeforeNotify = deferMigration.slice(
      0,
      deferMigration.indexOf("notify pgrst, 'reload schema';"),
    ).trim();
    const functionAndGrants = sqlBeforeNotify.slice(
      sqlBeforeNotify.indexOf("create or replace function public.fn_telegram_defer_followup_batch_delivery_for_job"),
    );

    expect(deferMigrationName).toBe("20261206220000_9764_telegram_batch_delivery_defer.sql");
    expect(sqlBeforeNotify).not.toMatch(/^begin;\s*$/m);
    expect(sqlBeforeNotify).not.toMatch(/^commit;\s*$/m);
    expect(sqlBeforeNotify).toMatch(/fn_telegram_assert_followup_batch_job_claim\([\s\S]*?p_job_claim_acquired_at/);
    expect(sqlBeforeNotify).toMatch(/status = 'pending',[\s\S]*?locked_by = null, locked_at = null/);
    expect(sqlBeforeNotify).toMatch(/attempts = greatest\(attempts - 1, 0\)/);
    expect(sqlBeforeNotify).toMatch(/status = 'ambiguous'[\s\S]*telegram_delivery_lease_expired/);
    expect(sqlBeforeNotify).toMatch(/revoke all on function[\s\S]*from public, anon, authenticated, service_role/);
    expect(sqlBeforeNotify).toMatch(/grant execute on function[\s\S]*to service_role/);
    expect(baseline).toContain(functionAndGrants);
  });
});
