import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migrationPath = "supabase/migrations/20261203130000_9732_telegram_claim_fenced_ingest.sql";
const migration = existsSync(migrationPath) ? readFileSync(migrationPath, "utf8") : "";
const optOutMigrationPath =
  "supabase/migrations/20261203140000_9733_telegram_claim_fenced_opt_out.sql";
const optOutMigration = existsSync(optOutMigrationPath)
  ? readFileSync(optOutMigrationPath, "utf8")
  : "";
const optOutDemandMigrationPath =
  "supabase/migrations/20261203150000_9734_telegram_claim_fenced_opt_out_demands.sql";
const optOutDemandMigration = existsSync(optOutDemandMigrationPath)
  ? readFileSync(optOutDemandMigrationPath, "utf8")
  : "";
const optOutLeadMigrationPath =
  "supabase/migrations/20261203160001_9735_telegram_claim_fenced_opt_out_leads.sql";
const optOutLeadMigration = existsSync(optOutLeadMigrationPath)
  ? readFileSync(optOutLeadMigrationPath, "utf8")
  : "";
const prospectingRefusalMigrationPath =
  "supabase/migrations/20261204143900_9739_telegram_claim_fenced_prospecting_refusal.sql";
const prospectingRefusalMigration = existsSync(prospectingRefusalMigrationPath)
  ? readFileSync(prospectingRefusalMigrationPath, "utf8")
  : "";
const baseline = readFileSync("supabase/baseline.sql", "utf8");

