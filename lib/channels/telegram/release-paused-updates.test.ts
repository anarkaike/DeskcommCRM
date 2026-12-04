import { describe, expect, it, vi } from "vitest";
import { releasePausedTelegramUpdates } from "./release-paused-updates";

describe("releasePausedTelegramUpdates", () => {
  it("makes only this session's deferred core ingress events immediately eligible", async () => {
    const filters: Array<[string, unknown]> = [];
    const query: Record<string, unknown> = {
      update: vi.fn(() => query),
      eq: vi.fn((key: string, value: unknown) => {
        filters.push([key, value]);
        return query;
      }),
      like: vi.fn((key: string, value: unknown) => {
        filters.push([key, value]);
        return Promise.resolve({ error: null });
      }),
    };
    const admin = { from: vi.fn(() => query) };

    const result = await releasePausedTelegramUpdates(admin as never, {
      organizationId: "org-1",
      channelSessionId: "session-1",
    });

    expect(result).toEqual({ error: null });
    expect(admin.from).toHaveBeenCalledWith("event_log");
    expect(query.update).toHaveBeenCalledWith(
      expect.objectContaining({ next_attempt_at: expect.any(String) }),
    );
    expect(filters).toEqual([
      ["organization_id", "org-1"],
      ["event_type", "channel.update_received"],
      ["status", "pending"],
      ["payload->>channel_session_id", "session-1"],
      ["last_error", "%telegram_bot_paused_waiting_for_reactivation%"],
    ]);
  });

  it("returns a diagnostic result when core release fails", async () => {
    const query: Record<string, unknown> = {
      update: () => query,
      eq: () => query,
      like: async () => ({ error: { message: "database unavailable" } }),
    };
    const result = await releasePausedTelegramUpdates({ from: () => query } as never, {
      organizationId: "org-1",
      channelSessionId: "session-1",
    });
    expect(result).toEqual({ error: { message: "database unavailable" } });
  });
});
