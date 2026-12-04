import { describe, expect, it } from "vitest";
import {
  TELEGRAM_SUPPORTED_WEBHOOK_UPDATES,
  telegramWebhookUpdatesForGrants,
} from "./webhook-updates";

describe("telegramWebhookUpdatesForGrants", () => {
  it("assina somente mensagens para Inbox sem extensões de grupo/caso", () => {
    expect(
      telegramWebhookUpdatesForGrants([
        { surface: "inbox", capabilities: ["receive_messages", "human_replies", "ai_replies"] },
      ]),
    ).toEqual(["message"]);
  });

  it("inclui callbacks e membership quando os grants habilitam recursos interativos/grupais", () => {
    expect(
      telegramWebhookUpdatesForGrants([
        { surface: "inbox", capabilities: ["receive_messages", "group_messages"] },
        { surface: "team_alerts", capabilities: ["send_alerts"] },
      ]),
    ).toEqual([...TELEGRAM_SUPPORTED_WEBHOOK_UPDATES]);
  });

  it("não assina mensagens da Inbox para um bot usado somente em avisos de equipe", () => {
    expect(
      telegramWebhookUpdatesForGrants([{ surface: "team_alerts", capabilities: ["send_alerts"] }]),
    ).toEqual(["callback_query", "chat_member", "my_chat_member"]);
  });

  it("mantém a inscrição completa para preservar extensões futuras ainda não mapeadas", () => {
    expect(
      telegramWebhookUpdatesForGrants([
        { surface: "inbox", capabilities: ["receive_messages"] },
        { surface: "future_surface", capabilities: ["future_telegram_update"] },
      ]),
    ).toEqual([...TELEGRAM_SUPPORTED_WEBHOOK_UPDATES]);
  });

  it("usa inscrição completa quando um caller legado não tem snapshot de grants", () => {
    expect(telegramWebhookUpdatesForGrants(undefined)).toEqual([
      ...TELEGRAM_SUPPORTED_WEBHOOK_UPDATES,
    ]);
  });
});
