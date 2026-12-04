export type TelegramSessionForSelection = {
  id?: string;
  provider: string | null;
  status: string;
  telegram_bot_connection_id?: string | null;
};

export type TelegramCapabilityForSelection = {
  connection_id: string;
  capability: string;
};

/** Resolve managed Telegram selector grants against the core session state. */
export function telegramSessionsWithAiReplyEnabled(
  sessions: readonly TelegramSessionForSelection[],
  capabilities: readonly TelegramCapabilityForSelection[],
): Set<string> {
  const grantsByConnection = new Map<string, Set<string>>();
  for (const { connection_id, capability } of capabilities) {
    const grants = grantsByConnection.get(connection_id) ?? new Set<string>();
    grants.add(capability);
    grantsByConnection.set(connection_id, grants);
  }
  return new Set(
    sessions.flatMap((session) => {
      if (session.provider !== "telegram" || session.status !== "WORKING") return [];
      const sessionId = session.id ?? session.telegram_bot_connection_id;
      if (!sessionId) return [];
      // Read both identifiers during expand/cutover. New writes and return
      // values use the canonical session ID; old rows may still carry the alias.
      const keys = [sessionId, session.telegram_bot_connection_id].filter(
        (value): value is string => Boolean(value),
      );
      const grants = new Set(keys.flatMap((key) => [...(grantsByConnection.get(key) ?? [])]));
      return grants.has("receive_messages") && grants.has("ai_replies") ? [sessionId] : [];
    }),
  );
}
