import type { ChannelConnectionDriver, ChannelConnectionHealth } from "../connection-types";
import {
  deleteTelegramWebhook,
  getTelegramWebhookInfo,
  setTelegramWebhook,
  validateTelegramBotToken,
} from "./bot-api";
import { createAdminClient } from "@/lib/supabase/admin";
import { decryptWebhookSecret } from "@/lib/webhooks/secrets";
import { basePublicaDoWebhookTelegram } from "@/lib/webhooks/url-publica";
import { telegramWebhookUpdatesForGrants } from "./webhook-updates";

type TelegramSession = {
  telegram_bot_id: string | null;
  telegram_token_encrypted: string | null;
  webhook_path_token: string | null;
  webhook_secret_encrypted: string | null;
  status: string;
};

async function carregarSessaoTelegram(
  organizationId: string,
  sessionId: string,
): Promise<TelegramSession | null> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("channel_sessions")
    .select(
      "telegram_bot_id, telegram_token_encrypted, webhook_path_token, webhook_secret_encrypted, status",
    )
    .eq("organization_id", organizationId)
    .eq("id", sessionId)
    .eq("provider", "telegram")
    .is("archived_at", null)
    .maybeSingle();
  if (error || !data) return null;
  return data as TelegramSession;
}

async function tokenDaSessao(session: TelegramSession): Promise<string | null> {
  if (!session.telegram_token_encrypted) return null;
  return decryptWebhookSecret(createAdminClient(), session.telegram_token_encrypted);
}

function safeWebhookDeliveryErrorCode(message: string | null): string | null {
  if (!message) return null;
  const normalized = message.toLowerCase();
  if (
    normalized.includes("certificate") ||
    normalized.includes("tls") ||
    normalized.includes("ssl")
  )
    return "tls_error";
  if (normalized.includes("timeout") || normalized.includes("timed out")) return "timeout";
  if (normalized.includes("resolve") || normalized.includes("dns")) return "dns_error";
  if (normalized.includes("connect") || normalized.includes("connection refused"))
    return "connect_error";
  if (normalized.includes("wrong response") || normalized.includes("response from webhook"))
    return "webhook_response_error";
  return "delivery_error";
}

/** Protocol edge for the Telegram bot connection lifecycle. */
export const telegramConnectionDriver: ChannelConnectionDriver<string> = {
  provider: "telegram",
  async validateCredential(token) {
    const identity = await validateTelegramBotToken(token);
    return identity
      ? {
          providerAccountId: identity.id,
          displayName: identity.firstName || identity.username || "Telegram bot",
          username: identity.username,
        }
      : null;
  },
  async activate(context) {
    if (!context.expectedAccountId) throw new Error("telegram_expected_bot_identity_missing");
    const session = await carregarSessaoTelegram(context.organizationId, context.connectionId);
    if (!session) throw new Error("telegram_session_lookup_failed");
    const token = await tokenDaSessao(session);
    if (!token) throw new Error("telegram_session_credential_unavailable");
    const identity = await this.validateCredential(token);
    if (!identity || identity.providerAccountId !== context.expectedAccountId)
      throw new Error("telegram_bot_identity_mismatch");
    if (!session.webhook_path_token || !session.webhook_secret_encrypted)
      throw new Error("telegram_webhook_session_config_missing");
    const webhookBase = basePublicaDoWebhookTelegram();
    if (!webhookBase) throw new Error("telegram_webhook_base_not_configured");
    const secret = await decryptWebhookSecret(
      createAdminClient(),
      session.webhook_secret_encrypted,
    );
    if (!secret) throw new Error("telegram_webhook_secret_unavailable");
    await setTelegramWebhook({
      token,
      url: `${webhookBase}/api/v1/webhooks/channel/${session.webhook_path_token}`,
      secretToken: secret,
      allowedUpdates: telegramWebhookUpdatesForGrants(context.grants),
    });
  },
  async deactivate(context) {
    if (!context.expectedAccountId) throw new Error("telegram_expected_bot_identity_missing");
    if (context.action === "pause" && context.currentStatus !== "active")
      throw new Error("telegram_invalid_lifecycle_transition");
    const session = await carregarSessaoTelegram(context.organizationId, context.connectionId);
    if (!session) throw new Error("telegram_session_lookup_failed");
    const token = await tokenDaSessao(session);
    if (!token) throw new Error("telegram_session_credential_unavailable");
    const identity = await this.validateCredential(token);
    if (!identity || identity.providerAccountId !== context.expectedAccountId)
      throw new Error("telegram_bot_identity_mismatch");
    await deleteTelegramWebhook(token);
  },
  async health(context): Promise<ChannelConnectionHealth> {
    const checkedAt = new Date().toISOString();
    const session = await carregarSessaoTelegram(context.organizationId, context.connectionId);
    if (!session)
      return { healthy: false, checkedAt, state: "unknown", detailCode: "connection_unavailable" };
    if (session.status !== "WORKING")
      return {
        healthy: false,
        checkedAt,
        state: "disconnected",
        detailCode: "connection_inactive",
      };
    const token = await tokenDaSessao(session);
    if (!token)
      return { healthy: false, checkedAt, state: "degraded", detailCode: "credential_unavailable" };
    try {
      const identity = await this.validateCredential(token);
      if (!identity || identity.providerAccountId !== session.telegram_bot_id) {
        return {
          healthy: false,
          checkedAt,
          state: "degraded",
          detailCode: "credential_identity_mismatch",
        };
      }
      const info = await getTelegramWebhookInfo(token);
      const webhookBase = basePublicaDoWebhookTelegram();
      const expectedUrl =
        webhookBase && session.webhook_path_token
          ? `${webhookBase}/api/v1/webhooks/channel/${session.webhook_path_token}`
          : null;
      const webhookMatches = Boolean(expectedUrl && info.url === expectedUrl);
      let webhookTargetHost: string | null = null;
      try {
        webhookTargetHost = info.url ? new URL(info.url).hostname : null;
      } catch {
        /* malformed provider URL: expose no target */
      }
      const missingWebhookUpdates = telegramWebhookUpdatesForGrants(context.grants).filter(
        (update) => !info.allowedUpdates.includes(update),
      );
      const webhookDeliveryErrorCode = safeWebhookDeliveryErrorCode(info.lastErrorMessage);
      const healthy =
        webhookMatches && !info.lastErrorMessage && missingWebhookUpdates.length === 0;
      return {
        healthy,
        checkedAt,
        state: healthy ? "connected" : "degraded",
        pendingCount: info.pendingUpdateCount,
        lastErrorAt:
          info.lastErrorDate === null ? null : new Date(info.lastErrorDate * 1000).toISOString(),
        webhookMatches,
        webhookTargetHost,
        allowedUpdates: info.allowedUpdates,
        webhookDeliveryErrorCode,
        missingWebhookUpdates,
        ...(info.lastErrorMessage
          ? { detailCode: "webhook_delivery_error" }
          : missingWebhookUpdates.length
            ? { detailCode: "webhook_updates_missing" }
            : info.url !== expectedUrl
              ? { detailCode: "webhook_target_mismatch" }
              : {}),
      };
    } catch {
      return { healthy: false, checkedAt, state: "unknown", detailCode: "health_check_failed" };
    }
  },
};
