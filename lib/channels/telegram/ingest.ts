import type { SupabaseClient } from "@supabase/supabase-js";
import { persistirMensagemEntranteNaInbox } from "@/lib/channels/inbound/persistir-mensagem";
import type { InboundMessageEvent } from "@/lib/channels/inbound/types";
import { ARCHIVED_AT, queryTolerantToMissingArchived } from "@/lib/channels/archived";
import {
  readTelegramUpdate,
  telegramExternalId,
  telegramIdentity,
} from "@/lib/channels/bot/webhook";
import { handleTelegramHumanCaseUpdate } from "./human-cases";
import { handleTelegramGroupMembershipUpdate } from "./group-membership";
import { handleTelegramGroupCaseUpdate } from "./group-cases";
import { isManagedTelegramSession, telegramSessionReferenceKeys } from "./session";

type TelegramMessage = {
  message_id?: unknown;
  date?: unknown;
  text?: unknown;
  caption?: unknown;
  photo?: unknown;
  audio?: unknown;
  voice?: unknown;
  document?: unknown;
  video?: unknown;
  reply_to_message?: { message_id?: unknown; text?: unknown; caption?: unknown };
  chat?: { id?: unknown; type?: unknown; title?: unknown };
  from?: {
    id?: unknown;
    is_bot?: unknown;
    first_name?: unknown;
    last_name?: unknown;
    username?: unknown;
  };
};

export type TelegramIngestResult = "ingested" | "duplicate" | "ignored";

