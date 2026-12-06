/**
 * Le os dados canônicos necessários para escolher o owner do inbound Telegram.
 * Este seam é somente de preparação: não grava, enfileira, envia nem transfere
 * a claim. O chamador precisa persistir o plano em RPC cercada antes de liberar
 * qualquer producer; replay deve usar o receipt e não chamar esta função.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { decidirElegibilidadeDaConversaViaSupabase } from "@/lib/ai/elegibilidade/consulta-supabase";
import { ttlDaAutorizacaoMs } from "@/lib/ai/elegibilidade/gate";
import { prepararAtendimentoDoMenu, type PreparacaoDoMenu } from "@/lib/atendimento/menu/atender";
import {
  carregarEAvaliarLoteMatchReplyTelegram,
  createSupabaseMatchReplyTelegramSnapshotSource,
  type MatchReplyTelegramEvaluatedBatch,
} from "@/lib/followup/telegram-match-reply-loader";
import {
  lerPoliticaDeRespostaDosFollowupsTelegram,
  type VersionedTelegramFollowupResponsePolicy,
} from "@/lib/followup/telegram-response-policy";

import {
  comporOwnerDaEntradaTelegram,
  type TelegramInboundIdentityEnvelope,
  type TelegramResponseOwnerPlan,
  type TelegramTerminalInboundGate,
} from "./telegram-response-owner";

export interface TelegramResponseOwnerPreparationPorts {
  carregarFollowups(
    scope: TelegramInboundIdentityEnvelope,
    clock: () => Date,
  ): Promise<MatchReplyTelegramEvaluatedBatch>;
  prepararMenu(
    input: {
      organizationId: string;
      conversationId: string;
      contactId: string;
      messageId: string;
      texto: string;
    },
    now: Date,
  ): Promise<PreparacaoDoMenu | null>;
  lerElegibilidade(
    organizationId: string,
    conversationId: string,
    now: Date,
  ): Promise<Awaited<ReturnType<typeof decidirElegibilidadeDaConversaViaSupabase>>>;
  lerPolitica(organizationId: string): Promise<VersionedTelegramFollowupResponsePolicy>;
}

export async function prepararOwnerDaEntradaTelegram(
  input: {
    scope: TelegramInboundIdentityEnvelope;
    terminal_gate: TelegramTerminalInboundGate | null;
    now: Date;
  },
  ports: TelegramResponseOwnerPreparationPorts,
): Promise<TelegramResponseOwnerPlan> {
  if (!Number.isFinite(input.now.getTime())) {
    throw new Error("telegram_response_owner_clock_invalid");
  }

  const clock = () => new Date(input.now.getTime());
  const followups = await ports.carregarFollowups(input.scope, clock);
  if (
    followups.inbound.organization_id !== input.scope.organization_id ||
    followups.inbound.contact_id !== input.scope.contact_id ||
    followups.inbound.conversation_id !== input.scope.conversation_id ||
    followups.inbound.channel_session_id !== input.scope.channel_session_id ||
    followups.inbound.message_id !== input.scope.message_id
  ) {
    throw new Error("telegram_response_owner_inbound_scope_invalid");
  }

  const [menuPreparation, eligibility, followupReply] = await Promise.all([
    ports.prepararMenu(
      {
        organizationId: input.scope.organization_id,
        conversationId: input.scope.conversation_id,
        contactId: input.scope.contact_id,
        messageId: input.scope.message_id,
        texto: followups.inbound.text,
      },
      input.now,
    ),
    ports.lerElegibilidade(input.scope.organization_id, input.scope.conversation_id, input.now),
    ports.lerPolitica(input.scope.organization_id),
  ]);

  if (!eligibility) throw new Error("telegram_response_owner_eligibility_unavailable");
  if (
    menuPreparation &&
    !menuPreparation.ok &&
    ["erro_de_leitura", "contato_nao_encontrado", "conversa_nao_encontrada"].includes(
      menuPreparation.resultado.motivo,
    )
  ) {
    throw new Error("telegram_response_owner_menu_gate_unavailable");
  }

  return comporOwnerDaEntradaTelegram({
    scope: input.scope,
    is_replay: false,
    terminal_gate: input.terminal_gate,
    menu_preparation: menuPreparation?.ok ? menuPreparation : null,
    ai_eligibility: {
      organization_id: input.scope.organization_id,
      contact_id: input.scope.contact_id,
      conversation_id: input.scope.conversation_id,
      channel_session_id: input.scope.channel_session_id,
      decision: eligibility,
    },
    followups,
    followup_reply: followupReply,
    followup_clock: clock,
  });
}

/** Adapter read-only usando as mesmas réguas de menu, IA e follow-up da produção. */
export function createSupabaseTelegramResponseOwnerPreparationPorts(
  admin: SupabaseClient,
): TelegramResponseOwnerPreparationPorts {
  const followupSource = createSupabaseMatchReplyTelegramSnapshotSource(admin);
  return {
    carregarFollowups(scope, clock) {
      return carregarEAvaliarLoteMatchReplyTelegram(followupSource, {
        organization_id: scope.organization_id,
        contact_id: scope.contact_id,
        inbound: {
          organization_id: scope.organization_id,
          contact_id: scope.contact_id,
          conversation_id: scope.conversation_id,
          channel_session_id: scope.channel_session_id,
          message_id: scope.message_id,
        },
        clock,
      });
    },
    async prepararMenu(input, now) {
      return prepararAtendimentoDoMenu(admin, input, { agora: now });
    },
    lerElegibilidade(organizationId, conversationId, now) {
      return decidirElegibilidadeDaConversaViaSupabase(admin, {
        organizationId,
        conversationId,
        agora: now,
        ttlMs: ttlDaAutorizacaoMs(process.env),
      });
    },
    async lerPolitica(organizationId) {
      const { data, error } = await admin
        .from("organizations")
        .select("settings")
        .eq("id", organizationId)
        .maybeSingle();
      if (error || !data) throw new Error("telegram_response_owner_policy_unavailable");
      return lerPoliticaDeRespostaDosFollowupsTelegram(data.settings);
    },
  };
}
