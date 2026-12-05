export const TELEGRAM_FOLLOWUP_RESPONSE_POLICIES = [
  "all_recognized",
  "clarify_ambiguous",
  "one_at_a_time",
] as const;

export type TelegramFollowupResponsePolicy = (typeof TELEGRAM_FOLLOWUP_RESPONSE_POLICIES)[number];

export interface VersionedTelegramFollowupResponsePolicy {
  policy: TelegramFollowupResponsePolicy;
  version: number;
}

export const DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY: VersionedTelegramFollowupResponsePolicy = {
  policy: "clarify_ambiguous",
  version: 1,
};

export function lerPoliticaDeRespostaDosFollowupsTelegram(
  settings: unknown,
): VersionedTelegramFollowupResponsePolicy {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY;
  }
  const telegram = (settings as Record<string, unknown>).telegram;
  if (!telegram || typeof telegram !== "object" || Array.isArray(telegram)) {
    return DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY;
  }
  const saved = (telegram as Record<string, unknown>).followup_reply;
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
    return DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY;
  }
  const candidate = saved as Record<string, unknown>;
  if (
    !TELEGRAM_FOLLOWUP_RESPONSE_POLICIES.includes(
      candidate.policy as TelegramFollowupResponsePolicy,
    ) ||
    typeof candidate.version !== "number" ||
    !Number.isSafeInteger(candidate.version) ||
    candidate.version < 1
  ) {
    return DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY;
  }
  return { policy: candidate.policy as TelegramFollowupResponsePolicy, version: candidate.version };
}
