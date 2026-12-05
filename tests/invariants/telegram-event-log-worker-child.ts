import type { SupabaseClient } from "@supabase/supabase-js";

import { registerHandler, type EventRow, type HandlerResult } from "@/lib/event-log/dispatcher";
import { drainEventLog } from "@/lib/event-log/drain";
import { runEventLogDrainLoop } from "@/lib/event-log/drain-loop";
import { createTelegramInboundEventHandler } from "@/lib/channels/telegram/inbound-event.handler";
import { processarEntradaDoCanal } from "@/app/api/v1/webhooks/_entrada-do-canal";
import { execFileSync } from "node:child_process";

const container = process.env.TEST_DB_CONTAINER;
const database = process.env.TEST_DB_DATABASE ?? "postgres";
if (!container) throw new Error("TEST_DB_CONTAINER is required for isolated recovery test");
if (!/^[a-z][a-z0-9_]{0,62}$/.test(database)) {
  throw new Error("TEST_DB_DATABASE is not a valid isolated database name");
}

function sql(value: string): string {
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      container,
      "psql",
      "-U",
      "postgres",
      "-d",
      database,
      "-v",
      "ON_ERROR_STOP=1",
      "-tA",
      "-c",
      value,
    ],
    { encoding: "utf8" },
  ).trim();
}

function quote(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value))
    return `array[${value.map((item) => `'${String(item).replace(/'/g, "''")}'`).join(",")}]::text[]`;
  if (typeof value === "object") return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
  return `'${String(value).replace(/'/g, "''")}'`;
}

type Result = { data: unknown; error: { message: string } | null };

class Query implements PromiseLike<Result> {
  private mode: "select" | "update" = "select";
  private columns = "*";
  private values: Record<string, unknown> = {};
  private filters: string[] = [];
  private ordering = "";
  private rowLimit = "";
  is(column: string, value: unknown): this {
    this.filters.push(value === null ? `${column} is null` : `${column} is not null`);
    return this;
  }

  constructor(private readonly table: string) {}
  select(columns: string): this {
    this.columns = columns;
    return this;
  }
  update(values: Record<string, unknown>): this {
    this.mode = "update";
    this.values = values;
    return this;
  }
  insert(values: Record<string, unknown>): this {
    this.mode = "insert";
    this.values = values;
    return this;
  }
  eq(column: string, value: unknown): this {
    this.filters.push(`${column} = ${quote(value)}`);
    return this;
  }
  lt(column: string, value: unknown): this {
    this.filters.push(`${column} < ${quote(value)}`);
    return this;
  }
  in(column: string, values: unknown[]): this {
    this.filters.push(`${column} in (${values.map(quote).join(",")})`);
    return this;
  }
  or(expression: string): this {
    const clauses = expression.split(",").map((part) => {
      const [column, operator, ...rest] = part.split(".");
      const value = rest.join(".");
      if (operator === "is" && value === "null") return `${column} is null`;
      if (operator === "lte") return `${column} <= ${quote(value)}`;
      throw new Error(`unsupported event-log recovery filter: ${part}`);
    });
    this.filters.push(`(${clauses.join(" or ")})`);
    return this;
  }
  order(column: string, options?: { ascending?: boolean }): this {
    this.ordering = ` order by ${column} ${options?.ascending === false ? "desc" : "asc"}`;
    return this;
  }
  limit(count: number): this {
    this.rowLimit = ` limit ${count}`;
    return this;
  }
  async maybeSingle(): Promise<{ data: unknown; error: { message: string } | null }> {
    const result = await this.execute();
    const rows = result.data as unknown[] | null;
    return { ...result, data: rows?.[0] ?? null };
  }

  private async execute(): Promise<Result> {
    try {
      const where = this.filters.length ? ` where ${this.filters.join(" and ")}` : "";
      const statement =
        this.mode === "select"
          ? `select coalesce(json_agg(row_to_json(q)), '[]') from (select ${this.columns} from public.${this.table}${where}${this.ordering}${this.rowLimit}) q`
          : this.mode === "insert"
            ? `with inserted as (insert into public.${this.table} (${Object.keys(this.values).join(
                ",",
              )}) values (${Object.values(this.values).map(quote).join(",")}) returning ${this.columns}) select coalesce(json_agg(inserted), '[]') from inserted`
            : `with changed as (update public.${this.table} set ${Object.entries(this.values)
                .map(([key, value]) => `${key}=${quote(value)}`)
                .join(
                  ",",
                )}${where} returning ${this.columns}) select coalesce(json_agg(changed), '[]') from changed`;
      return { data: JSON.parse(sql(statement)), error: null };
    } catch (error) {
      return {
        data: null,
        error: { message: String((error as { stderr?: string }).stderr ?? error) },
      };
    }
  }

  then<TResult1 = Result, TResult2 = never>(
    onfulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }
}