/** Routes every Telegram update through one session-aware message and extension pipeline. */
export async function ingestTelegramUpdate(
  admin: SupabaseClient,
  input: { organizationId: string; channelSessionId: string; update: Record<string, unknown> },
): Promise<TelegramIngestResult> {
  if (!Number.isSafeInteger(input.update.update_id) || Number(input.update.update_id) < 0) {
    throw new Error("telegram_update_id_invalid: expected a non-negative safe integer");
  }
  const sessionQuery = () =>
    admin
      .from("channel_sessions")
      .select("id, status, telegram_bot_id, telegram_bot_connection_id, metadata")
      .eq("organization_id", input.organizationId)
      .eq("id", input.channelSessionId);
  const { data: session, error: sessionError } = await queryTolerantToMissingArchived(
    () => sessionQuery().is(ARCHIVED_AT, null).maybeSingle(),
    () => sessionQuery().maybeSingle(),
  );
  if (sessionError)
    throw new Error(`telegram_session_lookup_failed: ${sessionError.code ?? "query_error"}`);
  if (!session || (session as { status?: string }).status !== "WORKING") return "ignored";
  const sessionRow = session as {
    id: string;
    status: string;
    telegram_bot_id?: string | null;
    telegram_bot_connection_id?: string | null;
    metadata?: unknown;
  };
  const botId = sessionRow.telegram_bot_id;
  const managed = isManagedTelegramSession(sessionRow);
  // Extension rows are keyed by the core session PK after migration 9727.
  const extensionSessionId = managed ? sessionRow.id : null;
  if (!botId) throw new Error("telegram_bot_identity_missing_on_session");

  // The session owns lifecycle; this ID addresses fork-specific extensions.
  // It is the legacy alias before cutover and the canonical session ID after it.
  if (extensionSessionId) {
    // Do not re-read the parallel legacy status here: activation, webhook
    // acceptance and ingest all gate on channel_sessions.status.
    const handledMembership = await handleTelegramGroupMembershipUpdate(admin, {
      organizationId: input.organizationId,
      connectionId: extensionSessionId,
      update: input.update,
    });
    const handledAsGroupCase =
      !handledMembership &&
      (await handleTelegramGroupCaseUpdate(admin, {
        organizationId: input.organizationId,
        connectionId: extensionSessionId,
        update: input.update,
      }));
    const handledAsHumanCase =
      !handledMembership &&
      !handledAsGroupCase &&
      (await handleTelegramHumanCaseUpdate(admin, {
        organizationId: input.organizationId,
        connectionId: extensionSessionId,
        update: input.update,
      }));
    if (handledMembership || handledAsGroupCase || handledAsHumanCase) return "ingested";
  } else {
    // Fail closed for native sessions: the official v1 accepts private text only.
    const native = readTelegramUpdate(input.update, botId);
    if (!native.ok) return "ignored";
  }

  const message = input.update.message as TelegramMessage | undefined;
  const from = message?.from;
  const chat = message?.chat;
  const group = chat?.type === "group" || chat?.type === "supergroup";
  const media = extrairMidiaTelegram(message);
  const text =
    typeof message?.text === "string"
      ? message.text
      : typeof message?.caption === "string"
        ? message.caption
        : null;
  if (
    !message ||
    !from ||
    !chat ||
    (chat.type !== "private" && !group) ||
    from.is_bot === true ||
    (!text?.trim() && !media) ||
    (typeof message.message_id !== "number" && typeof message.message_id !== "string") ||
    (typeof from.id !== "number" && typeof from.id !== "string") ||
    (typeof chat.id !== "number" && typeof chat.id !== "string")
  )
    return "ignored";

  let granted = new Set(["receive_messages", "ai_replies"]);
  if (extensionSessionId) {
    // Managed grants are explicit; native sessions use the shared core AI gate.
    const { data: inboxCapabilities, error: inboxCapabilitiesError } = await admin
      .from("telegram_bot_surface_capabilities")
      .select("capability")
      .eq("organization_id", input.organizationId)
      .in("connection_id", telegramSessionReferenceKeys(sessionRow))
      .eq("surface", "inbox")
      .in("capability", ["receive_messages", "ai_replies", "group_messages"]);
    if (inboxCapabilitiesError)
      throw new Error(
        `telegram_capability_lookup_failed: ${inboxCapabilitiesError.code ?? "query_error"}`,
      );
    granted = new Set(
      (inboxCapabilities ?? []).map((row: { capability: string }) => row.capability),
    );
    if (!granted.has("receive_messages")) return "ignored";
  }
  const aiRepliesEnabled = granted.has("ai_replies");

  const userId = String(from.id);
  const chatId = String(chat.id);
  const fullName = [from.first_name, from.last_name]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join(" ");
  if (group) {
    if (!granted.has("group_messages")) return "ignored";
    // Discovery is always disabled; preserve any manager's allowlist choice.
    const title = typeof chat.title === "string" ? chat.title.slice(0, 200) : null;
    const { error: discoveryError } = await admin.from("channel_session_groups").upsert(
      {
        organization_id: input.organizationId,
        channel_session_id: sessionRow.id,
        group_chat_id: chatId,
        subject: title,
        enabled: false,
      },
      { onConflict: "organization_id,channel_session_id,group_chat_id", ignoreDuplicates: true },
    );
    if (discoveryError) throw new Error("telegram_group_discovery_failed");
    const { data: allowlisted, error: allowlistError } = await admin
      .from("channel_session_groups")
      .select("id")
      .eq("organization_id", input.organizationId)
      .eq("channel_session_id", sessionRow.id)
      .eq("group_chat_id", chatId)
      .eq("enabled", true)
      .maybeSingle();
    if (allowlistError || !allowlisted) return "ignored";
  }
  const identity = group ? `telegram:group:${chatId}` : telegramIdentity(botId, userId);
  const { data: contactId, error: contactError } = await admin.rpc(
    "fn_upsert_telegram_contact" as never,
    {
      p_org: input.organizationId,
      p_identity: identity,
      p_display_name: group
        ? typeof chat.title === "string"
          ? chat.title
          : "Grupo Telegram"
        : fullName || (typeof from.username === "string" ? from.username : null),
    } as never,
  );
  if (contactError || !contactId) throw new Error("telegram_contact_upsert_failed");

  const { data: conversationId, error: conversationError } = await admin.rpc(
    "fn_upsert_telegram_conversation" as never,
    {
      p_org: input.organizationId,
      p_contact: contactId as string,
      p_session: sessionRow.id,
      p_provider_conversation_id: chatId,
      p_is_group: group,
      p_group_chat_id: group ? chatId : null,
    } as never,
  );
  if (conversationError || !conversationId) throw new Error("telegram_conversation_upsert_failed");

  const sentAt = new Date(
    (typeof message.date === "number" ? message.date : Math.floor(Date.now() / 1000)) * 1000,
  ).toISOString();
  const externalId = telegramExternalId(botId, chatId, String(message.message_id));
  const repliedToMessageId = telegramMessageId(message.reply_to_message?.message_id);
  const event: InboundMessageEvent = {
    organizationId: input.organizationId,
    channel: "telegram",
    channelSessionId: sessionRow.id,
    contactId: contactId as string,
    conversationId: conversationId as string,
    externalId,
    ...(repliedToMessageId
      ? { replyToExternalId: telegramExternalId(botId, chatId, repliedToMessageId) }
      : {}),
    ...(repliedToMessageId
      ? {
          replyToPreview:
            typeof message.reply_to_message?.text === "string"
              ? message.reply_to_message.text
              : typeof message.reply_to_message?.caption === "string"
                ? message.reply_to_message.caption
                : null,
        }
      : {}),
    text,
    ...(media ? { media } : {}),
    sentAt,
    contactName: group
      ? typeof chat.title === "string"
        ? chat.title
        : "Grupo Telegram"
      : fullName || null,
    origin: "telegram_webhook",
    metadata: {
      telegram_chat_id: chatId,
      telegram_user_id: userId,
      telegram_update_id: input.update.update_id,
      ...(group
        ? {
            group_sender: {
              name:
                fullName || (typeof from.username === "string" ? from.username : "Membro do grupo"),
              phone: null,
              lid: null,
            },
          }
        : {}),
    },
    inboxOnly: group || !aiRepliesEnabled,
  };
  return persistirMensagemEntranteNaInbox(admin, event);
}

function extrairMidiaTelegram(message: TelegramMessage | undefined): InboundMessageEvent["media"] {
  if (!message) return undefined;
  const photo = Array.isArray(message.photo)
    ? (message.photo.at(-1) as Record<string, unknown> | undefined)
    : undefined;
  const candidates: Array<{
    kind: "image" | "audio" | "document" | "video";
    value: unknown;
    fallbackMime: string;
  }> = [
    { kind: "image", value: photo, fallbackMime: "image/jpeg" },
    {
      kind: "audio",
      value: message.voice ?? message.audio,
      fallbackMime: message.voice ? "audio/ogg" : "audio/mpeg",
    },
    { kind: "video", value: message.video, fallbackMime: "video/mp4" },
    { kind: "document", value: message.document, fallbackMime: "application/octet-stream" },
  ];
  const selected = candidates.find(({ value }) => value && typeof value === "object");
  if (!selected) return undefined;
  const file = selected.value as Record<string, unknown>;
  if (typeof file.file_id !== "string" || !file.file_id) return undefined;
  return {
    kind: selected.kind,
    reference: `telegram-media:${file.file_id}`,
    mime: typeof file.mime_type === "string" ? file.mime_type : selected.fallbackMime,
  };
}

function telegramMessageId(value: unknown): string | null {
  if (typeof value === "number")
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  return typeof value === "string" && /^\d{1,20}$/.test(value) && !/^0+$/.test(value)
    ? value
    : null;
}
