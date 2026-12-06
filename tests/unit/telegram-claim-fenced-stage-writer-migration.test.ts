import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261205224718_9755_telegram_claim_fenced_followup_stage_move.sql",
  "utf8",
);
const migration9756 = readFileSync(
  "supabase/migrations/20261206012200_9756_telegram_followup_loss_stage_rejection_receipt.sql",
  "utf8",
);
const baseline = readFileSync("supabase/baseline.sql", "utf8");
const handler = readFileSync("app/api/v1/leads/_handler.ts", "utf8");
const reactivity = readFileSync("lib/followup/reactivity.ts", "utf8");

describe("9755 — writer transacional compartilhado de etapa", () => {
  it("segue o contrato de migration e recarrega o catálogo PostgREST", () => {
    expect(migration).not.toMatch(/^begin;\s*$/m);
    expect(migration).not.toMatch(/^commit;\s*$/m);
    expect(migration).toContain("notify pgrst, 'reload schema';");
  });

  it("mantém o helper interno fechado e grava o pacote comum em uma chamada", () => {
    const coreStart = migration.indexOf(
      "create or replace function public.fn_crm_lead_stage_transition_write",
    );
    const coreEnd = migration.indexOf(
      "revoke all on function public.fn_crm_lead_stage_transition_write",
      coreStart,
    );
    const core = migration.slice(coreStart, coreEnd);
    expect(coreStart).toBeGreaterThanOrEqual(0);
    expect(core).toMatch(/security invoker/);
    expect(core).toMatch(/p_expected_updated_at/);
    expect(core).toMatch(
      /fn_event_log_assert_claim\(p_event_id, p_claim_token, p_organization_id\)/,
    );
    expect(core).toMatch(/update public\.crm_leads[\s\S]*returning \* into v_lead/);
    expect(core).toContain("public.emit_event(");
    expect(core).toContain("insert into public.crm_lead_activities");
    expect(core).toContain("coalesce(p_activity -> 'metadata', '{}'::jsonb)");
    expect(migration).toMatch(
      /revoke all on function public\.fn_crm_lead_stage_transition_write\([\s\S]*?from public, anon, authenticated/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.fn_crm_lead_stage_transition_write\([\s\S]*?to service_role/,
    );
  });

  it("faz o fluxo genérico e o wrapper Telegram chamarem o mesmo writer", () => {
    const wrapperStart = migration.indexOf(
      "create or replace function public.fn_telegram_followup_move_stage_claimed",
    );
    const wrapperEnd = migration.indexOf(
      "revoke all on function public.fn_telegram_followup_move_stage_claimed",
      wrapperStart,
    );
    const wrapper = migration.slice(wrapperStart, wrapperEnd);
    expect(wrapper).toContain("public.fn_crm_lead_stage_transition_write(");
    expect(wrapper).toContain("insert into public.followup_enrollment_events");
    expect(wrapper).toContain(
      "perform public.fn_event_log_assert_claim(p_event_id, p_claim_token, p_organization_id)",
    );
    expect(handler).toContain('"fn_crm_lead_stage_transition_write" as never');
    expect(handler).not.toMatch(
      /\.from\("crm_leads"\)\s*\.update\([\s\S]{0,500}stage_id: input\.to_stage_id/,
    );
    expect(reactivity).toContain('"fn_telegram_followup_move_stage_claimed" as never');
    expect(reactivity).toMatch(
      /if \(input\.claim\)[\s\S]*p_claim_token: input\.claim\.claim_token/,
    );
    expect(reactivity).not.toContain("telegram_followup_stage_move_not_fenced");
  });

  it("persiste efeito financeiro terminal no writer e limita o consumer ao service role", () => {
    const coreStart = migration.indexOf(
      "create or replace function public.fn_crm_lead_stage_transition_write",
    );
    const coreEnd = migration.indexOf(
      "revoke all on function public.fn_crm_lead_stage_transition_write",
      coreStart,
    );
    const core = migration.slice(coreStart, coreEnd);
    expect(migration).toContain("create table if not exists public.crm_lead_stage_finance_intents");
    expect(core).toMatch(/insert into public\.crm_lead_stage_finance_intents[\s\S]*v_to\.is_won/);
    expect(migration).toMatch(/older\.status in \('pending', 'running'\)/);
    expect(migration).toContain("for update of i skip locked");
    expect(migration).toMatch(
      /crm_lead_stage_finance_intents[\s\S]*?from public, anon, authenticated/,
    );
    expect(migration).toMatch(/fn_claim_crm_lead_stage_finance_intents\([\s\S]*?to service_role/);
    expect(migration).toMatch(/fn_retry_crm_lead_stage_finance_intent\([\s\S]*?to service_role/);
  });

  it("drena a intent no cron já existente e pelo handler sem sair do cerco comum", () => {
    const cron = readFileSync("app/api/v1/cron/followup-flow-worker/route.ts", "utf8");
    const processor = readFileSync("lib/financeiro/drain-stage-finance-intents.ts", "utf8");
    expect(handler).toContain("drainStageFinanceIntents(createAdminClient(), 10)");
    expect(cron).toContain("drainStageFinanceIntents(admin, 10)");
    expect(processor).toContain("moveARecorrenciaNoFecho(");
    expect(processor).toContain("fn_finish_crm_lead_stage_finance_intent");
    expect(processor).toContain("fn_retry_crm_lead_stage_finance_intent");
  });

  it("instala no baseline exatamente o fragmento da migration", () => {
    const sweep = baseline.indexOf("-- ---- VARREDURA anon: função nova nasce exposta");
    expect(sweep).toBeGreaterThan(0);
    expect(baseline.indexOf(migration.trim())).toBeGreaterThanOrEqual(0);
    expect(baseline.indexOf(migration.trim())).toBeLessThan(sweep);
  });
});

describe("9756 — recusa claim-aware da etapa de perda sem motivo", () => {
  it("mantém a migration forward-only e espelhada antes da varredura anon", () => {
    expect(migration9756).not.toMatch(/^begin;\s*$/m);
    expect(migration9756).not.toMatch(/^commit;\s*$/m);
    expect(migration9756).toContain("notify pgrst, 'reload schema';");
    const sweep = baseline.indexOf("-- ---- VARREDURA anon: função nova nasce exposta");
    expect(baseline.indexOf(migration9756.trim())).toBeGreaterThanOrEqual(0);
    expect(baseline.indexOf(migration9756.trim())).toBeLessThan(sweep);
  });

  it("grava recusa terminal e replay sem lançar erro retryable", () => {
    expect(migration9756).toContain("'motivo', 'lost_reason_required'");
    expect(migration9756).toContain("p_idempotency_key || ':falha'");
    expect(migration9756).toContain(
      "jsonb_build_object('status', 'rejected', 'reason', 'lost_reason_required')",
    );
    expect(migration9756).not.toContain(
      "raise exception 'lost_reason_required' using errcode = '23514'",
    );
  });
});
