import type { SupabaseClient } from "@supabase/supabase-js";

import { origemDoNegocioPeloCanal } from "@/lib/channels/origem-do-negocio";
import { garantirLeadDaConversa, type NascimentoDoLead } from "@/lib/leads/nascimento-do-lead";

export interface TelegramClaimedLeadInput {
  organizationId: string;
  contactId: string;
  conversationId: string;
  messageId: string;
  displayName: string | null;
  eventId: string;
  claimToken: string;
  archiveId: string;
  channelSessionId: string;
}

/**
 * Reutiliza a decisão canônica de funil/cliente/campanha, mas exige que a
 * escrita final do lead passe pelo RPC Telegram cercado pelo claim atual.
 * A origem claim-aware deve rodar antes para que o lead copie a atribuição
 * correta do contato.
 */
export function garantirLeadTelegramSobClaim(
  db: SupabaseClient,
  input: TelegramClaimedLeadInput,
): Promise<NascimentoDoLead> {
  return garantirLeadDaConversa(db, {
    organizationId: input.organizationId,
    contactId: input.contactId,
    conversationId: input.conversationId,
    messageId: input.messageId,
    nomeDoContato: input.displayName,
    origem: origemDoNegocioPeloCanal("telegram"),
    channelSessionId: input.channelSessionId,
    telegramClaim: {
      eventId: input.eventId,
      claimToken: input.claimToken,
      archiveId: input.archiveId,
      channelSessionId: input.channelSessionId,
    },
  });
}
