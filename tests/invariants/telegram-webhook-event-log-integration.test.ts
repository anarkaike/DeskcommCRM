import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { Pool } from "pg";
import type { PoolClient } from "pg";

import { processarEntradaDoCanal } from "@/app/api/v1/webhooks/_entrada-do-canal";
import { registerHandler } from "@/lib/event-log/dispatcher";
import { runEventLogDrainLoop } from "@/lib/event-log/drain-loop";
import { ingestTelegramUpdate } from "@/lib/channels/telegram/ingest";
import { telegramInboundEventHandler } from "@/lib/channels/telegram/inbound-event.handler";
import { telegramAdapter } from "@/lib/channels/adapters/telegram";
import { telegramCaseAlertHandler } from "@/lib/escalacao/telegram-case-alert.handler";
import { podarArquivoDeWebhooks } from "@/lib/channels/retencao-do-arquivo";
import { sql } from "./gov-helpers";
import { pgComoSupabase } from "../pg-como-supabase";
import type * as PosEntradaModule from "@/lib/channels/pos-entrada";

const testDbContainer = process.env.TEST_DB_CONTAINER;
if (!testDbContainer) throw new Error("TEST_DB_CONTAINER ausente no invariant de Telegram");
const publishedPostgresPort = execFileSync("docker", ["port", testDbContainer, "5432/tcp"], {
  encoding: "utf8",
}).trim();
const testDbPort = Number(publishedPostgresPort.split(":").at(-1));
if (!Number.isInteger(testDbPort)) throw new Error("porta do Postgres efêmero inválida");
// Reuse a real PostgreSQL connection; docker-exec-per-query is useful for
// assertions but dominates any latency measurement of the webhook path.
const testDbPool = new Pool({
  host: "127.0.0.1",
  port: testDbPort,
  user: "postgres",
  password: process.env.TEST_DB_PASSWORD ?? "postgres",
  database: process.env.TEST_DB_DATABASE ?? "postgres",
});

const ingressMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129140000_9725_telegram_ingress_uses_event_log.sql",
    import.meta.url,
  ),
  "utf8",
);
const ignoredStatusMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261130202237_9728_telegram_webhook_ignored_status.sql",
    import.meta.url,
  ),
  "utf8",
);
const h = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => Promise<void>>,
  drainCalls: [] as Array<Record<string, unknown>>,
  registerHandlers: vi.fn(),
  allowGroupMessages: false,
  useDatabaseCapabilities: false,
  requestPool: null as Pool | null,
  admin: null as SupabaseClient | null,
  ingest: vi.fn(),
  postEffects: vi.fn(),
  drain: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, after: (callback: () => Promise<void>) => h.afterCallbacks.push(callback) };
});
vi.mock("@/lib/channels/inbound", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    handleInboundWebhook: vi.fn(),
    inboundPayloadBelongsToSession: vi.fn(async () => true),
    processaDepoisDeResponder: vi.fn(() => true),
    verifyInboundWebhookSignature: vi.fn(() => true),
  };
});
vi.mock("@/lib/channels/telegram/driver", () => ({
  telegramInboundDriver: {
    provider: "telegram",
    ingest: (...args: unknown[]) => h.ingest(...args),
  },
}));
// Keep this integration boundary focused on durable message persistence; the
// post-ingest automations are covered by their own channel-agnostic tests.
vi.mock("@/lib/channels/pos-entrada", () => ({
  aplicarEfeitosPosEntrada: (...args: unknown[]) => h.postEffects(...args),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => h.admin }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({
  getRequestPool: () => h.requestPool,
}));
vi.mock("@/lib/event-log/register-handlers", () => ({
  ensureHandlersRegistered: () => h.registerHandlers(),
}));
vi.mock("@/lib/event-log/drain", () => ({
  drainEventLog: (admin: SupabaseClient, options: Record<string, unknown>) =>
    h.drain(admin, options),
}));

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `array[${value.map(sqlLiteral).join(",")}]::text[]`;
  if (typeof value === "object") return `${sqlString(JSON.stringify(value))}::jsonb`;
  return sqlString(String(value));
}

h.requestPool = testDbPool;

type Result = { data: unknown; error: { message: string } | null };
type DatabaseExecutor = Pool | PoolClient;
const terminalArchivePredicate =
  "status.in.(processed,ignored,dead),and(status.eq.error,processed_at.not.is.null)";

/** Thin PostgREST-shaped adapter: the HTTP seam writes to the disposable real Postgres. */
class WebhookQuery implements PromiseLike<Result> {
  private mode: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  private columns = "*";
  private values: Record<string, unknown> | null = null;
  private filters: string[] = [];
  private conflictTarget: string | null = null;
  private ignoreDuplicates = false;

  constructor(
    private readonly table: string,
    private readonly executor: DatabaseExecutor = testDbPool,
  ) {}

  select(columns: string): this {
    this.columns = columns;
    return this;
  }

  insert(values: Record<string, unknown>): this {
    this.mode = "insert";
    this.values = values;
    return this;
  }

  upsert(
    values: Record<string, unknown>,
    options?: { onConflict?: string; ignoreDuplicates?: boolean },
  ): this {
    this.mode = "upsert";
    this.values = values;
    this.conflictTarget = options?.onConflict ?? null;
    this.ignoreDuplicates = options?.ignoreDuplicates ?? false;
    return this;
  }

  update(values: Record<string, unknown>): this {
    this.mode = "update";
    this.values = values;
    return this;
  }

  eq(column: string, value: unknown): this {
    const safeColumn =
      column === "metadata->>idempotency_key" ? "metadata->>'idempotency_key'" : column;
    this.filters.push(`${safeColumn} = ${sqlLiteral(value)}`);
    return this;
  }

  in(column: string, values: unknown[]): this {
    this.filters.push(`${column} in (${values.map(sqlLiteral).join(",")})`);
    return this;
  }

  or(expression: string): this {
    if (this.table === "webhook_events_log") {
      if (expression !== terminalArchivePredicate)
        throw new Error(`unsupported_webhook_retention_terminal_filter:${expression}`);
      this.filters.push(
        "(status in ('processed','ignored','dead') or (status = 'error' and processed_at is not null))",
      );
      return this;
    }
    // The existing event_log drain seam keeps its pending/due predicate behavior;
    // its retry/backoff semantics are tested elsewhere.
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.filters.push(`order by ${column} ${options?.ascending === false ? "desc" : "asc"}`);
    return this;
  }

  limit(count: number): this {
    this.filters.push(`limit ${count}`);
    return this;
  }

  lt(column: string, value: unknown): this {
    this.filters.push(`${column} < ${sqlLiteral(value)}`);
    return this;
  }

  lte(column: string, value: unknown): this {
    this.filters.push(`${column} <= ${sqlLiteral(value)}`);
    return this;
  }

  is(column: string, value: unknown): this {
    this.filters.push(`${column} is ${value === null ? "null" : "not null"}`);
    return this;
  }

  delete(): this {
    this.mode = "delete";
    return this;
  }

  private async execute(): Promise<Result> {
    try {
      if (this.table === "telegram_bot_surface_capabilities") {
        if (h.useDatabaseCapabilities) {
          // Capability gates below use persisted grants, not the usual seam stub.
        } else {
          // This test isolates the permission lookup; message/RPC/event writes below
          // still execute against the disposable PostgreSQL instance.
          return {
            data: [
              { capability: "receive_messages" },
              ...(h.allowGroupMessages ? [{ capability: "group_messages" }] : []),
            ],
            error: null,
          };
        }
      }
      const orderIndex = this.filters.findIndex((filter) => filter.startsWith("order by "));
      const limitIndex = this.filters.findIndex((filter) => filter.startsWith("limit "));
      const clauses = this.filters.filter(
        (filter) => !filter.startsWith("order by ") && !filter.startsWith("limit "),
      );
      const where = clauses.length ? ` where ${clauses.join(" and ")}` : "";
      const order = orderIndex >= 0 ? ` ${this.filters[orderIndex]}` : "";
      const limit = limitIndex >= 0 ? ` ${this.filters[limitIndex]}` : "";
      let query: string;
      if (this.mode === "insert") {
        const entries = Object.entries(this.values ?? {});
        query = `with changed as (insert into public.${this.table} (${entries.map(([key]) => key).join(",")}) values (${entries.map(([, value]) => sqlLiteral(value)).join(",")}) returning ${this.columns}) select coalesce(json_agg(changed),'[]') as result from changed;`;
      } else if (this.mode === "upsert") {
        if (!this.conflictTarget || !this.ignoreDuplicates)
          throw new Error("test_upsert_requires_explicit_ignore_duplicate_policy");
        const entries = Object.entries(this.values ?? {});
        query = `with changed as (insert into public.${this.table} (${entries.map(([key]) => key).join(",")}) values (${entries.map(([, value]) => sqlLiteral(value)).join(",")}) on conflict (${this.conflictTarget}) do nothing returning ${this.columns}) select coalesce(json_agg(changed),'[]') as result from changed;`;
      } else if (this.mode === "update") {
        const set = Object.entries(this.values ?? {})
          .map(([key, value]) => `${key} = ${sqlLiteral(value)}`)
          .join(",");
        query = `with changed as (update public.${this.table} set ${set}${where} returning ${this.columns}) select coalesce(json_agg(changed),'[]') as result from changed;`;
      } else if (this.mode === "delete") {
        query = `with targets as (select id from public.${this.table}${where}${order}${limit}), changed as (delete from public.${this.table} where id in (select id from targets) returning ${this.columns}) select coalesce(json_agg(changed),'[]') as result from changed;`;
      } else {
        query = `select coalesce(json_agg(row_to_json(q)),'[]') as result from (select ${this.columns} from public.${this.table}${where}${order}${limit}) q;`;
      }
      const result = await this.executor.query(query);
      return { data: result.rows[0]?.result ?? [], error: null };
    } catch (error) {
      return {
        data: null,
        error: { message: String((error as { stderr?: string }).stderr ?? error) },
      };
    }
  }

