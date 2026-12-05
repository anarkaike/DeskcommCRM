import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { GOV_ORG, seedGov, sql } from "./gov-helpers";

function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

type ChildExit = { code: number | null; signal: NodeJS.Signals | null };
type ChildState = {
  output: string;
  listeners: Set<() => void>;
  closed: Promise<ChildExit>;
};
const childStates = new WeakMap<ReturnType<typeof spawn>, ChildState>();

function startChild(
  mode:
    | "crash"
    | "recover"
    | "concurrent"
    | "telegram"
    | "telegram-valid"
    | "telegram-reaper"
    | "batch-limit"
    | "retry-safe-diagnostic"
    | "retry-no-diagnostic",
) {
  const script = fileURLToPath(new URL("./telegram-event-log-worker-child.ts", import.meta.url));
  // Run the TypeScript loader in this PID. The `tsx` CLI can fork a Node child
  // that inherits stdio, so SIGKILL on the CLI parent leaves the real worker
  // alive and the child's `close` event waiting forever.
  const child = spawn(process.execPath, ["--import", "tsx", script, mode], {
    cwd: process.cwd(),
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const listeners = new Set<() => void>();
  let output = "";
  let resolveClosed!: (result: ChildExit) => void;
  let rejectClosed!: (error: Error) => void;
  const closed = new Promise<ChildExit>((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
  });
  const state: ChildState = { output, listeners, closed };
  childStates.set(child, state);
  const append = (chunk: Buffer) => {
    output += chunk.toString();
    state.output = output;
    for (const listener of listeners) listener();
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  child.once("error", (error) => rejectClosed(error));
  child.once("close", (code, signal) => resolveClosed({ code, signal }));
  return child;
}

async function waitForOutput(child: ReturnType<typeof startChild>, marker: string): Promise<void> {
  const state = childStates.get(child);
  if (!state) throw new Error("worker child was not registered");
  const fail = () => new Error(`worker did not emit ${marker}; output=${state.output}`);
  if (state.output.includes(marker)) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      state.listeners.delete(check);
      reject(fail());
    }, 20_000);
    const check = () => {
      if (state.output.includes(marker)) {
        clearTimeout(timer);
        state.listeners.delete(check);
        resolve();
      }
    };
    state.listeners.add(check);
    void state.closed.then(
      () => {
        check();
        if (!state.output.includes(marker)) {
          clearTimeout(timer);
          state.listeners.delete(check);
          reject(fail());
        }
      },
      (error) => {
        clearTimeout(timer);
        state.listeners.delete(check);
        reject(error);
      },
    );
    check();
  });
}

async function waitForExit(
  child: ReturnType<typeof startChild>,
): Promise<ChildExit & { output: string }> {
  const state = childStates.get(child);
  if (!state) throw new Error("worker child was not registered");
  return { ...(await state.closed), output: state.output };
}

