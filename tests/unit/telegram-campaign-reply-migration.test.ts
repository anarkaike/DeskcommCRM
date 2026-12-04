import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath =
  "supabase/migrations/20261204212619_9747_telegram_claim_fenced_campaign_reply.sql";
const migration = readFileSync(migrationPath, "utf8");
const baseline = readFileSync("supabase/baseline.sql", "utf8");
const marker =
  "-- manifest: Fences Telegram campaign-reply attribution and opt-out closure under the webhook claim, preserving the canonical campaign window and replay behavior.";

describe("Telegram claim-fenced campaign reply migration", () => {
  const rpcStart = migration.indexOf(
    "create or replace function public.fn_telegram_campaign_reply_claimed",
  );
  const rpcEnd = migration.indexOf(
    "revoke all on function public.fn_telegram_campaign_reply_claimed",
  );
  const rpc = migration.slice(rpcStart, rpcEnd);

  it("requires the active claim and exact Telegram archive, session, message, and child-event lineage", () => {
    expect(rpc).toMatch(
      /fn_event_log_assert_claim\(p_event_id, p_claim_token, p_organization_id\)/,
    );
    expect(rpc).toMatch(/event_type = 'channel\.update_received'[\s\S]*entity_id = p_archive_id/);
    expect(rpc).toMatch(/status = 'processed'[\s\S]*valid_signature is true/);
    expect(rpc).toMatch(
      /c\.channel = 'telegram'[\s\S]*m\.direction = 'inbound'[\s\S]*m\.body = v_archive_body/,
    );
    expect(rpc).toMatch(
      /m\.metadata ->> 'telegram_user_id'[\s\S]*m\.metadata ->> 'telegram_chat_id'/,
    );
    expect(rpc).toMatch(/m\.external_id = 'tg:' \|\| v_bot_id/);
    expect(rpc).toMatch(/telegram_claimed_ingress_event_id/);
  });

  it("preserves query-then-filter window semantics and atomically receipts reply plus opt-out", () => {
    expect(migration).toMatch(/fn_telegram_campaign_reply_window_hours/);
    expect(migration).toMatch(/v_number <> trunc\(v_number\)/);
    expect(rpc).toMatch(
      /select r\.id, r\.status, r\.sent_at, r\.replied_at[\s\S]*limit 10[\s\S]*for update/,
    );
    expect(rpc).toMatch(
      /c\.status in \('sent', 'delivered', 'read'\)[\s\S]*c\.sent_at <= v_received_at/,
    );
    expect(rpc).toMatch(/select c\.is_personal, c\.is_blocked[\s\S]*for update/);
    expect(rpc).toMatch(
      /status = 'opted_out'[\s\S]*'pending', 'queued', 'sending', 'sent', 'delivered', 'read', 'replied'/,
    );
    expect(rpc).toMatch(/insert into public\.telegram_campaign_reply_receipts/);
    expect(rpc).toMatch(
      /select r\.\*[\s\S]*from public\.telegram_campaign_reply_receipts[\s\S]*for share/,
    );
  });

  it("restricts execution and mirrors the full migration before the final anon scan", () => {
    expect(migration).toMatch(
      /revoke all on function public\.fn_telegram_campaign_reply_claimed\([\s\S]*from public, anon, authenticated/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_telegram_campaign_reply_claimed\([\s\S]*to service_role/,
    );
    expect(migration).toMatch(
      /alter table public\.telegram_campaign_reply_receipts enable row level security/,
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
