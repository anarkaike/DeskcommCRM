import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

const rollbackSql = readFileSync(
  new URL("../../scripts/fork/telegram-rehydrate-legacy-queue.sql", import.meta.url),
  "utf8",
);
const restoreLegacyIdsSql = readFileSync(
  new URL("../../scripts/fork/telegram-restore-legacy-extension-ids.sql", import.meta.url),
  "utf8",
);
const rekeyToCanonicalSql = readFileSync(
  new URL(
    "../../supabase/migrations/20261129180000_9727_telegram_extension_ids_to_sessions.sql",
    import.meta.url,
  ),
  "utf8",
);

beforeAll(() => {
  // The old application keyed every extension by telegram_bot_connections.id.
  // Rehearse the real additive rollback script, not a queue-only test shortcut.
  sql(restoreLegacyIdsSql);
});

function criaFixture(suffix: string): { org: string; connection: string; session: string } {
  const unique = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
  const slug = `telegram-rollback-${suffix}-${unique}`;
  sql(`
    insert into public.organizations (slug, legal_name, display_name)
    values ('${slug}', 'Telegram Rollback Test', 'Telegram Rollback Test');
  `);
  const org = sql(`select id from public.organizations where slug = '${slug}'`).trim();
  const connection = sql(`
    with inserted as (insert into public.telegram_bot_connections (
      organization_id, telegram_bot_id, display_name, token_encrypted, token_last4, status
    ) values ('${org}', '${unique}', 'Rollback Fixture', '\\x00'::bytea, '4321', 'configured')
    returning id)
    select id from inserted;
  `).trim();
  const session = sql(`
    with inserted as (insert into public.channel_sessions (
      organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
      webhook_secret_encrypted, engine, phone_number, waha_session_name
    ) values ('${org}', 'telegram', '${connection}',
      (select telegram_bot_id from public.telegram_bot_connections where id = '${connection}'),
      '\\x00'::bytea, null, null, null)
    returning id)
    select id from inserted;
  `).trim();
  return { org, connection, session };
}

function criaArquivoRecebido(org: string, session: string, updateId: number): string {
  return sql(`
    with inserted as (insert into public.webhook_events_log (
      organization_id, channel_session_id, provider, raw_body, payload_parsed,
      valid_signature, external_id, status, event_type
    ) values (
      '${org}', '${session}', 'telegram', '{"update_id":${updateId}}',
      '{"update_id":${updateId},"message":{"text":"rollback"}}',
      true, 'tg:${updateId}', 'received', 'telegram.update.message'
    ) returning id)
    select id::text from inserted;
  `).trim();
}

function criaSegundaConexao(org: string): { connection: string; session: string } {
  const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
  const connection = sql(`with inserted as (insert into public.telegram_bot_connections (
      organization_id, telegram_bot_id, display_name, token_encrypted, token_last4, status
    ) values ('${org}', '${botId}', 'Second rollback bot', decode('00','hex'), '6789', 'configured')
    returning id) select id::text from inserted`).trim();
  const session = sql(`with inserted as (insert into public.channel_sessions (
      organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
      webhook_secret_encrypted, engine, phone_number, waha_session_name
    ) values ('${org}', 'telegram', '${connection}', '${botId}',
      decode('00','hex'), null, null, null)
    returning id) select id::text from inserted`).trim();
  return { connection, session };
}