describe("Telegram event_log recovery across worker process death", () => {
  it("runs the production Telegram consumer in a separate worker process", async () => {
    seedGov();
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const eventId = sql(`with session as (
        insert into public.channel_sessions
          (organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata)
        values (${literal(GOV_ORG)},'telegram',${literal(botId)},'Process test bot','WORKING',
          decode('00','hex'),'{}'::jsonb)
        returning id
      ), archive as (
        insert into public.webhook_events_log
          (organization_id,channel_session_id,provider,http_method,headers,raw_body,payload_parsed,
           status,valid_signature,attempts)
        select ${literal(GOV_ORG)},id,'telegram','POST','{}'::jsonb,
          '{"update_id":"invalid-for-contract"}','{"update_id":"invalid-for-contract"}'::jsonb,
          'received',true,0 from session
        returning id,channel_session_id
      ), event as (
        insert into public.event_log
          (organization_id,event_type,entity_kind,entity_id,payload,status)
        select ${literal(GOV_ORG)},'channel.update_received','webhook_event',archive.id,
          jsonb_build_object('webhook_event_id',archive.id::text),'pending' from archive
        returning id
      ) select id::text from event`);

    const child = startChild("telegram");
    await waitForOutput(child, "TELEGRAM_HANDLER_DRAINED");
    await expect(waitForExit(child)).resolves.toMatchObject({ code: 0, signal: null });

    expect(
      sql(`select status || ':' || (consumed_by @> array['channel-inbound.v1']::text[])
      from public.event_log where id=${literal(eventId)}`),
    ).toBe("done:true");
    expect(
      sql(`select status || ':' || valid_signature::text
      from public.webhook_events_log where id=(select entity_id from public.event_log where id=${literal(eventId)})`),
    ).toBe("error:true");
  }, 45_000);

  it("uses the Telegram retry policy through the eighth failed delivery, then dead-letters", async () => {
    seedGov();
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const updateId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const archiveId = sql(`with session as (insert into public.channel_sessions
        (organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata)
      values (${literal(GOV_ORG)},'telegram',${literal(botId)},'Retry policy bot','WORKING',
        decode('00','hex'),'{}'::jsonb) returning id)
      , archive as (insert into public.webhook_events_log
        (organization_id,channel_session_id,provider,http_method,headers,raw_body,payload_parsed,
         status,valid_signature,attempts)
      select ${literal(GOV_ORG)},id,'telegram','POST','{}'::jsonb,
        ${literal(JSON.stringify({ update_id: updateId }))},
        ${literal(JSON.stringify({ update_id: updateId }))}::jsonb,'received',true,0
      from session returning id)
      select id::text from archive`);
    const eventId = sql(`select id::text from public.event_log
      where event_type='channel.update_received' and entity_id=${literal(archiveId)}::uuid`);
    // Preserve the migration-produced retry metadata, but force a deterministic
    // handler contract error before any Telegram/provider or message operation.
    sql(`update public.event_log set payload=jsonb_build_object('webhook_event_id',gen_random_uuid()::text)
      where id=${literal(eventId)}::uuid;`);
    expect(
      sql(`select metadata->'retry_policy'->>'max_attempts'
      from public.event_log where id=${literal(eventId)}::uuid`),
    ).toBe("8");
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      sql(`update public.event_log set next_attempt_at=null
        where id=${literal(eventId)} and status='pending';`);
      const worker = startChild("telegram");
      await waitForOutput(worker, "TELEGRAM_HANDLER_DRAINED");
      await expect(waitForExit(worker)).resolves.toMatchObject({ code: 0, signal: null });
      expect(
        sql(`select status || ':' || attempts from public.event_log where id=${literal(eventId)}`),
      ).toBe(`${attempt === 8 ? "dead" : "pending"}:${attempt}`);
    }
  }, 45_000);

  it("uses the Telegram retry policy when reclaiming a stale processing claim", async () => {
    seedGov();
    const eventId = sql(`with created as (insert into public.event_log
      (organization_id,event_type,entity_kind,entity_id,payload,metadata,status,attempts,claim_token,updated_at)
      values (${literal(GOV_ORG)},'channel.update_received','webhook_event',gen_random_uuid(),
        '{"webhook_event_id":"invalid"}'::jsonb,
        '{"source":"telegram_webhook_backfill","retry_policy":{"max_attempts":8}}'::jsonb,
        'processing',4,'00000000-0000-4000-8000-000000000088',now() - interval '30 minutes')
      returning id) select id::text from created`);

    const child = startChild("telegram-reaper");
    await waitForOutput(child, "TELEGRAM_REAPER_COMPLETED");
    await expect(waitForExit(child)).resolves.toMatchObject({ code: 0, signal: null });

    expect(
      sql(`select status || ':' || attempts || ':' || (claim_token is null)::text
        from public.event_log where id=${literal(eventId)}`),
    ).toBe("pending:5:true");
  }, 45_000);

  it.each([
    ["retry-safe-diagnostic", "safe retry waiting for next attempt"],
    ["retry-no-diagnostic", null],
  ] as const)("persists only an explicitly safe retry diagnostic (%s)", async (mode, expected) => {
    seedGov();
    const eventId = sql(`with inserted as (insert into public.event_log
      (organization_id,event_type,entity_kind,payload,status)
      values (${literal(GOV_ORG)},'test.telegram_process_recovery','test','{}'::jsonb,'pending')
      returning id) select id::text from inserted`);

    const child = startChild(mode);
    await waitForOutput(child, "TELEGRAM_HANDLER_DRAINED");
    await expect(waitForExit(child)).resolves.toMatchObject({ code: 0, signal: null });

    expect(
      sql(`select status || ':' || attempts || ':' || coalesce(last_error,'<null>')
        from public.event_log where id=${literal(eventId)}`),
    ).toBe(`pending:0:${expected ?? "<null>"}`);
    expect(sql(`select coalesce(last_error,'') from public.event_log where id=${literal(eventId)}`)).not.toContain(
      "MUST_NOT_BE_PERSISTED",
    );
  }, 45_000);

  it("applies a per-type cap without reducing the global batch size", async () => {
    seedGov();
    sql(`insert into public.event_log
      (organization_id,event_type,entity_kind,payload,status,created_at)
      select ${literal(GOV_ORG)},'test.telegram_batch_capped','test','{}'::jsonb,'pending',
        now()-interval '1 minute' from generate_series(1,30);`);
    sql(`insert into public.event_log
      (organization_id,event_type,entity_kind,payload,status)
      select ${literal(GOV_ORG)},'test.telegram_batch_unlimited','test','{}'::jsonb,'pending'
      from generate_series(1,30);`);

    const child = startChild("batch-limit");
    await waitForOutput(child, "BATCH_LIMIT_DRAINED");
    await expect(waitForExit(child)).resolves.toMatchObject({ code: 0, signal: null });

    expect(
      sql(`select count(*) from public.event_log
        where organization_id=${literal(GOV_ORG)} and event_type='test.telegram_batch_capped'
          and status='done' and consumed_by @> array['test.telegram-batch-capped']::text[]`),
    ).toBe("25");
    expect(
      sql(`select count(*) from public.event_log
        where organization_id=${literal(GOV_ORG)} and event_type='test.telegram_batch_capped'
          and status='pending'`),
    ).toBe("5");
    expect(
      sql(`select count(*) from public.event_log
        where organization_id=${literal(GOV_ORG)} and event_type='test.telegram_batch_unlimited'
          and status='done' and consumed_by @> array['test.telegram-batch-unlimited']::text[]`),
    ).toBe("25");
    expect(
      sql(`select count(*) from public.event_log
        where organization_id=${literal(GOV_ORG)} and event_type='test.telegram_batch_unlimited'
          and status='pending'`),
    ).toBe("5");
  }, 45_000);

  it("does not route Telegram through the legacy pre-accepted provider pipeline", async () => {
    seedGov();
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const chatId = `${Math.floor(Math.random() * 1_000_000_000)}`;
    const updateId = Date.now();
    const messageId = updateId + 1;
    const rawBody = JSON.stringify({
      update_id: updateId,
      message: {
        message_id: messageId,
        date: Math.floor(Date.now() / 1_000),
        text: "synthetic worker process inbound",
        chat: { id: chatId, type: "private" },
        from: { id: chatId, is_bot: false, first_name: "Synthetic" },
      },
    });
    const eventId = sql(`with session as (
        insert into public.channel_sessions
          (organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata)
        values (${literal(GOV_ORG)},'telegram',${literal(botId)},'Process test bot','WORKING',
          decode('00','hex'),'{}'::jsonb)
        returning id
      ), archive as (
        insert into public.webhook_events_log
          (organization_id,channel_session_id,provider,http_method,headers,raw_body,payload_parsed,
           status,valid_signature,attempts)
        select ${literal(GOV_ORG)},id,'telegram','POST','{}'::jsonb,
          ${literal(rawBody)},${literal(JSON.stringify(JSON.parse(rawBody)))}::jsonb,
          'received',true,0 from session
        returning id
      ), event as (
        insert into public.event_log
          (organization_id,event_type,entity_kind,entity_id,payload,status)
        select ${literal(GOV_ORG)},'channel.update_received','webhook_event',archive.id,
          jsonb_build_object('webhook_event_id',archive.id::text),'pending' from archive
        returning id
      ) select id::text from event`);

    const child = startChild("telegram-valid");
    await waitForOutput(child, "TELEGRAM_HANDLER_DRAINED");
    await expect(waitForExit(child)).resolves.toMatchObject({ code: 0, signal: null });

    expect(
      sql(`select status || ':' || (consumed_by @> array['channel-inbound.v1']::text[])
        from public.event_log where id=${literal(eventId)}`),
    ).toBe("done:true");
    expect(
      sql(`select status || ':' || error_message from public.webhook_events_log
        where id=(select entity_id from public.event_log where id=${literal(eventId)})`),
    ).toBe("error:canal não responde antes de processar");
    expect(
      sql(`select count(*) from public.messages where organization_id=${literal(GOV_ORG)}
        and external_id=${literal(`tg:${botId}:${chatId}:${messageId}`)}`),
    ).toBe("0");
  }, 45_000);

  it("reclaims a real processing claim after SIGKILL and finishes through the core drain loop", async () => {
    seedGov();
    const eventId = sql(`with created as (insert into public.event_log
      (organization_id,event_type,entity_kind,payload,status)
      values (${literal(GOV_ORG)},'test.telegram_process_recovery','test','{}'::jsonb,'pending')
      returning id) select id::text from created`);

    const doomed = startChild("crash");
    try {
      await waitForOutput(doomed, "HANDLER_STARTED");
      const beforeKill = sql(`select status from public.event_log where id=${literal(eventId)}`);
      expect(beforeKill).toBe("processing");
      doomed.kill("SIGKILL");
      await expect(waitForExit(doomed)).resolves.toMatchObject({ code: null, signal: "SIGKILL" });
    } finally {
      if (doomed.exitCode === null && doomed.signalCode === null) {
        doomed.kill("SIGKILL");
        await waitForExit(doomed);
      }
    }

    sql(`begin;
      alter table public.event_log disable trigger trg_event_log_touch;
      update public.event_log set updated_at=now() - interval '11 minutes'
        where id=${literal(eventId)} and status='processing';
      alter table public.event_log enable trigger trg_event_log_touch;
      commit;`);

    const recovering = startChild("recover");
    await waitForOutput(recovering, "RECOVERY_HANDLER_STARTED");
    await expect(waitForExit(recovering)).resolves.toMatchObject({ code: 0, signal: null });

    expect(
      sql(`select status || ':' || attempts || ':' || (consumed_by @> array['telegram-recovery-process-test']::text[])
        from public.event_log where id=${literal(eventId)}`),
    ).toBe("done:1:true");
  }, 45_000);

  it("does not let a second process claim an event while the first consumer is running", async () => {
    seedGov();
    const eventId = sql(`with created as (insert into public.event_log
      (organization_id,event_type,entity_kind,payload,status)
      values (${literal(GOV_ORG)},'test.telegram_process_recovery','test','{}'::jsonb,'pending')
      returning id) select id::text from created`);

    const first = startChild("concurrent");
    await waitForOutput(first, "CONCURRENT_HANDLER_STARTED");
    const second = startChild("recover");
    const secondResult = await waitForExit(second);

    expect(secondResult).toMatchObject({ code: 0, signal: null });
    expect(secondResult.output).not.toContain("RECOVERY_HANDLER_STARTED");
    expect(sql(`select status from public.event_log where id=${literal(eventId)}`)).toBe(
      "processing",
    );

    const firstResult = await waitForExit(first);
    expect(firstResult).toMatchObject({ code: 0, signal: null });
    expect(firstResult.output).toContain("CONCURRENT_HANDLER_FINISHED");
    expect(
      sql(`select status || ':' || attempts || ':' || (consumed_by @> array['telegram-recovery-process-test']::text[])
      from public.event_log where id=${literal(eventId)}`),
    ).toBe("done:0:true");
  }, 45_000);
});