const admin = { from: (table: string) => new Query(table) } as unknown as SupabaseClient;
Object.assign(admin, {
  async rpc(functionName: string, args: Record<string, unknown>) {
    const signatures: Record<string, string[]> = {
      fn_upsert_telegram_contact: ["p_org", "p_identity", "p_display_name"],
      fn_upsert_telegram_conversation: [
        "p_org",
        "p_contact",
        "p_session",
        "p_provider_conversation_id",
      ],
      fn_mark_conversation_message: ["p_conv", "p_direction", "p_preview", "p_at"],
    };
    const params = signatures[functionName];
    if (!params) throw new Error(`unsupported Telegram worker RPC: ${functionName}`);
    const named = params.map((name) => `${name} => ${quote(args[name])}`).join(",");
    const value = sql(`select public.${functionName}(${named})::text`);
    if (functionName === "fn_upsert_telegram_contact") {
      // Isolate CRM automations while keeping the actual Telegram contact RPC
      // and message persistence in this cross-process database invariant.
      sql(`update public.contacts set is_personal=true where id=${quote(value)}::uuid`);
    }
    return { data: value || null, error: null };
  },
});
const mode = process.argv[2];
const handlerKey = "telegram-recovery-process-test";

if (mode === "telegram" || mode === "telegram-valid" || mode === "telegram-reaper") {
  registerHandler(createTelegramInboundEventHandler(() => admin as never));
} else if (mode === "batch-limit") {
  registerHandler({
    key: "test.telegram-batch-capped",
    events: ["test.telegram_batch_capped"],
    naOrgParada: "roda",
    batchLimit: 25,
    async handle() {
      return { consumer_key: "test.telegram-batch-capped", status: "ok" };
    },
  });
  registerHandler({
    key: "test.telegram-batch-unlimited",
    events: ["test.telegram_batch_unlimited"],
    naOrgParada: "roda",
    async handle() {
      return { consumer_key: "test.telegram-batch-unlimited", status: "ok" };
    },
  });
} else if (mode !== "route-accepted")
  registerHandler({
    key: handlerKey,
    events: ["test.telegram_process_recovery"],
    naOrgParada: "roda",
    async handle(_row: EventRow): Promise<HandlerResult> {
      if (mode === "crash") {
        process.stdout.write("HANDLER_STARTED\n");
        return new Promise(() => {
          setInterval(() => undefined, 1_000);
        });
      }
      if (mode === "retry-safe-diagnostic")
        return {
          consumer_key: handlerKey,
          status: "retry",
          retry_at: new Date(Date.now() + 60_000).toISOString(),
          detail: "provider token MUST_NOT_BE_PERSISTED",
          safe_diagnostic: "safe retry\nwaiting for next attempt",
        };
      if (mode === "retry-no-diagnostic")
        return {
          consumer_key: handlerKey,
          status: "retry",
          retry_at: new Date(Date.now() + 60_000).toISOString(),
          detail: "provider token MUST_NOT_BE_PERSISTED",
        };
      if (mode === "concurrent") {
        process.stdout.write("CONCURRENT_HANDLER_STARTED\n");
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        process.stdout.write("CONCURRENT_HANDLER_FINISHED\n");
        return { consumer_key: handlerKey, status: "ok" };
      }
      process.stdout.write("RECOVERY_HANDLER_STARTED\n");
      return { consumer_key: handlerKey, status: "ok" };
    },
  });

const controller = new AbortController();
const logger = {
  info() {},
  warn() {},
  error(...args: unknown[]) {
    process.stderr.write(`${String(args[0])}\n`);
  },
};

async function main(): Promise<void> {
  if (mode === "telegram-reaper") {
    await drainEventLog(admin, { limit: 0 });
    process.stdout.write("TELEGRAM_REAPER_COMPLETED\n");
    return;
  }
  if (mode === "route-accepted") {
    const session = JSON.parse(process.env.TEST_TELEGRAM_SESSION ?? "null") as Record<
      string,
      unknown
    > | null;
    const rawBody = process.env.TEST_TELEGRAM_BODY;
    const secret = "synthetic-secret-for-independent-crash-test";
    if (!session || !rawBody) throw new Error("test Telegram route inputs are missing");
    const response = await processarEntradaDoCanal(
      admin,
      {
        sessao: session as never,
        rawBody,
        headers: new Headers({ "x-telegram-bot-api-secret-token": secret }),
        secret,
        requestId: "process-crash-after-http-200",
      },
      { scheduleAfterResponse() {} },
    );
    if (response.status !== 200) throw new Error(`route returned HTTP ${response.status}`);
    process.stdout.write("HTTP_ACCEPTED_200_WITHOUT_AFTER\n");
    await new Promise(() => setInterval(() => undefined, 1_000));
    return;
  }
  await runEventLogDrainLoop(
    {
      intervalMs: 1,
      idleIntervalMs: 1,
      idleMaxMs: 1,
      staleSweepMs: 1,
      batchSize: mode === "batch-limit" ? 50 : 10,
    },
    logger,
    controller.signal,
    {
      deps: { admin, drainEventLog },
      sinal: {
        inicioDoTick() {},
        async dormir() {
          controller.abort();
        },
      } as never,
    },
  );
  if (
    mode === "telegram" ||
    mode === "telegram-valid" ||
    mode === "retry-safe-diagnostic" ||
    mode === "retry-no-diagnostic"
  )
    process.stdout.write("TELEGRAM_HANDLER_DRAINED\n");
  if (mode === "batch-limit") process.stdout.write("BATCH_LIMIT_DRAINED\n");
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
