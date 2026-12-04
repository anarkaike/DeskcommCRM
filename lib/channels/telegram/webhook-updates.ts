import type { ChannelConnectionGrant } from "../connection-types";

/** All update kinds currently understood by our Telegram ingress extensions. */
export const TELEGRAM_SUPPORTED_WEBHOOK_UPDATES = [
  "message",
  "callback_query",
  "chat_member",
  "my_chat_member",
] as const;

const KNOWN_CAPABILITIES = new Set([
  "inbox:receive_messages",
  "inbox:human_replies",
  "inbox:ai_replies",
  "inbox:group_messages",
  "team_alerts:send_alerts",
  "human_cases:read_cases",
  "human_cases:reply_to_cases",
]);

/**
 * Resolve Telegram's remote subscription from effective product grants. Unknown
 * future grants retain the full known set until their event contract is mapped.
 */
export function telegramWebhookUpdatesForGrants(
  grants: readonly ChannelConnectionGrant[] | undefined,
): string[] {
  // Callers outside the lifecycle may be legacy and lack the grant snapshot.
  // Preserve every supported flow instead of silently narrowing their webhook.
  if (!grants) return [...TELEGRAM_SUPPORTED_WEBHOOK_UPDATES];

  const granted = new Set(
    grants.flatMap((grant) =>
      grant.capabilities.map((capability) => `${grant.surface}:${capability}`),
    ),
  );
  if ([...granted].some((capability) => !KNOWN_CAPABILITIES.has(capability)))
    return [...TELEGRAM_SUPPORTED_WEBHOOK_UPDATES];

  const needsMessages =
    granted.has("inbox:receive_messages") ||
    granted.has("human_cases:read_cases") ||
    granted.has("human_cases:reply_to_cases");
  const needsCallbacks =
    granted.has("team_alerts:send_alerts") || granted.has("human_cases:reply_to_cases");
  const needsMembership =
    granted.has("inbox:group_messages") ||
    granted.has("team_alerts:send_alerts") ||
    granted.has("human_cases:read_cases") ||
    granted.has("human_cases:reply_to_cases");

  return TELEGRAM_SUPPORTED_WEBHOOK_UPDATES.filter(
    (update) =>
      (update === "message" && needsMessages) ||
      (update === "callback_query" && needsCallbacks) ||
      ((update === "chat_member" || update === "my_chat_member") && needsMembership),
  );
}
