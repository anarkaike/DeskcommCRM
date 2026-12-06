import { describe, expect, it, vi } from "vitest";

const effect = vi.hoisted(() => ({ apply: vi.fn() }));
vi.mock("./recorrencia-do-fecho", () => ({ moveARecorrenciaNoFecho: effect.apply }));

import { drainStageFinanceIntents } from "./drain-stage-finance-intents";

const first = {
  id: "10000000-0000-4000-8000-000000000001",
  claim_token: "20000000-0000-4000-8000-000000000001",
  organization_id: "30000000-0000-4000-8000-000000000001",
  lead_id: "40000000-0000-4000-8000-000000000001",
  request_id: "req-won",
  pipeline_id: null,
  destination_is_won: true,
  destination_is_lost: false,
  recurring_value_cents: "50000",
  recurring_months: 12,
  lead_created_at: "2026-03-05T00:00:00Z",
  owner_user_id: null,
  service_origin: "test",
};

function adminFake(intents: unknown[], retryState = "pending") {
  const calls: Array<[string, Record<string, unknown>]> = [];
  return {
    calls,
    client: {
      rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
        calls.push([name, args]);
        if (name === "fn_claim_crm_lead_stage_finance_intents")
          return { data: intents, error: null };
        if (name === "fn_finish_crm_lead_stage_finance_intent") return { data: true, error: null };
        if (name === "fn_retry_crm_lead_stage_finance_intent")
          return { data: retryState, error: null };
        return { data: null, error: { code: "unexpected_rpc" } };
      }),
    } as never,
  };
}

describe("drainStageFinanceIntents", () => {
  it("aplica resultados pelo cerco atual e retenta apenas falhas transitórias", async () => {
    const second = {
      ...first,
      id: "10000000-0000-4000-8000-000000000002",
      claim_token: "20000000-0000-4000-8000-000000000002",
      request_id: "req-lost",
      destination_is_won: false,
      destination_is_lost: true,
    };
    effect.apply.mockReset();
    effect.apply
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: "desativacao_da_recorrencia_falhou" });
    const fake = adminFake([first, second]);

    const result = await drainStageFinanceIntents(fake.client);

    expect(result).toEqual({ claimed: 2, completed: 1, retrying: 1, dead: 0, claim_lost: 0 });
    expect(effect.apply).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        organizationId: first.organization_id,
        etapa: { is_won: true, is_lost: false },
      }),
      fake.client,
    );
    expect(fake.calls.map(([name]) => name)).toEqual([
      "fn_claim_crm_lead_stage_finance_intents",
      "fn_finish_crm_lead_stage_finance_intent",
      "fn_retry_crm_lead_stage_finance_intent",
    ]);
    expect(fake.calls[2][1].p_error).toBe("desativacao_da_recorrencia_falhou");
  });

  it("não oculta falha no claim do PostgreSQL", async () => {
    const client = {
      rpc: vi.fn(async () => ({ data: null, error: { code: "08006" } })),
    } as never;
    await expect(drainStageFinanceIntents(client)).rejects.toThrow(
      "lead_stage_finance_claim_failed:08006",
    );
  });

  it("expõe intents que esgotaram tentativas", async () => {
    effect.apply
      .mockReset()
      .mockResolvedValueOnce({ ok: false, error: "financeiro_do_fecho_lancou" });
    const fake = adminFake([first], "dead");
    const result = await drainStageFinanceIntents(fake.client);
    expect(result).toMatchObject({ claimed: 1, completed: 0, retrying: 0, dead: 1 });
  });
});
