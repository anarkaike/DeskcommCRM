import type { SupabaseClient } from "@supabase/supabase-js";

/** Wake Telegram ingress events held by the core while this session was paused. */
export async function releasePausedTelegramUpdates(
  admin: SupabaseClient,
  input: { organizationId: string; channelSessionId: string },
): Promise<{ error: { message: string } | null }> {
  const { error } = await admin
    .from("event_log")
    .update({ next_attempt_at: new Date().toISOString() })
    .eq("organization_id", input.organizationId)
    .eq("event_type", "channel.update_received")
    .eq("status", "pending")
    .eq("payload->>channel_session_id", input.channelSessionId)
    .like("last_error", "%telegram_bot_paused_waiting_for_reactivation%");
  return { error: error ? { message: error.message } : null };
}
