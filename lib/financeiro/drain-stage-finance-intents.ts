import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import { moveARecorrenciaNoFecho } from "./recorrencia-do-fecho";

type Intent = {
  id: string;
  claim_token: string;
  organization_id: string;
  lead_id: string;
  request_id: string;
  pipeline_id: string | null;
  destination_is_won: boolean;
  destination_is_lost: boolean;
  recurring_value_cents: number | string | null;
  recurring_months: number | null;
  lead_created_at: string | null;
  owner_user_id: string | null;
  service_origin: string;
};

export type StageFinanceIntentDrain = {
  claimed: number;
  completed: number;
  retrying: number;
  dead: number;
  claim_lost: number;
};

/** Consome intents em ordem por negócio; o SQL impede paralelismo/reordenação. */
export async function drainStageFinanceIntents(
  admin: SupabaseClient,
  limit = 10,
): Promise<StageFinanceIntentDrain> {
  const workerId = randomUUID();
  const { data, error } = await admin.rpc(
    "fn_claim_crm_lead_stage_finance_intents" as never,
    {
      p_worker_id: workerId,
      p_limit: limit,
    } as never,
  );
  if (error) throw new Error(`lead_stage_finance_claim_failed:${error.code ?? "unknown"}`);

  const intents = (Array.isArray(data) ? data : []) as Intent[];
  const result: StageFinanceIntentDrain = {
    claimed: intents.length,
    completed: 0,
    retrying: 0,
    dead: 0,
    claim_lost: 0,
  };

  for (const intent of intents) {
    const applied = await moveARecorrenciaNoFecho(
      {
        organizationId: intent.organization_id,
        leadId: intent.lead_id,
        pipelineId: intent.pipeline_id,
        etapa: { is_won: intent.destination_is_won, is_lost: intent.destination_is_lost },
        valorRecorrente: intent.recurring_value_cents,
        meses: intent.recurring_months,
        criadoEm: intent.lead_created_at,
        userId: intent.owner_user_id,
        origem: intent.service_origin,
        requestId: intent.request_id,
      },
      admin,
    );

    if (applied.ok) {
      const { data: finished, error: finishError } = await admin.rpc(
        "fn_finish_crm_lead_stage_finance_intent" as never,
        { p_intent_id: intent.id, p_claim_token: intent.claim_token } as never,
      );
      if (finishError)
        throw new Error(`lead_stage_finance_finish_failed:${finishError.code ?? "unknown"}`);
      if (finished === true) result.completed += 1;
      else result.claim_lost += 1;
      continue;
    }

    const { data: state, error: retryError } = await admin.rpc(
      "fn_retry_crm_lead_stage_finance_intent" as never,
      {
        p_intent_id: intent.id,
        p_claim_token: intent.claim_token,
        p_error: applied.error,
      } as never,
    );
    if (retryError)
      throw new Error(`lead_stage_finance_retry_failed:${retryError.code ?? "unknown"}`);
    if (state === "claim_lost") result.claim_lost += 1;
    else if (state === "dead") {
      result.dead += 1;
      logger.error("[lead-stage-finance-intents] intent esgotou tentativas", {
        intent_id: intent.id,
        lead_id: intent.lead_id,
        request_id: intent.request_id,
      });
    } else result.retrying += 1;
  }

  if (result.claimed > 0) logger.info("[lead-stage-finance-intents] drain concluído", result);
  return result;
}
