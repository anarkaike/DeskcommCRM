import { afterEach, describe, expect, it, vi } from "vitest";

import { env } from "@/lib/env";
import { basePublicaDoWebhookTelegram } from "@/lib/webhooks/url-publica";

describe("basePublicaDoWebhookTelegram", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prioriza a base Telegram configurada e normaliza barras finais", () => {
    vi.spyOn(env, "TELEGRAM_WEBHOOK_BASE_URL", "get").mockReturnValue(
      "https://telegram.example.com/hooks///",
    );
    vi.spyOn(env, "NEXT_PUBLIC_APP_URL", "get").mockReturnValue("https://crm.example.com");

    expect(basePublicaDoWebhookTelegram()).toBe("https://telegram.example.com/hooks");
  });

  it("usa a URL canônica configurada quando o override está vazio", () => {
    vi.spyOn(env, "TELEGRAM_WEBHOOK_BASE_URL", "get").mockReturnValue("");
    vi.spyOn(env, "NEXT_PUBLIC_APP_URL", "get").mockReturnValue("https://crm.example.com/");

    expect(basePublicaDoWebhookTelegram()).toBe("https://crm.example.com");
  });

  it.each([
    "http://crm.example.com",
    "https://crm.local",
    "https://crm.internal",
    "https://user:pass@crm.example.com",
    "https://crm.example.com?next=https://attacker.example",
    "https://crm.example.com:3000",
    "https://placeholder.invalid",
  ])("recusa base Telegram que não pode ser anunciada com segurança: %s", (url) => {
    vi.spyOn(env, "TELEGRAM_WEBHOOK_BASE_URL", "get").mockReturnValue(url);
    vi.spyOn(env, "NEXT_PUBLIC_APP_URL", "get").mockReturnValue("https://crm.example.com");

    expect(basePublicaDoWebhookTelegram()).toBeNull();
  });
});