  async maybeSingle(): Promise<Result> {
    const result = await this.execute();
    const rows = Array.isArray(result.data) ? result.data : [];
    return { ...result, data: rows[0] ?? null };
  }

  then<TResult1 = Result, TResult2 = never>(
    onfulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }
}

function adminDeTeste(): SupabaseClient {
  return {
    from: (table: string) => new WebhookQuery(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      try {
        let query: string;
        if (name === "fn_upsert_telegram_contact") {
          query = `select public.fn_upsert_telegram_contact(${sqlString(String(args.p_org))}::uuid,${sqlString(String(args.p_identity))},${sqlString(String(args.p_display_name))})`;
        } else if (name === "fn_upsert_telegram_conversation") {
          query = `select public.fn_upsert_telegram_conversation(${sqlString(String(args.p_org))}::uuid,${sqlString(String(args.p_contact))}::uuid,${sqlString(String(args.p_session))}::uuid,${sqlString(String(args.p_provider_conversation_id))},${sqlLiteral(args.p_is_group)},${sqlLiteral(args.p_group_chat_id)})`;
        } else if (name === "fn_mark_conversation_message") {
          query = `select public.fn_mark_conversation_message(${sqlString(String(args.p_conv))}::uuid,${sqlString(String(args.p_direction))},${sqlString(String(args.p_preview))},${sqlString(String(args.p_at))}::timestamptz)`;
        } else if (name === "fn_decrypt_oauth") {
          query = `select public.fn_decrypt_oauth(${sqlString(String(args.ciphertext))}::bytea)`;
        } else if (name === "emit_event") {
          query = `select public.emit_event(${sqlString(String(args.p_event_type))},${sqlString(String(args.p_entity_kind))},${sqlString(String(args.p_entity_id))}::uuid,${sqlLiteral(args.p_payload)},${sqlLiteral(args.p_metadata)},${sqlString(String(args.p_organization_id))}::uuid)`;
        } else {
          throw new Error(`unexpected_test_rpc:${name}`);
        }
        const result = await testDbPool.query(query);
        return { data: Object.values(result.rows[0] ?? {})[0] ?? null, error: null };
      } catch (error) {
        return {
          data: null,
          error: { message: String((error as { stderr?: string }).stderr ?? error) },
        };
      }
    },
  } as unknown as SupabaseClient;
}

afterAll(async () => {
  await testDbPool.end();
});

