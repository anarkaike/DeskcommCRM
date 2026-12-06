import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20261206170000_9760_telegram_followup_batch_sequence_receipt.sql";
const migrationName = migrationPath.split("/").at(-1)!;
const migration = readFileSync(migrationPath, "utf8");
const baseline = readFileSync("supabase/baseline.sql", "utf8");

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
});
