import { describe, expect, it } from "vitest";
import { inboundWebhookBodyLimit, inboundWebhookSessionAccepts } from "./inbound";

describe("inbound webhook channel contract", () => {
  it("keeps Telegram updates bounded at 1 MB and other providers at 10 MB", () => {
    expect(inboundWebhookBodyLimit("telegram")).toBe(1_000_000);
    expect(inboundWebhookBodyLimit("meta_cloud")).toBe(10_000_000);
  });

  it("accepts paused Telegram sessions durably and rejects other stopped sessions", () => {
    expect(inboundWebhookSessionAccepts("telegram", "WORKING", null)).toBe(true);
    expect(inboundWebhookSessionAccepts("telegram", "STOPPED", "telegram_paused")).toBe(true);
    expect(inboundWebhookSessionAccepts("telegram", "STOPPED", "telegram_disconnected")).toBe(
      false,
    );
    expect(inboundWebhookSessionAccepts("meta_cloud", null, null)).toBe(true);
  });
});