describe("Telegram: rota compartilhada → arquivo aceito → trigger do event_log", () => {
  beforeEach(() => {
    h.afterCallbacks = [];
    h.drainCalls = [];
    h.allowGroupMessages = false;
    h.useDatabaseCapabilities = false;
    h.postEffects.mockReset().mockResolvedValue(undefined);
    h.ingest
      .mockReset()
      .mockImplementation(
        (admin: SupabaseClient, input: Parameters<typeof ingestTelegramUpdate>[1]) =>
          ingestTelegramUpdate(admin, input),
      );
    h.registerHandlers
      .mockReset()
      .mockImplementation(() => registerHandler(telegramInboundEventHandler));
    h.drain
      .mockReset()
      .mockImplementation(async (admin: SupabaseClient, options: Record<string, unknown>) => {
        h.drainCalls.push(options);
        const actual = (await vi.importActual("@/lib/event-log/drain")) as {
          drainEventLog: (
            client: SupabaseClient,
            scope: Record<string, unknown>,
          ) => Promise<unknown>;
        };
        return actual.drainEventLog(admin, options);
      });
  });

  it("drena 30 eventos Telegram em lotes 25 + 5 pelo handler real", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const slug = `telegram-batch-limit-${suffix}`;
    const organizationId = sql(`with inserted as (insert into public.organizations
      (slug,legal_name,display_name) values (${sqlString(slug)},'Telegram Batch','Telegram Batch')
      returning id) select id::text from inserted`);
    sql(`update public.organizations set status='active' where id=${sqlString(organizationId)};`);
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const sessionId = sql(`with inserted as (insert into public.channel_sessions
      (organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata)
      values (${sqlString(organizationId)},'telegram',${sqlString(botId)},'Batch Bot','WORKING',
        decode('00','hex'),'{}'::jsonb) returning id) select id::text from inserted`);
    sql(`insert into public.webhook_events_log
          (organization_id,channel_session_id,provider,http_method,headers,raw_body,payload_parsed,
           status,valid_signature,attempts)
        select ${sqlString(organizationId)}::uuid,${sqlString(sessionId)}::uuid,'telegram','POST',
          '{}'::jsonb,'{"update_id":"invalid-for-contract"}',
          '{"update_id":"invalid-for-contract"}'::jsonb,'received',true,0
        from generate_series(1,30);`);

    const admin = adminDeTeste();
    h.admin = admin;
    registerHandler(telegramInboundEventHandler);
    const actual = (await vi.importActual("@/lib/event-log/drain")) as {
      drainEventLog: (client: SupabaseClient, options: { limit: number }) => Promise<{
        scanned: number;
        done: number;
      }>;
    };

    const first = await actual.drainEventLog(admin, { limit: 50 });
    const remaining = sql(`select count(*) from public.event_log
      where organization_id=${sqlString(organizationId)} and event_type='channel.update_received'
        and status='pending'`);
    const second = await actual.drainEventLog(admin, { limit: 50 });

    expect(telegramInboundEventHandler.batchLimit).toBe(25);
    expect(first).toMatchObject({ scanned: 25, done: 25 });
    expect(remaining).toBe("5");
    expect(second).toMatchObject({ scanned: 5, done: 5 });
    expect(sql(`select count(*) from public.event_log
      where organization_id=${sqlString(organizationId)} and event_type='channel.update_received'
        and status='done' and consumed_by @> array['channel-inbound.v1']::text[]`)).toBe("30");
  });

  it("poda e expurga o arquivo Telegram por estado terminal no PostgreSQL", async () => {
    const client = await testDbPool.connect();
    let transactionStarted = false;
    try {
      await client.query("begin");
      transactionStarted = true;
      const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const orgResult = await client.query<{ id: string }>(
        `insert into public.organizations (slug,legal_name,display_name)
         values ($1,$2,$2) returning id::text`,
        [`telegram-retention-${suffix}`, "Telegram Retention Test"],
      );
      const organizationId = orgResult.rows[0]?.id;
      if (!organizationId) throw new Error("retention_fixture_organization_missing");

      const daysAgo = (days: number) =>
        new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      const fixtures = [
        {
          label: "telegram-processed", provider: "telegram", status: "processed",
          processedAt: daysAgo(14), receivedAt: daysAgo(14), archivedAt: null,
        },
        {
          label: "telegram-dead", provider: "telegram", status: "dead",
          processedAt: daysAgo(14), receivedAt: daysAgo(14), archivedAt: null,
        },
        {
          label: "telegram-error-terminal", provider: "telegram", status: "error",
          processedAt: daysAgo(14), receivedAt: daysAgo(14), archivedAt: null,
        },
        {
          label: "telegram-error-transient", provider: "telegram", status: "error",
          processedAt: null, receivedAt: daysAgo(14), archivedAt: null,
        },
        {
          label: "telegram-received", provider: "telegram", status: "received",
          processedAt: null, receivedAt: daysAgo(14), archivedAt: null,
        },
        {
          label: "waha-processed", provider: "waha", status: "processed",
          processedAt: daysAgo(14), receivedAt: daysAgo(14), archivedAt: null,
        },
        {
          label: "telegram-old-dead", provider: "telegram", status: "dead",
          processedAt: daysAgo(120), receivedAt: daysAgo(120), archivedAt: daysAgo(110),
        },
        {
          label: "telegram-old-error-transient", provider: "telegram", status: "error",
          processedAt: null, receivedAt: daysAgo(120), archivedAt: daysAgo(110),
        },
      ];

      for (const fixture of fixtures) {
        const externalId = `retention-${suffix}-${fixture.label}`;
        const archived = fixture.archivedAt !== null;
        await client.query(
          `insert into public.webhook_events_log
            (organization_id,provider,http_method,headers,raw_body,payload_parsed,valid_signature,
             external_id,status,processed_at,received_at,archived_at,attempts)
           values ($1::uuid,$2,'POST',$3::jsonb,$4,$5::jsonb,false,$6,$7,$8::timestamptz,
             $9::timestamptz,$10::timestamptz,0)`,
          [
            organizationId,
            fixture.provider,
            archived ? null : JSON.stringify({ marker: externalId }),
            archived ? null : `body:${externalId}`,
            archived ? null : JSON.stringify({ marker: externalId }),
            externalId,
            fixture.status,
            fixture.processedAt,
            fixture.receivedAt,
            fixture.archivedAt,
          ],
        );
      }

      const admin = {
        from: (table: string) => new WebhookQuery(table, client),
      } as unknown as SupabaseClient;
      await podarArquivoDeWebhooks(admin, {
        diasComCorpo: 7,
        diasParaApagar: 90,
      });
      const stateResult = await client.query(
        `select external_id,provider,status,processed_at,raw_body,payload_parsed,headers,archived_at
           from public.webhook_events_log where organization_id=$1::uuid`,
        [organizationId],
      );
      const states = new Map(
        stateResult.rows.map((row) => [row.external_id as string, row]),
      );
      const externalId = (label: string) => `retention-${suffix}-${label}`;

      for (const label of [
        "telegram-processed",
        "telegram-dead",
        "telegram-error-terminal",
        "waha-processed",
      ]) {
        const row = states.get(externalId(label));
        expect(row, `${label} should remain as a forensic row`).toBeDefined();
        expect(row).toMatchObject({ raw_body: null, payload_parsed: null, headers: null });
        expect(row?.archived_at).not.toBeNull();
      }
      for (const label of ["telegram-error-transient", "telegram-received"]) {
        const row = states.get(externalId(label));
        expect(row).toBeDefined();
        expect(row?.raw_body).toBe(`body:${externalId(label)}`);
        expect(row?.payload_parsed).not.toBeNull();
        expect(row?.headers).not.toBeNull();
        expect(row?.archived_at).toBeNull();
      }
      expect(states.has(externalId("telegram-old-dead"))).toBe(false);
      expect(states.get(externalId("telegram-old-error-transient"))).toMatchObject({
        status: "error",
        processed_at: null,
        raw_body: null,
      });
    } finally {
      try {
        if (transactionStarted) await client.query("rollback");
      } finally {
        client.release();
      }
    }
  });

  it("responde só após persistência durável e usa o mesmo evento no callback imediato", async () => {
    sql(`begin;
      alter table public.webhook_events_log drop constraint if exists webhook_events_log_status_check;
      alter table public.webhook_events_log add constraint webhook_events_log_status_check
        check (status = any (array['received'::text, 'processed'::text, 'error'::text, 'dead'::text]));
      ${ignoredStatusMigration}
      ${ingressMigration}
      commit;`);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const slug = `telegram-route-event-${suffix}`;
    const organizationId = sql(
      `with inserted as (insert into public.organizations(slug,legal_name,display_name)
        values (${sqlString(slug)},'Telegram Route Event','Telegram Route Event') returning id)
       select id::text from inserted`,
    );
    // Incoming webhook persistence is an internal record; suspending the
    // organization must not discard it. External/paid consumers stay skipped.
    sql(
      `update public.organizations set status='suspended' where id=${sqlString(organizationId)};`,
    );
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const sessionId = sql(`with inserted as (insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata
      ) values (${sqlString(organizationId)},'telegram',${sqlString(botId)},'Synthetic Bot','WORKING',decode('00','hex'),'{"telegram":{"integration_mode":"managed"}}'::jsonb)
      returning id) select id::text from inserted`);
    const session = {
      id: sessionId,
      organization_id: organizationId,
      provider: "telegram",
      telegram_bot_id: botId,
      display_name: "Synthetic Bot",
      phone_number: null,
      status: "WORKING",
    };
    const updateId = Date.now();
    const telegramSentAt = new Date(Date.now() - 5_000);
    const rawBody = JSON.stringify({
      update_id: updateId,
      message: {
        message_id: updateId,
        date: Math.floor(telegramSentAt.getTime() / 1000),
        text: "synthetic Telegram inbound",
        chat: { id: 987654321, type: "private" },
        from: { id: 987654321, is_bot: false, first_name: "Synthetic", last_name: "Contact" },
      },
    });
    const headers = new Headers({
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "synthetic-secret-must-not-be-archived",
      "x-test-delivery": "first",
    });

    const response = await processarEntradaDoCanal(adminDeTeste(), {
      sessao: session,
      rawBody,
      headers,
      secret: "synthetic-secret-must-not-be-archived",
      requestId: "request-first",
    });
    h.admin = adminDeTeste();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { status: "accepted" } });
    expect(h.afterCallbacks).toHaveLength(1);

    const firstArchive = JSON.parse(
      sql(`select to_jsonb(e) from public.webhook_events_log e
        where e.channel_session_id=${sqlString(sessionId)} order by e.received_at limit 1`),
    ) as { id: string; status: string; valid_signature: boolean; headers: Record<string, string> };
    expect(firstArchive).toMatchObject({ status: "received", valid_signature: true });
    expect(firstArchive.headers).not.toHaveProperty("x-telegram-bot-api-secret-token");
    expect(firstArchive.headers).toMatchObject({ "x-test-delivery": "first" });

    await h.afterCallbacks[0]?.();
    expect(h.drainCalls).toHaveLength(1);
    expect(h.ingest).toHaveBeenCalledTimes(1);
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:987654321:${updateId}`)}
        and body='synthetic Telegram inbound'`),
    ).toBe("1");
    const persistedMessage = JSON.parse(
      sql(`select to_jsonb(m) from public.messages m
        where m.organization_id=${sqlString(organizationId)}
          and m.external_id=${sqlString(`tg:${botId}:987654321:${updateId}`)}`),
    ) as {
      direction: string;
      status: string;
      sent_via: string;
      type: string;
      body: string;
      sent_at: string;
      metadata: Record<string, unknown>;
      conversation_id: string;
      contact_id: string;
    };
    expect(persistedMessage).toMatchObject({
      direction: "inbound",
      status: "delivered",
      sent_via: "external_device",
      type: "text",
      body: "synthetic Telegram inbound",
      metadata: {
        telegram_chat_id: "987654321",
        telegram_user_id: "987654321",
        telegram_update_id: updateId,
      },
    });
    expect(Date.parse(persistedMessage.sent_at)).toBe(
      Math.floor(telegramSentAt.getTime() / 1_000) * 1_000,
    );
    expect(persistedMessage.conversation_id).toBeTruthy();
    expect(persistedMessage.contact_id).toBeTruthy();
    expect(
      sql(`select last_message_preview from public.conversations
        where organization_id=${sqlString(organizationId)}
          and id=${sqlString(persistedMessage.conversation_id)}`),
    ).toBe("synthetic Telegram inbound");
    expect(
      sql(`select status from public.event_log where organization_id=${sqlString(organizationId)}
        and event_type='channel.update_received'`),
    ).toBe("done");
    sql(`update public.organizations set status='active' where id=${sqlString(organizationId)};`);
    expect(h.drainCalls[0]).toMatchObject({
      escopo: {
        organizationId,
        handlers: ["channel-inbound.v1"],
      },
      varrerPresos: false,
    });

    const duplicateResponse = await processarEntradaDoCanal(adminDeTeste(), {
      sessao: session,
      rawBody,
      headers: new Headers({
        "x-telegram-bot-api-secret-token": "synthetic-secret-must-not-be-archived",
      }),
      secret: "synthetic-secret-must-not-be-archived",
      requestId: "request-duplicate",
    });
    expect(duplicateResponse.status).toBe(200);
    expect(await duplicateResponse.json()).toMatchObject({ data: { status: "accepted" } });
    await h.afterCallbacks[1]?.();
    expect(h.postEffects).toHaveBeenCalledTimes(1);

    expect(
      sql(`select count(*) from public.event_log where organization_id=${sqlString(organizationId)}
        and event_type='channel.update_received' and entity_kind='webhook_event'
        and metadata->>'idempotency_key'=${sqlString(`telegram:${botId}:update:${JSON.parse(rawBody).update_id}`)}`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.webhook_events_log where channel_session_id=${sqlString(sessionId)}
        and status='processed' and error_message is null`),
    ).toBe("2");
    expect(h.drainCalls).toHaveLength(2);
    expect(h.ingest).toHaveBeenCalledTimes(1);
    expect(h.drainCalls[1]).toMatchObject({
      escopo: { organizationId, handlers: ["channel-inbound.v1"] },
      varrerPresos: false,
    });
    expect((h.drainCalls[0]?.escopo as { eventId: string }).eventId).toBe(
      (h.drainCalls[1]?.escopo as { eventId: string }).eventId,
    );

    // A signed update that the driver intentionally ignores remains distinct
    // from a successfully ingested message and from a rejected payload.
    const ignoredUpdateId = updateId + 3;
    const ignoredBody = JSON.stringify({
      update_id: ignoredUpdateId,
      callback_query: { id: "ignored" },
    });
    h.ingest.mockResolvedValueOnce("ignored");
    const ignoredResponse = await processarEntradaDoCanal(adminDeTeste(), {
      sessao: session,
      rawBody: ignoredBody,
      headers: new Headers({
        "x-telegram-bot-api-secret-token": "synthetic-secret-must-not-be-archived",
      }),
      secret: "synthetic-secret-must-not-be-archived",
      requestId: "request-ignored",
    });
    h.admin = adminDeTeste();
    expect(ignoredResponse.status).toBe(200);
    await h.afterCallbacks[h.afterCallbacks.length - 1]?.();
    const ignoredArchive = sql(`select status from public.webhook_events_log
      where channel_session_id=${sqlString(sessionId)} and raw_body=${sqlString(ignoredBody)}`);
    expect(ignoredArchive).toBe("ignored");
    const ignoredEventId = sql(`select id::text from public.event_log
      where organization_id=${sqlString(organizationId)}
        and metadata->>'idempotency_key'=${sqlString(`telegram:${botId}:update:${ignoredUpdateId}`)}`);
    expect(sql(`select status from public.event_log where id=${sqlString(ignoredEventId)}`)).toBe(
      "done",
    );
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id like ${sqlString(`tg:${botId}:987654321:%`)}
        and body='ignored'`),
    ).toBe("0");

    const invalidBody = JSON.stringify({
      update_id: "not-a-number",
      message: { text: "invalid update id" },
    });
    const invalidResponse = await processarEntradaDoCanal(adminDeTeste(), {
      sessao: session,
      rawBody: invalidBody,
      headers: new Headers({
        "x-telegram-bot-api-secret-token": "synthetic-secret-must-not-be-archived",
      }),
      secret: "synthetic-secret-must-not-be-archived",
      requestId: "request-invalid",
    });
    h.admin = adminDeTeste();
    expect(invalidResponse.status).toBe(200);
    await h.afterCallbacks[h.afterCallbacks.length - 1]?.();
    expect(
      sql(`select status from public.webhook_events_log
      where channel_session_id=${sqlString(sessionId)} and raw_body=${sqlString(invalidBody)}`),
    ).toBe("error");
    const eventId = (h.drainCalls[0]?.escopo as { eventId: string }).eventId;
    expect(sql(`select status from public.event_log where id=${sqlString(eventId)}`)).toBe("done");
    expect(
      sql(`select consumed_by @> array['channel-inbound.v1']::text[]
        from public.event_log where id=${sqlString(eventId)}`),
    ).toBe("t");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:987654321:${updateId}`)}
        and body='synthetic Telegram inbound'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.contacts where organization_id=${sqlString(organizationId)}
        and source='telegram' and social_identity=${sqlString(`telegram:${botId}:987654321`)}`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.conversations where organization_id=${sqlString(organizationId)}
        and channel_session_id=${sqlString(sessionId)} and channel='telegram'
        and provider_conversation_id='987654321' and is_group=false`),
    ).toBe("1");
    expect(h.postEffects).toHaveBeenCalledTimes(1);
    expect(h.postEffects.mock.calls[0]?.[1]).toMatchObject({
      origem: "telegram_webhook",
      canal: "telegram",
      apenasInbox: true,
      messageId: expect.any(String),
    });

    // Telegram message IDs are scoped to a bot/chat. A second bot in the same
    // organization can receive the same chat/message numbers without colliding.
    const secondBotId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const secondSessionId = sql(`with inserted as (insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted
      ) values (${sqlString(organizationId)},'telegram',${sqlString(secondBotId)},'Synthetic Bot 2','WORKING',decode('00','hex'))
      returning id) select id::text from inserted`);
    h.admin = adminDeTeste();
    await expect(
      ingestTelegramUpdate(adminDeTeste(), {
        organizationId,
        channelSessionId: secondSessionId,
        update: {
          update_id: updateId + 2,
          message: {
            message_id: updateId,
            date: Math.floor(Date.now() / 1000),
            text: "same Telegram message numbers from another bot",
            chat: { id: 987654321, type: "private" },
            from: { id: 987654321, is_bot: false, first_name: "Synthetic", last_name: "Contact" },
          },
        },
      }),
    ).resolves.toBe("ingested");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id in (${sqlString(`tg:${botId}:987654321:${updateId}`)},${sqlString(`tg:${secondBotId}:987654321:${updateId}`)})`),
    ).toBe("2");
    expect(
      sql(`select count(distinct external_id) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id like 'tg:%:987654321:${updateId}'`),
    ).toBe("2");
    expect(h.postEffects).toHaveBeenCalledTimes(2);
    expect(h.postEffects.mock.calls[1]?.[1]).toMatchObject({
      origem: "telegram_webhook",
      canal: "telegram",
      apenasInbox: false,
      channelSessionId: secondSessionId,
    });

    const mediaCases = [
      {
        label: "photo",
        payload: {
          photo: [
            { file_id: "photo-small", width: 160, height: 160 },
            { file_id: "photo-large", width: 800, height: 800 },
          ],
        },
        type: "image",
        fileId: "photo-large",
        mime: "image/jpeg",
      },
      {
        label: "video",
        payload: { video: { file_id: "video-file", mime_type: "video/mp4" } },
        type: "video",
        fileId: "video-file",
        mime: "video/mp4",
      },
      {
        label: "document",
        payload: { document: { file_id: "document-file", mime_type: "application/pdf" } },
        type: "document",
        fileId: "document-file",
        mime: "application/pdf",
      },
      {
        label: "audio",
        payload: { audio: { file_id: "audio-file", mime_type: "audio/mpeg" } },
        type: "audio",
        fileId: "audio-file",
        mime: "audio/mpeg",
      },
      {
        label: "voice",
        payload: { voice: { file_id: "voice-file", mime_type: "audio/ogg" } },
        type: "audio",
        fileId: "voice-file",
        mime: "audio/ogg",
      },
    ] as const;
    for (const [index, media] of mediaCases.entries()) {
      const mediaMessageId = updateId + 10 + index;
      const caption = `synthetic ${media.label} caption`;
      await expect(
        ingestTelegramUpdate(adminDeTeste(), {
          organizationId,
          channelSessionId: sessionId,
          update: {
            update_id: updateId + 10 + index,
            message: {
              message_id: mediaMessageId,
              date: Math.floor(Date.now() / 1000),
              caption,
              ...media.payload,
              chat: { id: 987654321, type: "private" },
              from: { id: 987654321, is_bot: false, first_name: "Synthetic" },
            },
          },
        }),
      ).resolves.toBe("ingested");

      expect(
        sql(`select type || '|' || coalesce(body,'<null>') || '|' || media_url || '|' || media_mime
          from public.messages where organization_id=${sqlString(organizationId)}
            and external_id=${sqlString(`tg:${botId}:987654321:${mediaMessageId}`)}`),
      ).toBe(`${media.type}|${caption}|telegram-media:${media.fileId}|${media.mime}`);
      expect(
        sql(`select count(*) from public.event_log where organization_id=${sqlString(organizationId)}
          and event_type='media.persist_requested' and entity_kind='message'
          and entity_id=(select id from public.messages where organization_id=${sqlString(organizationId)}
            and external_id=${sqlString(`tg:${botId}:987654321:${mediaMessageId}`)})
          and metadata->>'source'='telegram_webhook'`),
      ).toBe("1");
    }
    expect(h.postEffects).toHaveBeenCalledTimes(7);

    // A bot grant is necessary but not sufficient: each group is discovered
    // disabled, and only an explicit allowlist entry may reach the shared Inbox.
    h.useDatabaseCapabilities = true;
    sql(`insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
        values (${sqlString(organizationId)},${sqlString(sessionId)},'inbox');
      insert into public.telegram_bot_surface_capabilities(
        organization_id,connection_id,surface,capability
      ) values (${sqlString(organizationId)},${sqlString(sessionId)},'inbox','receive_messages')`);
    const groupChatId = "-1001234567890123";
    sql(`with group_row as (
        insert into public.channel_session_groups
          (organization_id,channel_session_id,group_chat_id,subject,enabled)
        values (${sqlString(organizationId)},${sqlString(sessionId)},${sqlString(groupChatId)},'Synthetic team',false)
        returning id
      ), setting as (
        insert into public.telegram_team_group_settings
          (organization_id,connection_id,channel_session_group_id,group_chat_id,membership_state)
        select ${sqlString(organizationId)},${sqlString(sessionId)},id,${sqlString(groupChatId)},'healthy'
        from group_row returning id
      )
      insert into public.telegram_team_group_members
        (organization_id,group_setting_id,telegram_user_id,membership_status,reviewed_at,approval_state)
      select ${sqlString(organizationId)},id,'987654321','member',now(),'observer' from setting`);
    const ingestGroupMessage = (messageId: number, chatId = groupChatId) =>
      ingestTelegramUpdate(adminDeTeste(), {
        organizationId,
        channelSessionId: sessionId,
        update: {
          update_id: updateId + messageId,
          message: {
            message_id: messageId,
            date: Math.floor(Date.now() / 1000),
            text: `synthetic group message ${messageId}`,
            chat: {
              id: chatId,
              type: "supergroup",
              title: chatId === groupChatId ? "Synthetic team" : "Synthetic alerts only",
            },
            from: { id: 987654321, is_bot: false, first_name: "Synthetic" },
          },
        },
      });

    // The general receive grant is insufficient for groups.
    await expect(ingestGroupMessage(updateId + 30)).resolves.toBe("ignored");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and body='synthetic group message ${updateId + 30}'`),
    ).toBe("0");

    // group_messages alone is also insufficient without receive_messages.
    sql(`delete from public.telegram_bot_surface_capabilities
        where organization_id=${sqlString(organizationId)} and connection_id=${sqlString(sessionId)}
          and surface='inbox' and capability='receive_messages';
      insert into public.telegram_bot_surface_capabilities(
        organization_id,connection_id,surface,capability
      ) values (${sqlString(organizationId)},${sqlString(sessionId)},'inbox','group_messages')`);
    await expect(ingestGroupMessage(updateId + 32)).resolves.toBe("ignored");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:${groupChatId}:${updateId + 32}`)}`),
    ).toBe("0");

    sql(`insert into public.telegram_bot_surface_capabilities(
        organization_id,connection_id,surface,capability
      ) values (${sqlString(organizationId)},${sqlString(sessionId)},'inbox','receive_messages')`);
    await expect(ingestGroupMessage(updateId + 33)).resolves.toBe("ignored");
    expect(
      sql(`select enabled::text from public.channel_session_groups
        where organization_id=${sqlString(organizationId)}
          and channel_session_id=${sqlString(sessionId)} and group_chat_id=${sqlString(groupChatId)}`),
    ).toBe("false");

    sql(`update public.channel_session_groups set enabled=true
      where organization_id=${sqlString(organizationId)}
        and channel_session_id=${sqlString(sessionId)} and group_chat_id=${sqlString(groupChatId)}`);
    await expect(ingestGroupMessage(updateId + 31)).resolves.toBe("ingested");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:${groupChatId}:${updateId + 31}`)}
        and body='synthetic group message ${updateId + 31}'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.contacts where organization_id=${sqlString(organizationId)}
        and source='telegram' and social_identity=${sqlString(`telegram:group:${groupChatId}`)}`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.contacts where organization_id=${sqlString(organizationId)}
        and source='telegram' and social_identity=${sqlString(`telegram:${botId}:987654321`)}`),
    ).toBe("1");
    expect(
      sql(`select is_group::text || '|' || group_chat_id from public.conversations
        where organization_id=${sqlString(organizationId)} and channel_session_id=${sqlString(sessionId)}
          and provider_conversation_id=${sqlString(groupChatId)} and is_group=true`),
    ).toBe(`true|${groupChatId}`);
    expect(
      sql(`select enabled::text from public.channel_session_groups
        where organization_id=${sqlString(organizationId)}
          and channel_session_id=${sqlString(sessionId)} and group_chat_id=${sqlString(groupChatId)}`),
    ).toBe("true");
    expect(h.postEffects).toHaveBeenCalledTimes(8);
    expect(h.postEffects.mock.calls.at(-1)?.[1]).toMatchObject({
      canal: "telegram",
      apenasInbox: true,
    });
    const persistedGroupMessage =
      sql(`select id::text || '|' || contact_id::text || '|' || conversation_id::text
      from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:${groupChatId}:${updateId + 31}`)}`);
    const [groupMessageId, groupContactId, groupConversationId] = persistedGroupMessage.split("|");
    expect(groupMessageId).toBeTruthy();
    expect(groupContactId).toBeTruthy();
    expect(groupConversationId).toBeTruthy();

    // The webhook-level test mocks post-entry so the remaining webhook cases
    // stay isolated. Re-run that real shared post-entry with the same arguments
    // and a PostgreSQL-backed Supabase adapter to verify the persisted linkage.
    const leadDb = pgComoSupabase(testDbPool);
    const posEntradaReal = await vi.importActual<PosEntradaModule>("@/lib/channels/pos-entrada");
    const entradaInboxGroup = h.postEffects.mock.calls.at(-1)?.[1] as
      PosEntradaModule.EntradaDeMensagem | undefined;
    expect(entradaInboxGroup).toMatchObject({
      organizationId,
      contactId: groupContactId,
      conversationId: groupConversationId,
      messageId: groupMessageId,
      canal: "telegram",
      apenasInbox: true,
    });
    await posEntradaReal.aplicarEfeitosPosEntrada(leadDb, entradaInboxGroup!);
    const leadCriado = sql(`select id::text from public.crm_leads
      where organization_id=${sqlString(organizationId)} and contact_id=${sqlString(groupContactId!)}
        and source='telegram' and status='open'`);
    expect(leadCriado).toBeTruthy();
    expect(
      sql(`select contact_id::text || '|' || status from public.crm_leads
          where organization_id=${sqlString(organizationId)} and id=${sqlString(leadCriado)}`),
    ).toBe(`${groupContactId}|open`);
    expect(
      sql(`select count(*) from public.crm_lead_activities
          where organization_id=${sqlString(organizationId)} and lead_id=${sqlString(leadCriado)}
            and source_module='canal.ingest' and source_id=${sqlString(groupConversationId!)}
            and type='lead_created'`),
    ).toBe("1");

    // Revoking only the group grant blocks an already allowlisted group.
    sql(`delete from public.telegram_bot_surface_capabilities
      where organization_id=${sqlString(organizationId)} and connection_id=${sqlString(sessionId)}
        and surface='inbox' and capability='group_messages';`);
    await expect(ingestGroupMessage(updateId + 34)).resolves.toBe("ignored");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:${groupChatId}:${updateId + 34}`)}`),
    ).toBe("0");
    expect(h.postEffects).toHaveBeenCalledTimes(8);

    // A team-alert destination remains outside the ordinary Inbox even if a
    // broad webhook delivers a group message while that surface is configured.
    const teamOnlyGroupChatId = "-1001234567890124";
    sql(`with group_row as (
        insert into public.channel_session_groups
          (organization_id,channel_session_id,group_chat_id,subject,enabled)
        values (${sqlString(organizationId)},${sqlString(sessionId)},${sqlString(teamOnlyGroupChatId)},'Synthetic alerts only',false)
        returning id
      )
      insert into public.telegram_team_group_settings(
        organization_id,connection_id,channel_session_group_id,group_chat_id,
        case_alerts_enabled,membership_state,membership_attested_at
      ) select ${sqlString(organizationId)},${sqlString(sessionId)},id,${sqlString(teamOnlyGroupChatId)},true,'healthy',now()
        from group_row;
      insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
        values (${sqlString(organizationId)},${sqlString(sessionId)},'team_alerts');
      insert into public.telegram_bot_surface_capabilities(
        organization_id,connection_id,surface,capability
      ) values (${sqlString(organizationId)},${sqlString(sessionId)},'team_alerts','send_alerts');
      delete from public.telegram_bot_surface_capabilities
        where organization_id=${sqlString(organizationId)} and connection_id=${sqlString(sessionId)}
          and surface='inbox' and capability in ('receive_messages','group_messages');`);
    const teamOnlyUpdate = updateId + 35;
    await expect(ingestGroupMessage(teamOnlyUpdate, teamOnlyGroupChatId)).resolves.toBe("ignored");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:${teamOnlyGroupChatId}:${teamOnlyUpdate}`)}`),
    ).toBe("0");
    expect(
      sql(`select count(*) from public.contacts where organization_id=${sqlString(organizationId)}
        and source='telegram' and social_identity=${sqlString(`telegram:group:${teamOnlyGroupChatId}`)}`),
    ).toBe("0");
    expect(
      sql(`select count(*) from public.conversations where organization_id=${sqlString(organizationId)}
        and channel_session_id=${sqlString(sessionId)} and provider_conversation_id=${sqlString(teamOnlyGroupChatId)}`),
    ).toBe("0");
    expect(h.postEffects).toHaveBeenCalledTimes(8);

    h.useDatabaseCapabilities = false;

    // Simulate a process that returned 200 but never ran its Next after() hook.
    // The durable pending event must still be claimable by the core worker tick.
    const fallbackBody = JSON.stringify({
      update_id: updateId + 1,
      message: {
        message_id: updateId + 1,
        date: Math.floor(Date.now() / 1000),
        text: "synthetic worker recovery",
        chat: { id: 987654321, type: "private" },
        from: { id: 987654321, is_bot: false, first_name: "Synthetic", last_name: "Contact" },
      },
    });
    const fallbackResponse = await processarEntradaDoCanal(adminDeTeste(), {
      sessao: session,
      rawBody: fallbackBody,
      headers: new Headers({
        "x-telegram-bot-api-secret-token": "synthetic-secret-must-not-be-archived",
      }),
      secret: "synthetic-secret-must-not-be-archived",
      requestId: "request-recovery",
    });
    h.admin = adminDeTeste();
    expect(fallbackResponse.status).toBe(200);
    const fallbackEventId = sql(`select id::text from public.event_log
      where organization_id=${sqlString(organizationId)}
        and metadata->>'idempotency_key'=${sqlString(`telegram:${botId}:update:${JSON.parse(fallbackBody).update_id}`)}`);
    expect(sql(`select status from public.event_log where id=${sqlString(fallbackEventId)}`)).toBe(
      "pending",
    );

    // Exercise the same core loop started by agent-worker, not a hand-written
    // drain tick. Abort from the real handler seam so the loop exits only after
    // the durable event has traversed the normal worker path.
    const workerAbort = new AbortController();
    h.ingest.mockImplementationOnce(
      (admin: SupabaseClient, input: Parameters<typeof ingestTelegramUpdate>[1]) =>
        ingestTelegramUpdate(admin, input).finally(() => workerAbort.abort()),
    );
    const timeout = setTimeout(() => workerAbort.abort(), 2_000);
    try {
      await runEventLogDrainLoop(
        {
          intervalMs: 1,
          idleIntervalMs: 1,
          idleMaxMs: 2,
          staleSweepMs: 60_000,
          batchSize: 50,
        },
        { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
        workerAbort.signal,
      );
    } finally {
      clearTimeout(timeout);
    }

    expect(h.drainCalls).toHaveLength(5);
    expect(h.drainCalls[4]).toMatchObject({ limit: 50, varrerPresos: true });
    expect(h.ingest).toHaveBeenCalledTimes(3);
    expect(sql(`select status from public.event_log where id=${sqlString(fallbackEventId)}`)).toBe(
      "done",
    );
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and body='synthetic worker recovery'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.contacts where organization_id=${sqlString(organizationId)}
        and source='telegram' and social_identity=${sqlString(`telegram:${botId}:987654321`)}`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.conversations where organization_id=${sqlString(organizationId)}
        and channel_session_id=${sqlString(sessionId)} and channel='telegram'
        and provider_conversation_id='987654321' and is_group=false`),
    ).toBe("1");
    expect(h.postEffects).toHaveBeenCalledTimes(9);
    expect(h.postEffects.mock.calls[2]?.[1]).toMatchObject({
      origem: "telegram_webhook",
      canal: "telegram",
      channelSessionId: sessionId,
    });
    expect(h.afterCallbacks).toHaveLength(5);

    // Measure the handler + immediate core drain over a persistent PG pool.
    // The first sample follows idle time; the remaining 99 form a burst.
    sql(`create table public.telegram_latency_test_marks (
        event_id uuid not null, mark text not null, marked_at timestamptz not null
      );
      create function public.fn_telegram_latency_test_mark_claim() returns trigger
      language plpgsql as $$ begin
        if new.event_type = 'channel.update_received'
          and new.status = 'processing' and old.status is distinct from new.status then
          insert into public.telegram_latency_test_marks(event_id, mark, marked_at)
          values (new.id, 'claimed', clock_timestamp());
        end if;
        return new;
      end $$;
      create trigger trg_telegram_latency_test_mark_claim after update on public.event_log
      for each row execute function public.fn_telegram_latency_test_mark_claim();`);
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    const latenciesMs: number[] = [];
    const latencyBase = updateId + 100;
    for (let index = 0; index < 100; index += 1) {
      const sampleId = latencyBase + index;
      const sampleBody = JSON.stringify({
        update_id: sampleId,
        message: {
          message_id: sampleId,
          date: Math.floor(Date.now() / 1000),
          text: `latency sample ${index}`,
          chat: { id: 987654321, type: "private" },
          from: { id: 987654321, is_bot: false, first_name: "Synthetic", last_name: "Contact" },
        },
      });
      const startedAt = performance.now();
      const sampleResponse = await processarEntradaDoCanal(adminDeTeste(), {
        sessao: session,
        rawBody: sampleBody,
        headers: new Headers({
          "x-telegram-bot-api-secret-token": "synthetic-secret-must-not-be-archived",
        }),
        secret: "synthetic-secret-must-not-be-archived",
        requestId: `latency-${index}`,
      });
      expect(sampleResponse.status).toBe(200);
      await h.afterCallbacks[h.afterCallbacks.length - 1]?.();
      latenciesMs.push(performance.now() - startedAt);
    }
    const ordenadas = [...latenciesMs].sort((a, b) => a - b);
    const p50Ms = ordenadas[49]!;
    const p95Ms = ordenadas[Math.ceil(0.95 * ordenadas.length) - 1]!;
    const p99Ms = ordenadas[Math.ceil(0.99 * ordenadas.length) - 1]!;
    const diagnostico = `Postgres local sintético, n=100: p50=${p50Ms.toFixed(1)}ms p95=${p95Ms.toFixed(1)}ms p99=${p99Ms.toFixed(1)}ms`;
    console.info(`[telegram-latency] ${diagnostico}`);
    expect(p95Ms, diagnostico).toBeLessThanOrEqual(1_000);
    expect(p99Ms, diagnostico).toBeLessThanOrEqual(2_000);

    const idempotencyKeys = Array.from(
      { length: 100 },
      (_, index) => `telegram:${botId}:update:${latencyBase + index}`,
    );
    const stageRows = await testDbPool.query<{
      sample_count: string;
      receive_to_claim_p50_ms: number;
      receive_to_claim_p95_ms: number;
      receive_to_claim_p99_ms: number;
      claim_to_persist_p50_ms: number;
      claim_to_persist_p95_ms: number;
      claim_to_persist_p99_ms: number;
      receive_to_persist_p50_ms: number;
      receive_to_persist_p95_ms: number;
      receive_to_persist_p99_ms: number;
    }>(
      `with samples as (
        select extract(epoch from (m.marked_at - w.received_at)) * 1000 as receive_to_claim_ms,
          extract(epoch from (msg.created_at - m.marked_at)) * 1000 as claim_to_persist_ms,
          extract(epoch from (msg.created_at - w.received_at)) * 1000 as receive_to_persist_ms
        from public.event_log e
        join public.webhook_events_log w on w.id = e.entity_id
        join public.telegram_latency_test_marks m on m.event_id = e.id and m.mark = 'claimed'
        join public.messages msg on msg.external_id = concat(
          'tg:', $2::text, ':987654321:', regexp_replace(e.metadata->>'idempotency_key', '^.*:update:', '')
        ) and msg.organization_id = e.organization_id
        where e.metadata->>'idempotency_key' = any($1::text[])
      )
      select count(*)::text as sample_count,
        percentile_cont(0.50) within group (order by receive_to_claim_ms) as receive_to_claim_p50_ms,
        percentile_cont(0.95) within group (order by receive_to_claim_ms) as receive_to_claim_p95_ms,
        percentile_cont(0.99) within group (order by receive_to_claim_ms) as receive_to_claim_p99_ms,
        percentile_cont(0.50) within group (order by claim_to_persist_ms) as claim_to_persist_p50_ms,
        percentile_cont(0.95) within group (order by claim_to_persist_ms) as claim_to_persist_p95_ms,
        percentile_cont(0.99) within group (order by claim_to_persist_ms) as claim_to_persist_p99_ms,
        percentile_cont(0.50) within group (order by receive_to_persist_ms) as receive_to_persist_p50_ms,
        percentile_cont(0.95) within group (order by receive_to_persist_ms) as receive_to_persist_p95_ms,
        percentile_cont(0.99) within group (order by receive_to_persist_ms) as receive_to_persist_p99_ms
      from samples`,
      [idempotencyKeys, botId],
    );
    const stages = stageRows.rows[0]!;
    expect(stages.sample_count).toBe("100");
    console.info(`[telegram-latency-stages] ${JSON.stringify(stages)}`);
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and body like 'latency sample %'`),
    ).toBe("100");
  }, 300_000);

  it("recupera em outro processo a mensagem aceita quando o callback after não roda", async () => {
    sql(`begin;
      ${ignoredStatusMigration}
      ${ingressMigration}
      commit;`);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = sql(
      `with inserted as (insert into public.organizations(slug,legal_name,display_name)
        values (${sqlString(`telegram-worker-fallback-${suffix}`)},'Telegram Worker Fallback','Telegram Worker Fallback') returning id)
       select id::text from inserted`,
    );
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const sessionId = sql(`with inserted as (insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata
      ) values (${sqlString(organizationId)},'telegram',${sqlString(botId)},'Synthetic worker fallback','WORKING',
        decode('00','hex'),'{}'::jsonb) returning id) select id::text from inserted`);
    const session = {
      id: sessionId,
      organization_id: organizationId,
      provider: "telegram",
      telegram_bot_id: botId,
      display_name: "Synthetic worker fallback",
      phone_number: null,
      status: "WORKING",
    };
    const updateId = Date.now();
    const chatId = "987654322";
    const messageId = updateId + 1;
    const rawBody = JSON.stringify({
      update_id: updateId,
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1_000),
        text: "synthetic accepted without after callback",
        chat: { id: chatId, type: "private" },
        from: { id: chatId, is_bot: false, first_name: "Synthetic" },
      },
    });

    const script = fileURLToPath(new URL("./telegram-event-log-worker-child.ts", import.meta.url));
    const routeChild = spawn(
      process.execPath,
      ["node_modules/tsx/dist/cli.mjs", script, "route-accepted"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          TEST_TELEGRAM_SESSION: JSON.stringify(session),
          TEST_TELEGRAM_BODY: rawBody,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let routeOutput = "";
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        routeChild.kill("SIGKILL");
        reject(new Error(`Telegram route subprocess timed out: ${routeOutput}`));
      }, 20_000);
      routeChild.stdout.on("data", (chunk: Buffer) => {
        routeOutput += chunk.toString();
        if (routeOutput.includes("HTTP_ACCEPTED_200_WITHOUT_AFTER")) {
          clearTimeout(timer);
          resolve();
        }
      });
      routeChild.stderr.on("data", (chunk: Buffer) => {
        routeOutput += chunk.toString();
      });
      routeChild.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      routeChild.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(
          new Error(
            `route exited before HTTP acceptance marker: code=${code} signal=${signal}; output=${routeOutput}`,
          ),
        );
      });
    });

    const eventId = sql(`select id::text from public.event_log
      where organization_id=${sqlString(organizationId)} and event_type='channel.update_received'
        and metadata->>'idempotency_key'=${sqlString(`telegram:${botId}:update:${updateId}`)}`);
    const archiveId = sql(
      `select entity_id::text from public.event_log where id=${sqlString(eventId)}`,
    );
    expect(sql(`select status from public.event_log where id=${sqlString(eventId)}`)).toBe(
      "pending",
    );
    expect(
      sql(`select status from public.webhook_events_log where id=${sqlString(archiveId)}`),
    ).toBe("received");

    routeChild.kill("SIGKILL");
    const routeExit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        routeChild.once("error", reject);
        routeChild.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );
    expect(routeExit).toMatchObject({ code: null, signal: "SIGKILL" });

    const child = spawn(
      process.execPath,
      ["node_modules/tsx/dist/cli.mjs", script, "telegram-valid"],
      {
        cwd: process.cwd(),
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    const workerResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`Telegram worker subprocess timed out: ${output}`));
        }, 20_000);
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.stderr.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      },
    );
    expect(workerResult, output).toMatchObject({ code: 0, signal: null });
    expect(output).toContain("TELEGRAM_HANDLER_DRAINED");
    expect(
      sql(`select status || ':' || (consumed_by @> array['channel-inbound.v1']::text[])
        from public.event_log where id=${sqlString(eventId)}`),
    ).toBe("done:true");
    expect(
      sql(`select status from public.webhook_events_log where id=${sqlString(archiveId)}`),
    ).toBe("processed");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:${chatId}:${messageId}`)}
        and body='synthetic accepted without after callback' and direction='inbound'`),
    ).toBe("1");
    expect(
      sql(`select last_message_preview from public.conversations
        where organization_id=${sqlString(organizationId)} and channel_session_id=${sqlString(sessionId)}`),
    ).toBe("synthetic accepted without after callback");
  }, 60_000);

  it("aplica concessões persistidas: entrada independente de IA", async () => {
    sql(`begin;
      ${ignoredStatusMigration}
      ${ingressMigration}
      commit;`);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = sql(
      `with inserted as (insert into public.organizations(slug,legal_name,display_name)
        values (${sqlString(`telegram-capability-${suffix}`)},'Telegram Capability','Telegram Capability') returning id)
       select id::text from inserted`,
    );
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const sessionId = sql(`with inserted as (insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata
      ) values (${sqlString(organizationId)},'telegram',${sqlString(botId)},'Synthetic capability bot','WORKING',
        decode('00','hex'),${sqlLiteral({ telegram: { integration_mode: "managed" } })})
      returning id) select id::text from inserted`);
    sql(`insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
      values (${sqlString(organizationId)},${sqlString(sessionId)},'inbox');`);
    h.useDatabaseCapabilities = true;
    h.admin = adminDeTeste();
    const session = {
      id: sessionId,
      organization_id: organizationId,
      provider: "telegram",
      telegram_bot_id: botId,
      display_name: "Synthetic capability bot",
      phone_number: null,
      status: "WORKING",
    };

    const deliver = async (updateId: number, messageText: string) => {
      const rawBody = JSON.stringify({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: Math.floor(Date.now() / 1_000),
          text: messageText,
          chat: { id: "987654333", type: "private" },
          from: { id: "987654333", is_bot: false, first_name: "Synthetic" },
        },
      });
      const response = await processarEntradaDoCanal(adminDeTeste(), {
        sessao: session,
        rawBody,
        headers: new Headers({
          "x-telegram-bot-api-secret-token": "synthetic-secret-must-not-be-archived",
        }),
        secret: "synthetic-secret-must-not-be-archived",
        requestId: `request-capability-${updateId}`,
      });
      expect(response.status).toBe(200);
      await h.afterCallbacks[h.afterCallbacks.length - 1]?.();
      return updateId;
    };

    const deniedUpdate = Date.now();
    await deliver(deniedUpdate, "synthetic denied without receive grant");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:987654333:${deniedUpdate}`)}`),
    ).toBe("0");
    expect(
      sql(`select status from public.webhook_events_log where organization_id=${sqlString(organizationId)}
        and raw_body like ${sqlString(`%"update_id":${deniedUpdate}%`)} order by received_at desc limit 1`),
    ).toBe("ignored");

    sql(`insert into public.telegram_bot_surface_capabilities(
      organization_id,connection_id,surface,capability
    ) values (${sqlString(organizationId)},${sqlString(sessionId)},'inbox','receive_messages');`);
    const acceptedUpdate = deniedUpdate + 1;
    await deliver(acceptedUpdate, "synthetic inbox only, no AI grant");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:987654333:${acceptedUpdate}`)}
        and body='synthetic inbox only, no AI grant' and direction='inbound'`),
    ).toBe("1");
    expect(h.postEffects).toHaveBeenCalled();
    expect(h.postEffects.mock.calls.at(-1)?.[1]).toMatchObject({
      canal: "telegram",
      apenasInbox: true,
    });

    sql(`delete from public.telegram_bot_surface_capabilities
      where organization_id=${sqlString(organizationId)} and connection_id=${sqlString(sessionId)}
        and surface='inbox' and capability='receive_messages';`);
    const revokedReceiveUpdate = acceptedUpdate + 1;
    await deliver(revokedReceiveUpdate, "synthetic denied after receive grant revocation");
    expect(
      sql(`select count(*) from public.messages where organization_id=${sqlString(organizationId)}
        and external_id=${sqlString(`tg:${botId}:987654333:${revokedReceiveUpdate}`)}`),
    ).toBe("0");

    sql(`insert into public.telegram_bot_surface_capabilities(
      organization_id,connection_id,surface,capability
    ) values
      (${sqlString(organizationId)},${sqlString(sessionId)},'inbox','receive_messages'),
      (${sqlString(organizationId)},${sqlString(sessionId)},'inbox','ai_replies');`);
    const aiEnabledUpdate = revokedReceiveUpdate + 1;
    await deliver(aiEnabledUpdate, "synthetic inbox and AI grants");
    expect(h.postEffects.mock.calls.at(-1)?.[1]).toMatchObject({
      canal: "telegram",
      apenasInbox: false,
    });

    sql(`delete from public.telegram_bot_surface_capabilities
      where organization_id=${sqlString(organizationId)} and connection_id=${sqlString(sessionId)}
        and surface='inbox' and capability='ai_replies';`);
    const aiRevokedUpdate = aiEnabledUpdate + 1;
    await deliver(aiRevokedUpdate, "synthetic AI grant revoked");
    expect(h.postEffects.mock.calls.at(-1)?.[1]).toMatchObject({
      canal: "telegram",
      apenasInbox: true,
    });
    expect(
      sql(`select count(*) from public.telegram_bot_surface_capabilities
        where organization_id=${sqlString(organizationId)} and connection_id=${sqlString(sessionId)}
          and surface='inbox' and capability in ('receive_messages','ai_replies')`),
    ).toBe("1");
  }, 60_000);

  it("autoriza respostas humanas e de IA por grants independentes persistidos", async () => {
    sql(`insert into private.app_secrets(name,value)
      values ('nuvemshop_oauth_key',repeat('k',44))
      on conflict(name) do update set value=excluded.value`);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = sql(
      `with inserted as (insert into public.organizations(slug,legal_name,display_name)
        values (${sqlString(`telegram-human-send-${suffix}`)},'Telegram Human Send','Telegram Human Send') returning id)
       select id::text from inserted`,
    );
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const token = `${botId}:synthetic-human-reply-token`;
    const legacyConnectionId = sql(`with inserted as (insert into public.telegram_bot_connections (
        organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status
      ) values (${sqlString(organizationId)},${sqlString(botId)},'Synthetic human reply bot',
        public.fn_encrypt_oauth(${sqlString(token)}),${sqlString(botId.slice(-4))},'configured')
      returning id) select id::text from inserted`);
    const sessionId = sql(`with inserted as (insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,telegram_bot_connection_id,telegram_token_encrypted,
        webhook_secret_encrypted,display_name,status,metadata
      ) values (${sqlString(organizationId)},'telegram',${sqlString(botId)},
        ${sqlString(legacyConnectionId)},public.fn_encrypt_oauth(${sqlString(token)}),
        public.fn_encrypt_oauth('synthetic-human-webhook-secret'),'Synthetic human reply bot','WORKING',
        ${sqlLiteral({ telegram: { integration_mode: "managed" } })})
      returning id) select id::text from inserted`);
    sql(`insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
      values (${sqlString(organizationId)},${sqlString(sessionId)},'inbox')`);
    h.useDatabaseCapabilities = true;
    h.admin = adminDeTeste();

    const requests: Array<{ path: string; payload: Record<string, unknown> }> = [];
    const sequence: string[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        sequence.push("transport");
        requests.push({
          path: request.url ?? "",
          payload: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
        const chatId = String(requests.at(-1)?.payload.chat_id ?? "");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 88000 + requests.length,
              chat: { id: Number(chatId), type: "private" },
              date: Math.floor(Date.now() / 1_000),
            },
          }),
        );
      });
    });
    const originalApiBase = process.env.TELEGRAM_API_BASE_URL;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("telegram_test_server_not_bound");
    process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${address.port}/bot-api`;

    const envelope = {
      organizationId,
      actorType: "user" as const,
      sessionRef: botId,
      to: "987654333",
      kind: "text" as const,
      body: "Resposta humana autorizada",
      beforeSend: async () => {
        sequence.push("before_send");
      },
    };
    try {
      await expect(telegramAdapter.send(envelope)).rejects.toThrow("telegram_reply_not_enabled");
      expect(requests).toHaveLength(0);

      sql(`insert into public.telegram_bot_surface_capabilities(
        organization_id,connection_id,surface,capability
      ) values (${sqlString(organizationId)},${sqlString(sessionId)},'inbox','human_replies')`);
      await expect(telegramAdapter.send(envelope)).resolves.toEqual({
        externalId: `tg:${botId}:987654333:88001`,
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.path).toBe(`/bot-api/bot${token}/sendMessage`);
      expect(requests[0]?.payload).toMatchObject({
        chat_id: "987654333",
        text: "Resposta humana autorizada",
      });
      expect(sequence).toEqual(["before_send", "transport"]);
      expect(
        sql(`select count(*) from public.telegram_bot_surface_capabilities
          where organization_id=${sqlString(organizationId)} and connection_id=${sqlString(sessionId)}
            and surface='inbox' and capability='ai_replies'`),
      ).toBe("0");

      sql(`delete from public.telegram_bot_surface_capabilities
        where organization_id=${sqlString(organizationId)} and connection_id=${sqlString(sessionId)}
          and surface='inbox' and capability='human_replies';
        insert into public.telegram_bot_surface_capabilities(
          organization_id,connection_id,surface,capability
        ) values (${sqlString(organizationId)},${sqlString(sessionId)},'inbox','ai_replies')`);
      await expect(telegramAdapter.send(envelope)).rejects.toThrow("telegram_reply_not_enabled");
      expect(requests).toHaveLength(1);

      const aiEnvelope = {
        ...envelope,
        actorType: "ai_agent" as const,
        body: "Resposta automatica autorizada",
      };
      await expect(telegramAdapter.send(aiEnvelope)).resolves.toEqual({
        externalId: `tg:${botId}:987654333:88002`,
      });
      expect(requests).toHaveLength(2);
      expect(requests[1]?.payload).toMatchObject({
        chat_id: "987654333",
        text: "Resposta automatica autorizada",
      });
      expect(sequence).toEqual(["before_send", "transport", "before_send", "transport"]);

      sql(`delete from public.telegram_bot_surface_capabilities
        where organization_id=${sqlString(organizationId)} and connection_id=${sqlString(sessionId)}
          and surface='inbox' and capability='ai_replies'`);
      await expect(telegramAdapter.send(aiEnvelope)).rejects.toThrow("telegram_reply_not_enabled");
      expect(requests).toHaveLength(2);
    } finally {
      if (originalApiBase === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = originalApiBase;
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 60_000);

  it("envia aviso de caso apenas com concessão send_alerts ativa e respeita revogação", async () => {
    sql(`insert into private.app_secrets(name,value)
      values ('nuvemshop_oauth_key',repeat('k',44))
      on conflict(name) do update set value=excluded.value`);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = sql(
      `with inserted as (insert into public.organizations(slug,legal_name,display_name)
        values (${sqlString(`telegram-case-alert-${suffix}`)},'Telegram Case Alert','Telegram Case Alert') returning id)
       select id::text from inserted`,
    );
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const token = `${botId}:synthetic-case-alert-token`;
    const legacyConnectionId = sql(`with inserted as (insert into public.telegram_bot_connections (
        organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status
      ) values (${sqlString(organizationId)},${sqlString(botId)},'Synthetic case alert bot',
        public.fn_encrypt_oauth(${sqlString(token)}),${sqlString(botId.slice(-4))},'configured')
      returning id) select id::text from inserted`);
    const sessionId = sql(`with inserted as (insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,telegram_bot_connection_id,telegram_token_encrypted,
        webhook_secret_encrypted,display_name,status,metadata
      ) values (${sqlString(organizationId)},'telegram',${sqlString(botId)},
        ${sqlString(legacyConnectionId)},public.fn_encrypt_oauth(${sqlString(token)}),
        public.fn_encrypt_oauth('synthetic-case-alert-secret'),'Synthetic case alert bot','WORKING',
        ${sqlLiteral({ telegram: { integration_mode: "managed" } })})
      returning id) select id::text from inserted`);
    const contactId =
      sql(`with inserted as (insert into public.contacts(organization_id,display_name)
      values (${sqlString(organizationId)},'Synthetic alert contact') returning id)
      select id::text from inserted`);
    const conversationId = sql(`with inserted as (insert into public.conversations(
        organization_id,contact_id,channel_session_id,channel,status,provider_conversation_id
      ) values (${sqlString(organizationId)},${sqlString(contactId)},${sqlString(sessionId)},
        'telegram','open','-1001234567890987') returning id)
      select id::text from inserted`);
    const caseIds = [0, 1, 2].map((index) =>
      sql(`with inserted as (insert into public.agent_cases(
          organization_id,conversation_id,status,source,title,summary,blocker
        ) values (${sqlString(organizationId)},${sqlString(conversationId)},'awaiting_human','agent',
          ${sqlString(`Synthetic title ${index}`)},${sqlString(`Synthetic context ${index}`)},${sqlString(`Synthetic blocker ${index}`)})
        returning id) select id::text from inserted`),
    );
    const groupChatId = "-1001234567890987";
    const groupSettingId = sql(`with group_row as (
        insert into public.channel_session_groups(organization_id,channel_session_id,group_chat_id,subject,enabled)
        values (${sqlString(organizationId)},${sqlString(sessionId)},${sqlString(groupChatId)},'Synthetic team',true)
        returning id
      ), setting as (
        insert into public.telegram_team_group_settings(
          organization_id,connection_id,channel_session_group_id,group_chat_id,
          case_alerts_enabled,membership_state,membership_attested_at
        ) select ${sqlString(organizationId)},${sqlString(sessionId)},id,${sqlString(groupChatId)},true,'healthy',now()
          from group_row returning id
      ) select id::text from setting`);
    sql(`insert into public.config_aviso_de_caso(
        organization_id,destino_tipo,telegram_group_setting_id,ligado,resposta_whatsapp_habilitada
      ) values (${sqlString(organizationId)},'telegram',${sqlString(groupSettingId)},true,false)`);
    h.useDatabaseCapabilities = true;
    h.admin = adminDeTeste();

    const requests: Array<{ path: string; payload: Record<string, unknown> }> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        requests.push({
          path: request.url ?? "",
          payload: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            ok: true,
            result: {
              message_id: 99000 + requests.length,
              chat: { id: Number(requests.at(-1)?.payload.chat_id), type: "supergroup" },
              date: Math.floor(Date.now() / 1_000),
            },
          }),
        );
      });
    });
    const originalApiBase = process.env.TELEGRAM_API_BASE_URL;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("telegram_test_server_not_bound");
    process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${address.port}/bot-api`;

    const eventFor = (caseId: string, eventNumber: number) =>
      ({
        id: `00000000-0000-4000-8000-${String(eventNumber).padStart(12, "0")}`,
        organization_id: organizationId,
        event_type: "ai.case_opened",
        entity_kind: "agent_case",
        entity_id: caseId,
        payload: { case_id: caseId },
        metadata: {},
        consumed_by: [],
        attempts: 0,
      }) as Parameters<typeof telegramCaseAlertHandler.handle>[0];

    try {
      // Existing config and healthy membership do not authorize an alert by themselves.
      await expect(
        telegramCaseAlertHandler.handle(eventFor(caseIds[0]!, 1)),
      ).resolves.toMatchObject({
        status: "skipped",
        detail: "telegram_case_alert_not_configured",
      });
      expect(requests).toHaveLength(0);
      expect(
        sql(`select count(*) from public.telegram_case_alert_deliveries
        where organization_id=${sqlString(organizationId)} and case_id=${sqlString(caseIds[0]!)}`),
      ).toBe("0");

      sql(`insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
        values (${sqlString(organizationId)},${sqlString(sessionId)},'team_alerts');
        insert into public.telegram_bot_surface_capabilities(
          organization_id,connection_id,surface,capability
        ) values (${sqlString(organizationId)},${sqlString(sessionId)},'team_alerts','send_alerts')`);
      await expect(
        telegramCaseAlertHandler.handle(eventFor(caseIds[1]!, 2)),
      ).resolves.toMatchObject({
        status: "ok",
        detail: "telegram_case_alert_sent",
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.path).toBe(`/bot-api/bot${token}/sendMessage`);
      expect(requests[0]?.payload).toMatchObject({
        chat_id: groupChatId,
        text: expect.stringContaining(`Caso: ${caseIds[1]!.slice(0, 8)}`),
        reply_markup: { inline_keyboard: expect.any(Array) },
      });
      expect(requests[0]?.payload.text).toContain("Synthetic title 1");
      expect(requests[0]?.payload.text).toContain("Synthetic context 1");
      expect(requests[0]?.payload.text).toContain("Synthetic blocker 1");
      expect(
        sql(`select status || '|' || message_id from public.telegram_case_alert_deliveries
        where organization_id=${sqlString(organizationId)} and case_id=${sqlString(caseIds[1]!)}`),
      ).toBe("sent|99001");
      expect(
        sql(`select count(*) from public.telegram_case_interactions
        where organization_id=${sqlString(organizationId)}
          and status='received' and group_message_id='99001'`),
      ).toBe("4");
      expect(
        sql(`select count(*) from public.telegram_case_alert_deliveries
        where organization_id=${sqlString(organizationId)} and case_id=${sqlString(caseIds[1]!)}
          and to_jsonb(telegram_case_alert_deliveries)::text like '%Synthetic%'`),
      ).toBe("0");

      // A retry after success remains idempotent; revoking the persisted grant
      // prevents the next case from even reaching the Bot API transport.
      await expect(
        telegramCaseAlertHandler.handle(eventFor(caseIds[1]!, 3)),
      ).resolves.toMatchObject({
        status: "skipped",
        detail: "telegram_case_alert_already_delivered",
      });
      sql(`delete from public.telegram_bot_surface_capabilities
        where organization_id=${sqlString(organizationId)} and connection_id=${sqlString(sessionId)}
          and surface='team_alerts' and capability='send_alerts'`);
      await expect(
        telegramCaseAlertHandler.handle(eventFor(caseIds[2]!, 4)),
      ).resolves.toMatchObject({
        status: "skipped",
        detail: "telegram_case_alert_not_configured",
      });
      expect(requests).toHaveLength(1);
      expect(
        sql(`select count(*) from public.telegram_case_alert_deliveries
        where organization_id=${sqlString(organizationId)} and case_id=${sqlString(caseIds[2]!)}`),
      ).toBe("0");
    } finally {
      if (originalApiBase === undefined) delete process.env.TELEGRAM_API_BASE_URL;
      else process.env.TELEGRAM_API_BASE_URL = originalApiBase;
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 60_000);
});
