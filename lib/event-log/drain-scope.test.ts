import { beforeEach, describe, expect, it } from "vitest";

import { registerHandler, type EventHandler, type EventRow } from "@/lib/event-log/dispatcher";
import { drainEventLog } from "@/lib/event-log/drain";

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const TELEGRAM_EVENT_ID = "00000000-0000-4000-8000-000000000002";
const TELEGRAM_EVENT_TYPE = "channel.update_received";
const TELEGRAM_HANDLER_KEY = "test.telegram.scoped";
const OTHER_CHANNEL_HANDLER_KEY = "test.nuvemshop.scoped";
const OTHER_CHANNEL_EVENT_TYPE = "nuvemshop.order_created";

function adminForScopedDrain(event: EventRow, tiposConsultados: string[][]) {
  return {
    from(table: string) {
      let mode: "select" | "update" | null = null;
      let update: Record<string, unknown> | null = null;
      const filters = new Map<string, unknown>();
      const query = {
        select(value: string) {
          void value;
          mode ??= "select";
          return query;
        },
        update(value: Record<string, unknown>) {
          mode = "update";
          update = value;
          return query;
        },
        eq(column: string, value: unknown) {
          filters.set(column, value);
          return query;
        },
        in(column: string, value: unknown[]) {
          filters.set(column, value);
          if (table === "event_log" && column === "event_type") {
            tiposConsultados.push(value.map(String));
          }
          return query;
        },
        or() {
          return query;
        },
        order() {
          return query;
        },
        limit() {
          return query;
        },
        then(resolve: (value: { data: unknown; error: null }) => unknown) {
          let data: unknown = null;
          if (table === "organizations" && mode === "select") {
            data = [{ id: ORG_ID, status: "active" }];
          } else if (table === "event_log" && mode === "select") {
            const ids = filters.get("event_type") as string[] | undefined;
            data = ids?.includes(event.event_type) ? [event] : [];
          } else if (
            table === "event_log" &&
            mode === "update" &&
            update?.status === "processing"
          ) {
            data = [event];
          }
          return Promise.resolve(resolve({ data, error: null }));
        },
      };
      return query;
    },
  };
}

describe("drainEventLog — isolamento do dreno imediato por handler", () => {
  let telegramCalls: string[];
  let otherChannelCalls: string[];
  let tiposConsultados: string[][];

  beforeEach(() => {
    telegramCalls = [];
    otherChannelCalls = [];
    tiposConsultados = [];

    const telegramHandler: EventHandler = {
      key: TELEGRAM_HANDLER_KEY,
      events: [TELEGRAM_EVENT_TYPE],
      naOrgParada: "roda",
      async handle(row) {
        telegramCalls.push(row.id);
        return { consumer_key: TELEGRAM_HANDLER_KEY, status: "ok" };
      },
    };
    const otherChannelHandler: EventHandler = {
      key: OTHER_CHANNEL_HANDLER_KEY,
      events: [OTHER_CHANNEL_EVENT_TYPE],
      naOrgParada: "roda",
      async handle() {
        otherChannelCalls.push("called");
        return { consumer_key: OTHER_CHANNEL_HANDLER_KEY, status: "ok" };
      },
    };
    registerHandler(otherChannelHandler);
    registerHandler(telegramHandler);
  });

  it("seleciona e executa só o handler/evento Telegram do escopo, mesmo com outro canal registrado", async () => {
    const event: EventRow = {
      id: TELEGRAM_EVENT_ID,
      organization_id: ORG_ID,
      event_type: TELEGRAM_EVENT_TYPE,
      entity_kind: "webhook_event",
      entity_id: TELEGRAM_EVENT_ID,
      payload: {},
      metadata: {},
      consumed_by: [],
      attempts: 0,
      created_at: new Date().toISOString(),
    };

    const result = await drainEventLog(adminForScopedDrain(event, tiposConsultados) as never, {
      escopo: {
        organizationId: ORG_ID,
        handlers: [TELEGRAM_HANDLER_KEY],
        eventId: TELEGRAM_EVENT_ID,
      },
      varrerPresos: false,
    });

    expect(tiposConsultados).toEqual([[TELEGRAM_EVENT_TYPE]]);
    expect(telegramCalls).toEqual([TELEGRAM_EVENT_ID]);
    expect(otherChannelCalls).toEqual([]);
    expect(result).toMatchObject({ scanned: 1, done: 1, retried: 0, failed: 0 });
  });
});
