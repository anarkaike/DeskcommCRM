import type { SupabaseClient } from "@supabase/supabase-js";
import type { ChannelProvider } from "../types";

/** Evento canônico produzido após autenticar e interpretar payload do canal. */
export interface InboundMessageEvent {
  organizationId: string;
  channel: ChannelProvider;
  channelSessionId: string;
  contactId: string;
  conversationId: string;
  externalId: string;
  /** Provider ID of the quoted message; resolved to a same-conversation CRM UUID on write. */
  replyToExternalId?: string | null;
  /** Bounded provider excerpt retained only if concurrent ingestion wins the race. */
  replyToPreview?: string | null;
  text: string | null;
  media?: {
    kind: "image" | "audio" | "document" | "video";
    reference: string;
    mime: string | null;
  };
  sentAt: string;
  contactName: string | null;
  origin: string;
  metadata: Record<string, unknown>;
  inboxOnly?: boolean;
}

/** Driver específico autentica, valida, resolve identidade e traduz o payload. */
export interface InboundChannelDriver {
  readonly provider: ChannelProvider;
  ingest(
    admin: SupabaseClient,
    input: {
      organizationId: string;
      channelSessionId: string;
      update: Record<string, unknown>;
    },
  ): Promise<"ingested" | "duplicate" | "ignored">;
}
