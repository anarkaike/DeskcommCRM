import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handlers: vi.fn(),
  dispatch: vi.fn(),
}));

vi.mock("@/lib/event-log/dispatcher", () => ({
  getRegisteredHandlers: mocks.handlers,
  dispatchEvent: mocks.dispatch,
}));
vi.mock("@/lib/organizacao/operante", () => ({ ehOperante: () => true }));
vi.mock("@/lib/random-id", () => ({ randomId: () => "00000000-0000-4000-8000-000000000099" }));

import { drainEventLog } from "@/lib/event-log/drain";

const ORG = "11111111-1111-4111-8111-111111111111";
const CHILD = "22222222-2222-4222-8222-222222222222";
const PARENT = "33333333-3333-4333-8333-333333333333";
const HANDLER = { key: "consumer", events: ["message.received"] };

type Options = {
  parent?: { status: string; consumed_by?: string[] } | null;
  parentError?: { message: string } | null;
  marker?: unknown;
};

function makeAdmin(options: Options = {}) {
  const updates: Array<{ table: string; values: Record<string, unknown>; filters: unknown[] }> = [];
  const inserts: Array<{ table: string; values: Record<string, unknown> }> = [];
  const selects: Array<{ table: string; columns?: string; filters: unknown[] }> = [];
  const eventPayload: Record<string, unknown> = {
    message_id: "44444444-4444-4444-8444-444444444444",
  };
  if (options.marker !== undefined) eventPayload.telegram_claimed_ingress_event_id = options.marker;
  const child = {
    id: CHILD,
    organization_id: ORG,
    event_type: "message.received",
    entity_kind: "message",
    entity_id: "44444444-4444-4444-8444-444444444444",
    consumed_by: [],
    attempts: 0,
    payload: eventPayload,
    metadata: {},
    created_at: "2026-12-04T00:00:00.000Z",
  };

  function from(table: string) {
    let operation: "select" | "update" | "insert" = "select";
    let columns: string | undefined;
    let values: Record<string, unknown> = {};
    const filters: unknown[] = [];
    const query: Record<string, unknown> = {
      select(nextColumns?: string) {
        if (operation === "select") {
          columns = nextColumns;
          selects.push({ table, columns, filters });
        }
        return query;
      },
      update(nextValues: Record<string, unknown>) {
        operation = "update";
        values = nextValues;
        updates.push({ table, values, filters });
        return query;
      },
      insert(nextValues: Record<string, unknown>) {
        operation = "insert";
        values = nextValues;
        inserts.push({ table, values });
        return query;
      },
      eq(column: string, value: unknown) {
        filters.push(["eq", column, value]);
        return query;
      },
      neq(column: string, value: unknown) {
        filters.push(["neq", column, value]);
        return query;
      },
      lt(column: string, value: unknown) {
        filters.push(["lt", column, value]);
        return query;
      },
      or(value: unknown) {
        filters.push(["or", value]);
        return query;
      },
      in(column: string, value: unknown) {
        filters.push(["in", column, value]);
        return query;
      },
      order() {
        return query;
      },
      limit() {
        return query;
      },
      maybeSingle() {
        return query;
      },
      then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        let result: unknown;
        if (
          table === "event_log" &&
          operation === "select" &&
          columns === "status, consumed_by"
        ) {
          result = { data: options.parent ?? null, error: options.parentError ?? null };
        } else if (
          table === "event_log" &&
          operation === "select" &&
          columns?.includes("entity_kind")
        ) {
          result = { data: [child], error: null };
        } else if (table === "event_log" && operation === "select") {
          result = { data: [], error: null };
        } else if (
          table === "event_log" &&
          operation === "update" &&
          values.status === "processing"
        ) {
          result = {
            data: [
              {
                ...child,
                claim_token: "55555555-5555-4555-8555-555555555555",
              },
            ],
            error: null,
          };
        } else if (table === "event_log" && operation === "update") {
          result = { data: [{ id: CHILD }], error: null };
        } else if (table === "organizations") {
          result = { data: [{ id: ORG, status: "active" }], error: null };
        } else if (table === "agent_inbox_items" && operation === "select") {
          result = { data: null, error: null };
        } else {
          result = { data: null, error: null };
        }
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return query;
  }

  return { admin: { from } as never, updates, inserts, selects };
}

describe("event-log: Telegram child waits for the claimed source event", () => {
  beforeEach(() => {
    mocks.handlers.mockClear();
    mocks.dispatch.mockClear();
    mocks.handlers.mockReturnValue([HANDLER]);
    mocks.dispatch.mockResolvedValue([{ consumer_key: HANDLER.key, status: "ok" }]);
  });

  it("requeues the child while its parent is pending without running consumers", async () => {
    const db = makeAdmin({ parent: { status: "processing" }, marker: PARENT });
    const startedAt = Date.now();

    const result = await drainEventLog(db.admin);

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(result.aguardando_claim_pai).toBe(1);
    const requeued = db.updates.find(
      (call) => call.table === "event_log" && call.values.status === "pending",
    );
    expect(requeued?.values.last_error).toBe("telegram_claim_parent_not_done");
    expect(Date.parse(String(requeued?.values.next_attempt_at))).toBeGreaterThan(startedAt);
    expect(requeued?.values).not.toHaveProperty("attempts");
  });

  it("absorbs the generic child after the claim-aware owner completed the parent", async () => {
    const db = makeAdmin({
      parent: { status: "done", consumed_by: ["telegram-claimed-ingest"] },
      marker: PARENT,
    });

    const result = await drainEventLog(db.admin);

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(result.done).toBe(1);
    expect(result.telegram_filho_absorvido_pelo_owner).toBe(1);
    const settled = db.updates.find((call) => call.values.status === "done");
    expect(settled?.values.consumed_by).toEqual(["consumer"]);
    expect(settled?.values.last_error).toBe("telegram_claimed_ingress_owner_completed");
  });

  it("dead-letters a done parent without the claim-aware owner receipt", async () => {
    const db = makeAdmin({ parent: { status: "done", consumed_by: [] }, marker: PARENT });

    const result = await drainEventLog(db.admin);

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(result.dead).toBe(1);
    expect(
      db.updates.some(
        (call) =>
          call.values.status === "dead" &&
          call.values.last_error === "telegram_claim_parent_owner_missing",
      ),
    ).toBe(true);
    expect(db.inserts.some((call) => call.table === "agent_inbox_items")).toBe(true);
  });

  it("does not gate unmarked legacy messages", async () => {
    const db = makeAdmin({});

    await drainEventLog(db.admin);

    expect(mocks.dispatch).toHaveBeenCalledOnce();
    expect(db.selects.some((call) => call.table === "event_log" && call.columns === "status")).toBe(
      false,
    );
  });

  it("dead-letters a child whose source is dead", async () => {
    const db = makeAdmin({ parent: { status: "dead" }, marker: PARENT });

    const result = await drainEventLog(db.admin);

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(result.dead).toBe(1);
    expect(
      db.updates.some(
        (call) =>
          call.values.status === "dead" && call.values.last_error === "telegram_claim_parent_dead",
      ),
    ).toBe(true);
    expect(
      db.inserts.some(
        (call) => call.table === "agent_inbox_items" && call.values.kind === "event_dead",
      ),
    ).toBe(true);
  });

  it("dead-letters an orphaned child and raises a visible event", async () => {
    const db = makeAdmin({ marker: PARENT });

    const result = await drainEventLog(db.admin);

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(result.dead).toBe(1);
    expect(
      db.updates.some(
        (call) =>
          call.values.status === "dead" &&
          call.values.last_error === "telegram_claim_parent_missing",
      ),
    ).toBe(true);
    expect(db.inserts.some((call) => call.table === "agent_inbox_items")).toBe(true);
  });

  it("fails closed on a malformed source id", async () => {
    const db = makeAdmin({ marker: "not-a-uuid" });

    const result = await drainEventLog(db.admin);

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(result.dead).toBe(1);
    expect(
      db.updates.some(
        (call) =>
          call.values.status === "dead" &&
          call.values.last_error === "telegram_claim_parent_id_invalid",
      ),
    ).toBe(true);
  });

  it("defers safely when the parent lookup is unavailable", async () => {
    const db = makeAdmin({ parentError: { message: "temporary database error" }, marker: PARENT });

    const result = await drainEventLog(db.admin);

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(result.aguardando_claim_pai).toBe(1);
    expect(
      db.updates.some(
        (call) =>
          call.values.status === "pending" &&
          call.values.last_error === "telegram_claim_parent_lookup_failed",
      ),
    ).toBe(true);
  });
});
