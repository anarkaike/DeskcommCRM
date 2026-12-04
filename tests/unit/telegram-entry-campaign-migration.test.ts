import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20261204172000_9742_telegram_claim_fenced_entry_campaign.sql";
const migration = readFileSync(migrationPath, "utf8");
const baseline = readFileSync("supabase/baseline.sql", "utf8");
const marker =
  "-- manifest: Autoriza a IA por campanha de entrada e registra o agente da conversa sob o claim Telegram vigente, com receipt replay-safe.";

describe("Telegram claim-fenced entry campaign migration", () => {
  const rpcStart = migration.indexOf(
    "create or replace function public.fn_telegram_entry_campaign_claimed",
  );
  const rpcEnd = migration.indexOf(
    "revoke all on function public.fn_telegram_entry_campaign_claimed",
  );
  const rpc = migration.slice(rpcStart, rpcEnd);

  it("validates the current claim, archived Telegram text, and exact tenant/session/message scope", () => {
    expect(rpc).toMatch(
      /fn_event_log_assert_claim\(p_event_id, p_claim_token, p_organization_id\)/,
    );
    expect(rpc).toMatch(/event_type = 'channel\.update_received'[\s\S]*entity_id = p_archive_id/);
    expect(rpc).toMatch(/status = 'processed'[\s\S]*valid_signature is true/);
    expect(rpc).toMatch(
      /c\.channel = 'telegram'[\s\S]*m\.direction = 'inbound'[\s\S]*m\.body = v_body/,
    );
    expect(rpc).toMatch(
      /m\.metadata ->> 'telegram_user_id'[\s\S]*m\.metadata ->> 'telegram_chat_id'/,
    );
    expect(rpc).toMatch(/m\.external_id = 'tg:' \|\| v_bot_id[\s\S]*message_id/);
  });

  it("rechecks current campaign configuration and writes authorization, selected agent, and receipt atomically", () => {
    expect(rpc).toMatch(/campanhas_whatsapp/);
    expect(rpc).toMatch(
      /jsonb_array_elements\(v_campaigns\)[\s\S]*c\.ord <= 100[\s\S]*order by c\.ord/,
    );
    expect(rpc).toMatch(/normalize\(v_text, NFD\)[\s\S]*normalize\(v_match_value, NFD\)/);
    expect(rpc).toMatch(/f_telegram_campaign_utf16_length/);
    expect(rpc).toMatch(/c\.channel_session_id = p_channel_session_id/);
    expect(migration).toMatch(/notify pgrst, 'reload schema'/);
    expect(rpc).toMatch(/ai_authorized_at is null[\s\S]*ai_opt_out is false/);
    expect(rpc).toMatch(
      /select c\.is_personal, c\.ai_authorized_at, c\.ai_opt_out[\s\S]*for update/,
    );
    expect(rpc).toMatch(
      /if v_contact_is_personal is true then[\s\S]*v_outcome := 'personal_contact'/,
    );
    expect(rpc).toMatch(/campaign_entry_agent_id is null/);
    expect(rpc).toMatch(/insert into public\.telegram_entry_campaign_receipts/);
    expect(rpc.indexOf("fn_event_log_assert_claim")).toBeLessThan(
      rpc.indexOf("select * into v_existing"),
    );
  });

  it("restricts the RPC and mirrors the complete migration before the final anon scan", () => {
    expect(migration).toMatch(
      /outcome text not null check \(outcome in \([^)]*'personal_contact'[^)]*\)\)/,
    );
    expect(migration).toMatch(
      /revoke all on function public\.fn_telegram_entry_campaign_claimed\([\s\S]*from public, anon, authenticated/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_telegram_entry_campaign_claimed\([\s\S]*to service_role/,
    );
    const start = baseline.indexOf(marker);
    const anonEnd = baseline.indexOf(
      "-- ---- VARREDURA anon: função nova nasce exposta em quem ATUALIZA (migration 0116) ----",
      start,
    );
    const nextManifest = baseline.indexOf("-- manifest:", start + marker.length);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(anonEnd).toBeGreaterThan(start);
    const end = nextManifest >= 0 && nextManifest < anonEnd ? nextManifest : anonEnd;
    expect(baseline.slice(start, end).trim()).toBe(migration.trim());
  });
});
