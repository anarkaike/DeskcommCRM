import { describe, expect, it } from "vitest";

import { getRegisteredHandlers } from "@/lib/event-log/dispatcher";
import { ensureHandlersRegistered } from "@/lib/event-log/register-handlers";

describe("Telegram case alert registration in the core event log", () => {
  it("registers the case alert handler for opened and closed case events", () => {
    ensureHandlersRegistered();

    const handler = getRegisteredHandlers().find(
      (candidate) => candidate.key === "escalacao-aviso-de-caso-telegram.v1",
    );
    expect(handler).toBeDefined();
    expect(handler?.events).toEqual(["ai.case_opened", "ai.case_closed"]);
  });
});