describe("Telegram ingestion fenced by the event claim", () => {
  it("locks the tenant event and rejects stale, foreign, or null claims", () => {
    const helper = migration.slice(
      migration.indexOf("create or replace function public.fn_event_log_assert_claim"),
      migration.indexOf("create or replace function public.fn_telegram_ingest_claimed"),
    );

    expect(helper).toMatch(/organization_id\s*=\s*p_organization_id/);
    expect(helper).toMatch(/status\s*=\s*'processing'/);
    expect(helper).toMatch(/claim_token\s*=\s*p_claim_token/);
    expect(helper).toMatch(/for update/);
    expect(helper).toMatch(/if not found then[\s\S]*event_log_claim_lost[\s\S]*40001/);
    expect(migration).toMatch(
      /revoke all on function public\.fn_event_log_assert_claim\(uuid, uuid, uuid\)[\s\S]*?from public, anon, authenticated/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_event_log_assert_claim\(uuid, uuid, uuid\)[\s\S]*?to service_role/,
    );
  });

  it("commits archive, contact, conversation, message and DB triggers under one locked claim", () => {
    const core = migration.slice(
      migration.indexOf("create or replace function public.fn_telegram_ingest_claimed"),
      migration.indexOf("create or replace function public.fn_telegram_ignore_claimed"),
    );
    expect(core).toMatch(
      /fn_event_log_assert_claim\(\s*p_event_id,\s*p_claim_token,\s*p_organization_id\s*\)/,
    );
    expect(core).toMatch(/entity_id\s*=\s*p_archive_id/);
    expect(core).toMatch(/for update/);
    expect(core).toMatch(/raw_body::jsonb/);
    expect(core).toMatch(/chat.*type[\s\S]*private/);
    expect(core).toMatch(/p_text[\s\S]*distinct from[\s\S]*message.*text/);
    expect(core).toMatch(
      /p_display_name\s+is distinct from[\s\S]*first_name[\s\S]*last_name[\s\S]*username/,
    );
    expect(core).toMatch(/v_trim_chars\s+text/);
    expect(core).toMatch(/btrim\([^)]*v_trim_chars\)/);
    expect(core).toMatch(
      /nullif\(btrim\(v_archive_body #>> '\{message,text\}', v_trim_chars\), ''\) is null/,
    );
    expect(core).toContain("chr(160)");
    expect(core).toContain("chr(65279)");
    expect(core).toMatch(
      /status\s+in\s*\('received',\s*'processed'\)[\s\S]*valid_signature\s+is\s+true/,
    );
    expect(core).toMatch(/if v_archive_status\s*=\s*'processed'[\s\S]*status',\s*'duplicate'/);
    expect(core).toMatch(/telegram_processed_archive_message_missing_or_mismatched/);
    expect(core).toMatch(
      /if v_archive_status\s*=\s*'processed'[\s\S]*return jsonb_build_object[\s\S]*fn_upsert_telegram_contact/,
    );
    expect(core).toMatch(
      /channel_sessions[\s\S]*provider\s*=\s*'telegram'[\s\S]*archived_at\s+is\s+null/,
    );
    expect(core).toMatch(/telegram_bot_connections[\s\S]*status\s*=\s*'active'/);
    expect(core).toMatch(/fn_upsert_telegram_contact/);
    expect(core).toMatch(/fn_upsert_telegram_conversation/);
    expect(core).toMatch(/insert into public\.messages/);
    expect(core).toMatch(/fn_mark_conversation_message/);
    expect(core).toMatch(
      /set constraints\s+public\.messages_org_session_external_id_unique\s+immediate/,
    );
    expect(core).toMatch(/set status\s*=\s*'processed'[\s\S]*where id\s*=\s*p_archive_id/);
    expect(core).toMatch(/returns jsonb/);
    expect(migration).toMatch(
      /revoke all on function public\.fn_telegram_ingest_claimed\([\s\S]*\) from public, anon, authenticated/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_telegram_ingest_claimed\([\s\S]*\) to service_role/,
    );
  });

  it("does not claim to fence post-ingest effects or external dispatch yet", () => {
    const core = migration.slice(
      migration.indexOf("create or replace function public.fn_telegram_ingest_claimed"),
      migration.indexOf("create or replace function public.fn_telegram_ignore_claimed"),
    );

    expect(core).not.toMatch(/aplicarEfeitosPosEntrada|ai_agent\.dispatch_requested|outbound/i);
    expect(core).toMatch(/insert into public\.messages/);
    expect(core).toMatch(/fn_mark_conversation_message/);
    expect(core).toMatch(/update public\.webhook_events_log[\s\S]*status\s*=\s*'processed'/);
    expect(migration).toMatch(/fn_event_log_assert_claim[\s\S]*for update/);
    expect(core).not.toContain("ai_agent.dispatch_requested");
    expect(core).not.toContain("menu_de_atendimento");
    expect(core).not.toContain("ai_gate");
  });

  it("keeps message-triggered database effects inside the fenced message transaction", () => {
    const core = migration.slice(
      migration.indexOf("create or replace function public.fn_telegram_ingest_claimed"),
      migration.indexOf("create or replace function public.fn_telegram_ignore_claimed"),
    );
    const requiredTriggers = [
      'CREATE OR REPLACE TRIGGER "trg_messages_emit_event" AFTER INSERT ON "public"."messages"',
      "create trigger trg_demanda_abre_no_inbound",
      "create trigger trg_reply_inbound_revision",
      "create trigger trg_routing_nova_mensagem_do_cliente",
    ];

    expect(core).toMatch(
      /fn_event_log_assert_claim\([\s\S]*?\);[\s\S]*?insert into public\.messages/,
    );
    for (const trigger of requiredTriggers) expect(baseline).toContain(trigger);
  });

  it("installs the same fenced SQL API in the baseline", () => {
    expect(migration).not.toMatch(/^begin;\s*$/m);
    expect(migration).not.toMatch(/^commit;\s*$/m);
    const migrationFunctions = migration.slice(
      migration.indexOf("create or replace function public.fn_event_log_assert_claim"),
      migration.indexOf("notify pgrst, 'reload schema';"),
    );
    const baselineFunctions = baseline.slice(
      // sonda-do-baseline: primeira-de-proposito — compara o bloco desta migration antes dos overrides posteriores da 9743.
      baseline.indexOf("create or replace function public.fn_event_log_assert_claim"),
      baseline.indexOf(
        "-- manifest: Fences the first Telegram post-ingest write: STOP contact state and its audit commit under the active event claim, idempotently per event.",
      ),
    );

    expect(baseline).toContain("create or replace function public.fn_event_log_assert_claim");
    expect(baseline).toContain("create or replace function public.fn_telegram_ingest_claimed");
    expect(baseline).toContain("create or replace function public.fn_telegram_ignore_claimed");
    expect(baseline).toContain("event_log_claim_lost");
    expect(baseline).toMatch(
      /grant execute on function public\.fn_telegram_ingest_claimed\([\s\S]*?to service_role/,
    );
    expect(baselineFunctions).toContain(migrationFunctions);
  });

  it("fences contact block and audit together, scoped to the accepted Telegram message", () => {
    expect(optOutMigration).toContain(
      "create unique index if not exists api_audit_telegram_contact_blocked_event_unique",
    );
    const rpc = optOutMigration.slice(
      optOutMigration.indexOf("create or replace function public.fn_telegram_opt_out_claimed"),
      optOutMigration.indexOf("revoke all on function public.fn_telegram_opt_out_claimed"),
    );
    expect(rpc).toMatch(/fn_event_log_assert_claim\([\s\S]*?\);[\s\S]*?update public\.contacts/);
    expect(rpc).toMatch(/status\s*=\s*'processed'[\s\S]*valid_signature\s+is\s+true/);
    expect(rpc).toMatch(/organization_id\s*=\s*p_organization_id/);
    expect(rpc).toMatch(/channel_session_id\s*=\s*p_channel_session_id/);
    expect(rpc).toMatch(/direction\s*=\s*'inbound'[\s\S]*type\s*=\s*'text'/);
    expect(rpc).toMatch(/metadata\s*->>\s*'telegram_event_id'\s*=\s*p_event_id::text/);
    expect(rpc).toMatch(
      /on conflict\s*\(\s*organization_id,\s*resource_id,\s*\(metadata\s*->>\s*'telegram_event_id'\)\s*\)[\s\S]*?where action\s*=\s*'contact\.blocked'[\s\S]*?do nothing/,
    );
    expect(rpc).toMatch(/return jsonb_build_object\('status',\s*'already_applied'\)/);
    expect(optOutMigration).toMatch(
      /revoke all on function public\.fn_telegram_opt_out_claimed\([\s\S]*?from public, anon, authenticated/,
    );
    expect(optOutMigration).toMatch(
      /grant execute on function public\.fn_telegram_opt_out_claimed\([\s\S]*?to service_role/,
    );
    expect(optOutMigration).toContain("Lead and demand closures remain separate fenced effects.");
  });

  it("installs the exact 9733 SQL fragment in the baseline", () => {
    const marker =
      "create unique index if not exists api_audit_telegram_contact_blocked_event_unique";
    const start = baseline.indexOf(marker);
    const end =
      baseline.indexOf("notify pgrst, 'reload schema';", start) +
      "notify pgrst, 'reload schema';".length;
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(optOutMigration).not.toMatch(/^begin;\s*$/m);
    expect(optOutMigration).not.toMatch(/^commit;\s*$/m);
    const expectedSql = optOutMigration.replace(/^-- manifest:.*\n\n/, "").trim();
    expect(baseline.slice(start, end).trim()).toBe(expectedSql);
  });

  it("closes open STOP demands through the canonical state machine under the event claim", () => {
    const rpcStart = optOutDemandMigration.indexOf(
      "create or replace function public.fn_telegram_opt_out_demands_claimed",
    );
    const rpcEnd = optOutDemandMigration.indexOf(
      "revoke all on function public.fn_telegram_opt_out_demands_claimed",
    );
    const rpc = optOutDemandMigration.slice(rpcStart, rpcEnd);

    expect(rpcStart).toBeGreaterThanOrEqual(0);
    expect(rpc).toMatch(/fn_event_log_assert_claim\([\s\S]*?\);[\s\S]*?select e\.payload/);
    expect(rpc).toMatch(/status\s*=\s*'processed'[\s\S]*valid_signature\s+is\s+true/);
    expect(rpc).toMatch(/m\.body\s*=\s*v_archive_body #>> '\{message,text\}'/);
    expect(rpc).toMatch(/a\.metadata\s*->>\s*'telegram_event_id'\s*=\s*p_event_id::text/);
    expect(rpc).toMatch(/d\.contact_id\s*=\s*p_contact_id[\s\S]*d\.fechada_em\s+is\s+null/);
    expect(rpc).toMatch(/fn_demanda_encerrar\([\s\S]*?'encerrada_pelo_cliente'[\s\S]*?null\s*\)/);
    expect(rpc).toMatch(/exception when sqlstate '40001'/);
    expect(rpc).toMatch(/'status',\s*'retry'[\s\S]*'stale_count'/);
    expect(rpc).toMatch(/'actor_type',\s*'webhook_source'[\s\S]*'actor_id',\s*'canal-inbound'/);
    expect(optOutDemandMigration).toMatch(
      /revoke all on function public\.fn_telegram_opt_out_demands_claimed\([\s\S]*?from public, anon, authenticated/,
    );
    expect(optOutDemandMigration).toMatch(
      /grant execute on function public\.fn_telegram_opt_out_demands_claimed\([\s\S]*?to service_role/,
    );
    expect(rpc).not.toMatch(/update public\.crm_leads/);
  });

  it("installs the exact 9734 SQL fragment in the baseline", () => {
    const marker =
      "create unique index if not exists api_audit_telegram_demand_closed_event_unique";
    const start = baseline.indexOf(marker);
    const end =
      baseline.indexOf("notify pgrst, 'reload schema';", start) +
      "notify pgrst, 'reload schema';".length;
    expect(optOutDemandMigration).not.toMatch(/^begin;\s*$/m);
    expect(optOutDemandMigration).not.toMatch(/^commit;\s*$/m);
    const expectedSql = optOutDemandMigration.replace(/^-- manifest:.*\n\n/, "").trim();

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(baseline.slice(start, end).trim()).toBe(expectedSql);
  });

  it("fecha lead com plano canônico, CAS fenced e recibo recuperável", () => {
    const closeStart = optOutLeadMigration.indexOf(
      "create or replace function public.fn_telegram_opt_out_lead_claimed",
    );
    const effectsStart = optOutLeadMigration.indexOf(
      "create or replace function public.fn_telegram_opt_out_lead_effects_claimed",
    );
    const replayStart = optOutLeadMigration.indexOf(
      "create or replace function public.fn_telegram_opt_out_lead_closures_claimed",
    );
    const closeRpc = optOutLeadMigration.slice(closeStart, effectsStart);
    const effectsRpc = optOutLeadMigration.slice(effectsStart, replayStart);

    expect(closeStart).toBeGreaterThanOrEqual(0);
    expect(closeRpc).toMatch(/fn_event_log_assert_claim\([\s\S]*?\);/);
    expect(closeRpc).toMatch(/v_lead\.updated_at\s+is distinct from\s+p_expected_updated_at/);
    expect(closeRpc).toMatch(
      /update public\.crm_leads[\s\S]*?updated_at\s*=\s*p_expected_updated_at/,
    );
    expect(closeRpc).toMatch(/insert into public\.telegram_opt_out_lead_closures/);
    expect(optOutLeadMigration).toMatch(/unique \(organization_id, event_id, lead_id\)/);
    expect(effectsRpc).toMatch(/for update/);
    expect(effectsRpc).toMatch(/recurring_entries[\s\S]*?crm_lead_activities[\s\S]*?api_audit_log/);
    expect(effectsRpc).toMatch(/effects_completed\s*=\s*true/);
    expect(optOutLeadMigration).toMatch(
      /fn_telegram_opt_out_lead_closures_claimed[\s\S]*effects_completed is false/,
    );
  });

  it("espelha exatamente 9735 no baseline", () => {
    const marker = "create table if not exists public.telegram_opt_out_lead_closures";
    const start = baseline.indexOf(marker);
    const notify = "notify pgrst, 'reload schema';";
    const end = baseline.indexOf(notify, start) + notify.length;
    expect(optOutLeadMigration).not.toMatch(/^begin;\s*$/m);
    expect(optOutLeadMigration).not.toMatch(/^commit;\s*$/m);
    const expectedSql = optOutLeadMigration.replace(/^-- manifest:.*\n\n/, "").trim();

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(baseline.slice(start, end).trim()).toBe(expectedSql);
  });

  it("espelha 9739 sem wrappers, exige marcador string e publica o schema", () => {
    const marker = "-- ---- Recusa de prospecção Telegram (migration 9739) ----";
    const start = baseline.indexOf(marker);
    const nextTelegramSection = baseline.indexOf("-- ---- ", start + marker.length);
    const anonScan = baseline.indexOf("-- ---- VARREDURA anon:", start);
    const end =
      nextTelegramSection >= 0 && (anonScan < 0 || nextTelegramSection < anonScan)
        ? nextTelegramSection
        : anonScan;
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(prospectingRefusalMigration).not.toMatch(/^begin;\s*$/m);
    expect(prospectingRefusalMigration).not.toMatch(/^commit;\s*$/m);
    expect(prospectingRefusalMigration).toMatch(
      /jsonb_typeof\(c\.metadata -> 'prospecting_campaign_id'\) = 'string'/,
    );
    expect(prospectingRefusalMigration).toContain("notify pgrst, 'reload schema';");
    expect(baseline.slice(start + marker.length, end).trim()).toBe(
      prospectingRefusalMigration.replace(/^-- manifest:.*\n\n/, "").trim(),
    );
  });

  it("fecha updates Telegram sem interesse como ignored sob o mesmo claim", () => {
    const ignored = migration.slice(
      migration.indexOf("create or replace function public.fn_telegram_ignore_claimed"),
    );
    expect(ignored).toMatch(/fn_event_log_assert_claim/);
    expect(ignored).toMatch(/raw_body::jsonb/);
    expect(ignored).toMatch(/status\s+in\s*\('received',\s*'ignored'\)/);
    expect(ignored).toMatch(
      /v_archive_status\s*=\s*'ignored'[\s\S]*v_archive_error\s+is distinct from\s+v_reason/,
    );
    expect(ignored).toMatch(
      /return jsonb_build_object\('status',\s*'ignored',\s*'reason',\s*v_reason\)/,
    );
    expect(ignored).toMatch(/status\s*=\s*'ignored'/);
    expect(ignored).toMatch(/telegram_update_unsupported/);
    expect(ignored).toMatch(/v_trim_chars\s+text/);
    expect(ignored).toMatch(
      /nullif\(btrim\(v_archive_body #>> '\{message,text\}', v_trim_chars\), ''\) is not null/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_telegram_ignore_claimed\([\s\S]*?to service_role/,
    );
    expect(baseline).toContain("create or replace function public.fn_telegram_ignore_claimed");
  });
});
