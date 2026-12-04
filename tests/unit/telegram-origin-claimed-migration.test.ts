import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath = "supabase/migrations/20261204152611_9740_telegram_claim_fenced_origin.sql";
const migration = readFileSync(migrationPath, "utf8");
const baseline = readFileSync("supabase/baseline.sql", "utf8");
const marker =
  "-- manifest: Fences Telegram page-origin attribution, click transfer, and inferred-origin rollback under the active event claim.";

describe("Telegram claim-fenced page-origin migration", () => {
  const rpcStart = migration.indexOf(
    "create or replace function public.fn_telegram_origin_claimed",
  );
  const rpcEnd = migration.indexOf("revoke all on function public.fn_telegram_origin_claimed");
  const rpc = migration.slice(rpcStart, rpcEnd);

  it("validates the active claim, accepted archive, and exact tenant-scoped inbound message before receipt replay", () => {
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
    expect(rpc.indexOf("fn_event_log_assert_claim")).toBeLessThan(
      rpc.indexOf("select * into v_existing"),
    );
    expect(rpc.indexOf("telegram_origin_message_scope_mismatch")).toBeLessThan(
      rpc.indexOf("select * into v_existing"),
    );
  });

  it("preserves marker, reference, click-time inference, first-touch, and atomic inferred-origin reversal", () => {
    expect(rpc).toMatch(
      /select c\.is_personal, c\.created_at, c\.source, c\.source_metadata[\s\S]*for update/,
    );
    expect(rpc).toMatch(
      /if v_contact_is_personal is true then[\s\S]*'personal_contact'[\s\S]*insert into public\.telegram_origin_receipts/,
    );
    expect(rpc.indexOf("for update;\n  if not found then\n    raise exception 'telegram_origin_contact_mismatch'")).toBeLessThan(
      rpc.indexOf("select m.id into v_first_inbound_message"),
    );
    expect(rpc.indexOf("if v_contact_is_personal is true then")).toBeLessThan(
      rpc.indexOf("select m.id into v_first_inbound_message"),
    );
    expect(migration).toMatch(
      /outcome text not null check \(outcome in \([^)]*'personal_contact'[^)]*\)\)/,
    );
    expect(rpc).toMatch(/regexp_match\(v_text,[\s\S]*dk1:/);
    expect(rpc).toMatch(/length\(v_page_match\[1\]\) > 3400/);
    expect(rpc).not.toMatch(/\{1,3400\}/);
    expect(rpc).toMatch(/length\(v_value\) > 512/);
    expect(rpc).not.toMatch(/\{1,512\}/);
    expect(rpc).toMatch(/regexp_match\(v_text,[\s\S]*ref:/);
    expect(rpc).toMatch(/site_origin_by_click_time/);
    expect(rpc).toMatch(/limit 20/);
    expect(rpc).toMatch(
      /r\.created_at <= v_contact_created_at|v_candidate\.created_at <= v_contact_created_at/,
    );
    expect(rpc).toMatch(/order by m\.sent_at, m\.created_at, m\.id\s+limit 1/);
    expect(rpc).toMatch(/nullif\(regexp_replace\(coalesce\(v_session_phone, ''\)/);
    expect(rpc).toMatch(/if v_candidate_count > 0 then/);
    expect(rpc).not.toMatch(/v_candidate_count > 0 and v_utm <> '\{\}'::jsonb/);
    expect(rpc).toMatch(/if v_outcome = 'not_first_inbound' then[\s\S]*return jsonb_build_object/);
    expect(rpc).toMatch(/fn_estampar_atribuicao_de_anuncio/);
    expect(rpc).toMatch(/update public\.meta_ads_click_refs[\s\S]*matched_at = v_now/);
    expect(rpc).toMatch(
      /v_reverted_contact[\s\S]*update public\.contacts[\s\S]*update public\.crm_leads/,
    );
    expect(rpc).toMatch(/e\.key not like 'utm_%'[\s\S]*array_remove[\s\S]*'Site'/);
    expect(rpc).toMatch(/insert into public\.telegram_origin_receipts/);
  });

  it("restricts execution to service_role and mirrors the migration before the final anon scan", () => {
    expect(migration).toMatch(
      /revoke all on function public\.fn_telegram_origin_claimed\([\s\S]*from public, anon, authenticated/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_telegram_origin_claimed\([\s\S]*to service_role/,
    );
    const start = baseline.indexOf(marker);
    const anonEnd = baseline.indexOf(
      "-- ---- VARREDURA anon: função nova nasce exposta em quem ATUALIZA (migration 0116) ----",
      start,
    );
    const nextManifest = baseline.indexOf("-- manifest:", start + marker.length);
    const end = nextManifest >= 0 && nextManifest < anonEnd ? nextManifest : anonEnd;
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const fragment = baseline.slice(start, end);
    expect(fragment).not.toMatch(/^begin;\s*$/m);
    expect(fragment).not.toMatch(/^commit;\s*$/m);
    expect(migration).not.toMatch(/^begin;\s*$/m);
    expect(migration).not.toMatch(/^commit;\s*$/m);
    expect(fragment.trim()).toBe(migration.trim());
  });
});
