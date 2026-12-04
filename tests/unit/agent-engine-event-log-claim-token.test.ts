import { describe, expect, it, vi } from "vitest";
import type pg from "pg";

import { drainTick } from "@/lib/agent-engine/edge/crm/drain";

const EVENT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CLAIM_TOKEN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

describe("agent-engine event_log claim fencing", () => {
  it("claims with a new token and settles only the same live claim", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (/returning e\.id/.test(sql)) {
        return {
          rows: [
            {
              id: EVENT_ID,
              organization_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              attempts: 1,
              created_at: new Date().toISOString(),
              payload: {},
              claim_token: CLAIM_TOKEN,
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    });

    await drainTick(
      { query } as unknown as pg.Pool,
      { batchSize: 1, intervalMs: 0, idleIntervalMs: 0, debounceMs: 0, reapTimeoutMs: 60_000 },
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    );

    const reaper = calls[0]!;
    expect(reaper.sql).toContain("claim_token = null");
    expect(reaper.sql).toContain("e.claim_token = expired.claim_token");
    expect(reaper.sql).toContain("e.updated_at = expired.updated_at");

    const claim = calls.find((call) => /returning e\.id/.test(call.sql));
    expect(claim?.sql).toContain("claim_token = gen_random_uuid()");
    expect(claim?.sql).toContain("e.claim_token");

    const settle = calls.find((call) => call.sql.includes("set status = 'done'"));
    expect(settle?.sql).toContain("claim_token = null");
    expect(settle?.sql).toContain("status = 'processing'");
    expect(settle?.sql).toContain("claim_token = $2");
    expect(settle?.params).toEqual([EVENT_ID, CLAIM_TOKEN]);
  });

  it("requeues a failed attempt only with the matching token and clears it", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (/returning e\.id/.test(sql)) {
        return {
          rows: [
            {
              id: EVENT_ID,
              organization_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              attempts: 1,
              created_at: new Date().toISOString(),
              payload: {
                conversation_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                contact_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
                channel_session_id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
                inbound_message_id: "99999999-9999-4999-8999-999999999999",
              },
              claim_token: CLAIM_TOKEN,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("ai_dispatch_mode")) throw new Error("synthetic_org_lookup_failure");
      return { rows: [], rowCount: 1 };
    });

    await drainTick(
      { query } as unknown as pg.Pool,
      { batchSize: 1, intervalMs: 0, idleIntervalMs: 0, debounceMs: 0, reapTimeoutMs: 60_000 },
      { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    );

    const settle = calls.find((call) => call.sql.includes("last_error = $4"));
    expect(settle?.sql).toContain("status = 'processing'");
    expect(settle?.sql).toContain("claim_token = $2");
    expect(settle?.sql).toContain("claim_token = null");
    expect(settle?.params).toEqual([
      EVENT_ID,
      CLAIM_TOKEN,
      "pending",
      "synthetic_org_lookup_failure",
    ]);
  });
});
