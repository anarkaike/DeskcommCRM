import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY,
  lerPoliticaDeRespostaDosFollowupsTelegram,
} from "@/lib/followup/telegram-response-policy";

const migration = readFileSync(
  "supabase/migrations/20261205193000_9752_telegram_followup_response_policy.sql",
  "utf8",
);
const baseline = readFileSync("supabase/baseline.sql", "utf8");

describe("política organizacional de respostas Telegram a vários follow-ups", () => {
  it("usa esclarecimento de ambiguidade como padrão seguro", () => {
    expect(lerPoliticaDeRespostaDosFollowupsTelegram({})).toEqual(
      DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY,
    );
  });

  it("aceita somente configuração versionada conhecida e ignora JSON inválido", () => {
    expect(
      lerPoliticaDeRespostaDosFollowupsTelegram({
        telegram: { followup_reply: { policy: "one_at_a_time", version: 4 } },
      }),
    ).toEqual({ policy: "one_at_a_time", version: 4 });
    expect(
      lerPoliticaDeRespostaDosFollowupsTelegram({
        telegram: { followup_reply: { policy: "invented", version: 4 } },
      }),
    ).toEqual(DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY);
    expect(
      lerPoliticaDeRespostaDosFollowupsTelegram({
        telegram: { followup_reply: { policy: "all_recognized", version: 0 } },
      }),
    ).toEqual(DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY);
  });

  it("faz merge atômico em organizations.settings e só incrementa versão ao mudar", () => {
    expect(migration).toContain("for update");
    expect(migration).toContain("jsonb_set(");
    expect(migration).toContain("v_current ->> 'policy' = p_policy");
    expect(migration).toContain("v_version := v_previous_version + 1");
    expect(migration).toContain("telegram_followup_response_policy_invalid");
    expect(migration).toMatch(
      /revoke all on function public\.fn_definir_politica_followup_telegram\(uuid, text\)[\s\S]*grant execute on function public\.fn_definir_politica_followup_telegram\(uuid, text\)[\s\S]*to service_role;/,
    );
  });

  it("espelha integralmente a migration no baseline antes da varredura final", () => {
    const sweep = baseline.indexOf("-- ---- VARREDURA anon: função nova nasce exposta");
    expect(sweep).toBeGreaterThan(0);
    expect(baseline.slice(0, sweep)).toContain(migration.trim());
  });
});