describe("Telegram: reidratação idempotente no rollback de aplicação", () => {
  it("restaura pendências e deferred sem reintroduzir eventos concluídos", () => {
    const { org, session } = criaFixture("roundtrip");
    sql(`
      insert into public.webhook_events_log (
        organization_id, channel_session_id, provider, raw_body, payload_parsed,
        valid_signature, external_id, status, attempts, error_message, event_type, received_at
      ) values
        ('${org}', '${session}', 'telegram', '{"update_id":501}', '{"update_id":501,"message":{"text":"pendente"}}',
          true, 'tg:501', 'received', 2, 'transient_error', 'telegram.update.message', '2026-11-28T10:00:00Z'),
        ('${org}', '${session}', 'telegram', '{"update_id":502}', '{"update_id":502,"my_chat_member":{}}',
          true, 'tg:502', 'error', 1, 'telegram_legacy_deferred_waiting_for_activation',
          'telegram.legacy.deferred.my_chat_member', '2026-11-28T10:01:00Z'),
        ('${org}', '${session}', 'telegram', '{"update_id":503}', '{"update_id":503,"message":{"text":"done"}}',
          true, 'tg:503', 'processed', 1, null, 'telegram.update.message', '2026-11-28T10:02:00Z');
    `);

    sql(rollbackSql);
    sql(rollbackSql);

    expect(
      sql(`select update_id || ':' || status || ':' || attempts
        from public.telegram_webhook_updates where organization_id = '${org}' order by update_id`),
    ).toBe("501:pending:2\n502:deferred:1");
    expect(
      sql(`select count(*) from public.telegram_webhook_updates
        where organization_id = '${org}' and update_id = 503`),
    ).toBe("0");
  });

  it("preserva o mesmo update_id recebido por dois bots diferentes", () => {
    const { org, connection: firstConnection, session: firstSession } = criaFixture("two-bots");
    const { connection: secondConnection, session: secondSession } = criaSegundaConexao(org);
    const updateId = 880;
    criaArquivoRecebido(org, firstSession, updateId);
    criaArquivoRecebido(org, secondSession, updateId);

    sql(rollbackSql);

    expect(
      sql(`select count(*) from public.telegram_webhook_updates
      where organization_id='${org}' and update_id=${updateId}`),
    ).toBe("2");
    expect(
      sql(`select count(distinct connection_id) from public.telegram_webhook_updates
      where organization_id='${org}' and update_id=${updateId}`),
    ).toBe("2");
    expect(
      sql(`select count(*) from public.telegram_webhook_updates
      where organization_id='${org}' and update_id=${updateId}
        and connection_id in ('${firstConnection}','${secondConnection}')`),
    ).toBe("2");
  });

  it.each([
    ["processing", "telegram_rollback_event_processing_active"],
    ["done", "telegram_rollback_event_completed_archive_open"],
    ["dead", "telegram_rollback_event_dead_letter_requires_review"],
  ] as const)(
    "falha fechada quando o arquivo recebido está pareado a evento core %s",
    (coreStatus, diagnostic) => {
      const { org, session } = criaFixture(`core-${coreStatus}`);
      const archiveId = criaArquivoRecebido(org, session, 800 + coreStatus.length);
      const eventId = sql(`select id::text from public.event_log
        where organization_id='${org}' and event_type='channel.update_received'
          and entity_kind='webhook_event' and entity_id='${archiveId}'`).trim();
      expect(eventId).not.toBe("");
      const claimToken = coreStatus === "processing" ? `'${randomUUID()}'` : "null";
      sql(
        `update public.event_log set status='${coreStatus}', claim_token=${claimToken} where id='${eventId}'`,
      );

      expect(() => sql(rollbackSql)).toThrow(new RegExp(diagnostic));
      expect(
        sql(`select count(*) from public.telegram_webhook_updates
        where organization_id='${org}'`),
      ).toBe("0");
      expect(sql(`select status from public.webhook_events_log where id='${archiveId}'`)).toBe(
        "received",
      );
      // A processing archive is a global rollback blocker; remove this synthetic
      // fixture so randomized cases do not contaminate each other.
      sql(`delete from public.event_log where id='${eventId}';
        delete from public.webhook_events_log where id='${archiveId}';`);
    },
  );

  it("aborta tudo quando a ligação sessão→bot está ausente", () => {
    const { org } = criaFixture("unmapped");
    sql(`
      insert into public.webhook_events_log (
        organization_id, channel_session_id, provider, raw_body, payload_parsed,
        valid_signature, status, event_type
      ) values (
        '${org}', null, 'telegram', '{"update_id":601}', '{"update_id":601,"message":{}}',
        true, 'received', 'telegram.update.message'
      );
    `);

    expect(() => sql(rollbackSql)).toThrow(/telegram_rollback_candidate_invalid/);
    expect(
      sql(`select count(*) from public.telegram_webhook_updates where organization_id = '${org}'`),
    ).toBe("0");
    // The operator script intentionally scans the whole archive and fails closed
    // on any unmapped row, so remove this negative fixture before the next case.
    sql(`delete from public.webhook_events_log where organization_id = '${org}'`);
  });

  it("aborta se o bot já tem o mesmo update_id com payload divergente", () => {
    const { org, connection, session } = criaFixture("collision");
    sql(`
      insert into public.telegram_webhook_updates (
        organization_id, connection_id, update_id, update_type, payload, status
      ) values ('${org}', '${connection}', 701, 'message', '{"update_id":701,"message":{"text":"legacy"}}', 'pending');
      insert into public.webhook_events_log (
        organization_id, channel_session_id, provider, raw_body, payload_parsed,
        valid_signature, status, event_type
      ) values (
        '${org}', '${session}', 'telegram', '{"update_id":701}',
        '{"update_id":701,"message":{"text":"different"}}', true, 'received', 'telegram.update.message'
      );
    `);

    expect(() => sql(rollbackSql)).toThrow(/telegram_rollback_existing_update_conflict/);
    expect(
      sql(`select payload -> 'message' ->> 'text' from public.telegram_webhook_updates
        where organization_id = '${org}' and update_id = 701`),
    ).toBe("legacy");
  });

  it("aborta quando duas linhas do arquivo colidem na mesma chave de reidratação", () => {
    const { org, session } = criaFixture("duplicate-candidates");
    sql(`
      set session_replication_role = replica;
      insert into public.webhook_events_log (
        organization_id, channel_session_id, provider, raw_body, payload_parsed,
        valid_signature, external_id, status, event_type
      ) values
        ('${org}', '${session}', 'telegram', '{"update_id":711}', '{"update_id":711,"message":{"text":"first"}}',
          true, 'tg:duplicate:711:first', 'received', 'telegram.update.message'),
        ('${org}', '${session}', 'telegram', '{"update_id":711}', '{"update_id":711,"message":{"text":"second"}}',
          true, 'tg:duplicate:711:second', 'received', 'telegram.update.message');
      set session_replication_role = origin;
    `);

    expect(() => sql(rollbackSql)).toThrow(/telegram_rollback_duplicate_candidates/);
    expect(
      sql(`select count(*) from public.telegram_webhook_updates
        where organization_id='${org}' and update_id=711`),
    ).toBe("0");
    sql(`delete from public.webhook_events_log where organization_id='${org}';`);
  });

  it("recusa a linha legada existente quando o status diverge do arquivo", () => {
    const { org, connection, session } = criaFixture("queue-state-conflict");
    sql(`
      insert into public.webhook_events_log (
        organization_id, channel_session_id, provider, raw_body, payload_parsed,
        valid_signature, external_id, status, event_type, received_at
      ) values (
        '${org}', '${session}', 'telegram', '{"update_id":712}',
        '{"update_id":712,"message":{"text":"same"}}', true, 'tg:state:712',
        'received', 'telegram.update.message', '2026-11-28T10:03:00Z'
      );
      insert into public.telegram_webhook_updates (
        organization_id, connection_id, update_id, update_type, payload,
        status, attempts, last_error, received_at
      ) select '${org}', '${connection}', 712, 'message',
        '{"update_id":712,"message":{"text":"same"}}', 'processed', 0, null, received_at
        from public.webhook_events_log where organization_id='${org}' and external_id='tg:state:712';
    `);

    const legacyBefore = sql(`select to_jsonb(u)::text from public.telegram_webhook_updates u
      where organization_id='${org}' and connection_id='${connection}' and update_id=712`);
    expect(() => sql(rollbackSql)).toThrow(/telegram_rollback_existing_update_conflict/);
    expect(
      sql(`select to_jsonb(u)::text from public.telegram_webhook_updates u
        where organization_id='${org}' and connection_id='${connection}' and update_id=712`),
    ).toBe(legacyBefore);
  });

  it("usa o RPC de alias restaurado para que a versão antiga grave permissões no ID antigo", () => {
    const { org, connection, session } = criaFixture("legacy-rpc");
    const actor = sql(`with inserted as (
      insert into auth.users (id, email)
      values (gen_random_uuid(), 'telegram-rollback-${Date.now()}@invariant.test')
      returning id
    ) select id::text from inserted`).trim();
    sql(`select public.fn_telegram_bot_save_bindings(
      '${org}', '${connection}',
      '[{"surface":"inbox","capabilities":["receive_messages"]}]'::jsonb,
      '${actor}'
    )`);

    expect(
      sql(`select count(*) from public.telegram_bot_bindings
        where organization_id='${org}' and connection_id='${connection}' and surface='inbox'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.telegram_bot_surface_capabilities
        where organization_id='${org}' and connection_id='${connection}'
          and surface='inbox' and capability='receive_messages'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.telegram_bot_bindings
        where organization_id='${org}' and connection_id='${session}'`),
    ).toBe("0");
  });

  it("restaura o pareamento de operador pelo ID antigo do bot", () => {
    const { org, connection, session } = criaFixture("legacy-pairing-rpc");
    const actor = sql(`with inserted as (
      insert into auth.users (id, email)
      values (gen_random_uuid(), 'telegram-pairing-rollback-${Date.now()}@invariant.test')
      returning id
    ) select id::text from inserted`).trim();
    const codeHash = "c".repeat(64);
    const telegramUserId = "987654321";
    sql(`
      update public.channel_sessions set status='WORKING' where id='${session}';
      insert into public.user_organizations (organization_id, user_id, role, accepted_at)
      values ('${org}', '${actor}', 'agent', now());
      insert into public.telegram_bot_bindings (organization_id, connection_id, surface)
      values ('${org}', '${connection}', 'human_cases');
      insert into public.telegram_bot_surface_capabilities (
        organization_id, connection_id, surface, capability
      ) values
        ('${org}', '${connection}', 'human_cases', 'read_cases'),
        ('${org}', '${connection}', 'human_cases', 'reply_to_cases');
      insert into public.telegram_case_pairing_challenges (
        organization_id, connection_id, user_id, code_hash, expires_at
      ) values ('${org}', '${connection}', '${actor}', '${codeHash}', now() + interval '5 minutes');
    `);

    expect(
      sql(`select public.fn_telegram_case_operator_pair(
        '${org}'::uuid, '${connection}'::uuid, '${codeHash}', '${telegramUserId}'
      )::text`),
    ).toBe(actor);
    expect(
      sql(`select telegram_user_id from public.telegram_case_operators
        where organization_id='${org}' and connection_id='${connection}' and revoked_at is null`),
    ).toBe(telegramUserId);
    expect(
      sql(`select count(*) from public.telegram_case_operators
        where organization_id='${org}' and connection_id='${session}'`),
    ).toBe("0");
    expect(
      sql(`select consumed_at is not null from public.telegram_case_pairing_challenges
        where organization_id='${org}' and connection_id='${connection}' and code_hash='${codeHash}'`),
    ).toBe("t");
  });

  it("pode repetir a restauração de IDs legados sem duplicar nem perder bindings", () => {
    const { org, connection } = criaFixture("legacy-restore-idempotent");
    // Normalize the shared invariant database first: other randomized tests may
    // already have advanced it through the forward 9727 migration.
    sql(restoreLegacyIdsSql);
    sql(`
      insert into public.telegram_bot_bindings (organization_id, connection_id, surface)
      values ('${org}', '${connection}', 'inbox');
      insert into public.telegram_bot_surface_capabilities (
        organization_id, connection_id, surface, capability
      ) values ('${org}', '${connection}', 'inbox', 'receive_messages');
    `);

    sql(restoreLegacyIdsSql);
    sql(restoreLegacyIdsSql);

    expect(
      sql(`select count(*) from public.telegram_bot_bindings
        where organization_id='${org}' and connection_id='${connection}' and surface='inbox'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.telegram_bot_surface_capabilities
        where organization_id='${org}' and connection_id='${connection}'
          and surface='inbox' and capability='receive_messages'`),
    ).toBe("1");
  });

  it("reaplica o corte canônico 9727 após a fila legacy ser reidratada", () => {
    const sample =
      sql(`select u.organization_id::text || ':' || u.connection_id::text || ':' || s.id::text
      from public.telegram_webhook_updates u
      join public.channel_sessions s on s.organization_id = u.organization_id
        and s.telegram_bot_connection_id = u.connection_id
      order by u.received_at desc limit 1`).trim();
    expect(sample).not.toBe("");

    sql(rekeyToCanonicalSql);

    expect(
      sql(`select count(*) from public.telegram_webhook_updates u
        join public.channel_sessions s on s.organization_id = u.organization_id
          and s.provider = 'telegram' and s.id = u.connection_id`),
    ).toBe(sql("select count(*) from public.telegram_webhook_updates"));
    expect(
      sql(`select count(*) from public.telegram_webhook_updates u
        join public.channel_sessions s on s.organization_id = u.organization_id
          and s.telegram_bot_connection_id = u.connection_id`),
    ).toBe("0");
  });
});
