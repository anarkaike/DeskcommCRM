import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

const migration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129110000_9722_telegram_sessions_expand.sql",
    import.meta.url,
  ),
  "utf8",
);
const fkMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129120000_9723_telegram_extension_fks_to_sessions.sql",
    import.meta.url,
  ),
  "utf8",
);
const bindingsMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129130000_9724_telegram_bindings_core_session.sql",
    import.meta.url,
  ),
  "utf8",
);
const KEY_NAME = "nuvemshop_oauth_key";
const KEY = "telegram-expand-test-key-long-enough-for-aes256";

function seedKey() {
  sql(
    `insert into private.app_secrets(name,value) values ('${KEY_NAME}','${KEY}') on conflict(name) do update set value=excluded.value`,
  );
}

function org(slug: string) {
  sql(`insert into public.organizations(slug,legal_name,display_name)
    values ('${slug}','Telegram Expand Test','Telegram Expand Test')`);
  return sql(`select id::text from public.organizations where slug='${slug}'`);
}

function runMigration() {
  sql(`begin;\n${migration}\ncommit;`);
}

function runFkMigration() {
  sql(`begin;\n${fkMigration}\ncommit;`);
}

function runBindingsMigration() {
  sql(`begin;\n${bindingsMigration}\ncommit;`);
}

describe("Telegram: expand de conexão gerenciada para channel_sessions", () => {
  it("migra drafts sem sessão, mantém o UUID público e pode ser reaplicada", () => {
    seedKey();
    const slug = `telegram-expand-draft-${Date.now()}`;
    const orgId = org(slug);
    const botId = `${Date.now()}`;
    sql(`insert into public.telegram_bot_connections (
      organization_id,telegram_bot_id,bot_username,display_name,token_encrypted,token_last4,status
    ) values (
      '${orgId}','${botId}','draft_bot','Draft bot',public.fn_encrypt_oauth('synthetic-token-${botId}'),'${botId.slice(-4)}','draft'
    )`);
    const legacyId = sql(
      `select id::text from public.telegram_bot_connections where telegram_bot_id='${botId}'`,
    );

    runMigration();
    runMigration();

    expect(
      sql(`select id::text || ':' || telegram_bot_connection_id::text || ':' || provider || ':' || status || ':' || status_reason
      from public.channel_sessions where organization_id='${orgId}' and telegram_bot_connection_id='${legacyId}'`),
    ).toBe(`${legacyId}:${legacyId}:telegram:STOPPED:telegram_draft`);
    expect(
      sql(`select public.fn_decrypt_oauth(telegram_token_encrypted)
      from public.channel_sessions where organization_id='${orgId}' and telegram_bot_connection_id='${legacyId}'`),
    ).toBe(`synthetic-token-${botId}`);
    expect(
      sql(`select (metadata #>> '{telegram,bot_username}') || ':' || (metadata #>> '{telegram,token_last4}')
      from public.channel_sessions where organization_id='${orgId}' and telegram_bot_connection_id='${legacyId}'`),
    ).toBe(`draft_bot:${botId.slice(-4)}`);
  });

  it("adota sessão nativa existente sem trocar o UUID de conversas nem a credencial", () => {
    seedKey();
    const slug = `telegram-expand-adopt-${Date.now()}`;
    const orgId = org(slug);
    const botId = `${Date.now() + 1}`;
    const token = `synthetic-token-${botId}`;
    const encryptedToken = sql(`select encode(public.fn_encrypt_oauth('${token}'),'hex')`);
    sql(`insert into public.telegram_bot_connections (
      organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status
    ) values ('${orgId}','${botId}','Managed alias','\\x${encryptedToken}'::bytea,'${botId.slice(-4)}','configured')`);
    const legacyId = sql(
      `select id::text from public.telegram_bot_connections where telegram_bot_id='${botId}'`,
    );
    sql(`insert into public.channel_sessions (
      organization_id,provider,telegram_bot_id,telegram_token_encrypted,display_name,
      webhook_secret_encrypted,waha_session_name,engine,phone_number,status,status_reason
    ) values (
      '${orgId}','telegram','${botId}','\\x${encryptedToken}'::bytea,'Native session',
      public.fn_encrypt_oauth('native-webhook-secret'),null,null,null,'STOPPED','official_native'
    )`);
    const sessionId = sql(
      `select id::text from public.channel_sessions where telegram_bot_id='${botId}'`,
    );

    runMigration();

    expect(
      sql(`select id::text || ':' || telegram_bot_connection_id::text || ':' || display_name
      from public.channel_sessions where id='${sessionId}'`),
    ).toBe(`${sessionId}:${legacyId}:Native session`);
    expect(
      sql(
        `select count(*) from public.channel_sessions where organization_id='${orgId}' and provider='telegram'`,
      ),
    ).toBe("1");
    expect(
      sql(`select public.fn_decrypt_oauth(telegram_token_encrypted)
      from public.channel_sessions where id='${sessionId}'`),
    ).toBe(token);
  });

  it("preserva webhook ativo e segredo cifrado sem recifrar", () => {
    seedKey();
    const slug = `telegram-expand-active-${Date.now()}`;
    const orgId = org(slug);
    const botId = `${Date.now() + 4}`;
    const token = `synthetic-token-${botId}`;
    const webhookSecret = `synthetic-webhook-secret-${botId}`;
    const encryptedToken = sql(`select encode(public.fn_encrypt_oauth('${token}'),'hex')`);
    const encryptedWebhook = sql(
      `select encode(public.fn_encrypt_oauth('${webhookSecret}'),'hex')`,
    );
    sql(`insert into public.telegram_bot_connections (
      organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status,
      webhook_path_token,webhook_secret_encrypted
    ) values (
      '${orgId}','${botId}','Active bot','\\x${encryptedToken}'::bytea,'${botId.slice(-4)}','active',
      'synthetic-path-${botId}','\\x${encryptedWebhook}'::bytea
    )`);

    runMigration();

    expect(
      sql(`select status || ':' || coalesce(status_reason, '') || ':' || webhook_path_token
        from public.channel_sessions where organization_id='${orgId}' and telegram_bot_id='${botId}'`),
    ).toBe(`WORKING::synthetic-path-${botId}`);
    expect(
      sql(`select encode(webhook_secret_encrypted,'hex')
        from public.channel_sessions where organization_id='${orgId}' and telegram_bot_id='${botId}'`),
    ).toBe(encryptedWebhook);
    expect(
      sql(`select public.fn_decrypt_oauth(telegram_token_encrypted)
        from public.channel_sessions where organization_id='${orgId}' and telegram_bot_id='${botId}'`),
    ).toBe(token);
  });

  it("impede que dois bots compartilhem o mesmo caminho público de webhook", () => {
    seedKey();
    const slug = `telegram-expand-path-unique-${Date.now()}`;
    const orgId = org(slug);
    const sharedPath = `shared-path-${Date.now()}`;
    sql(`insert into public.channel_sessions (
      organization_id,provider,telegram_bot_id,telegram_token_encrypted,display_name,
      webhook_path_token,webhook_secret_encrypted,waha_session_name,engine,phone_number
    ) values (
      '${orgId}','telegram','${Date.now()}',public.fn_encrypt_oauth('token-one'),
      'First bot','${sharedPath}',public.fn_encrypt_oauth('secret-one'),null,null,null
    )`);

    let failure = "";
    try {
      sql(`insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,telegram_token_encrypted,display_name,
        webhook_path_token,webhook_secret_encrypted,waha_session_name,engine,phone_number
      ) values (
        '${orgId}','telegram','${Date.now() + 1}',public.fn_encrypt_oauth('token-two'),
        'Second bot','${sharedPath}',public.fn_encrypt_oauth('secret-two'),null,null,null
      )`);
    } catch (error) {
      failure = String((error as { stderr?: string }).stderr ?? error);
    }
    expect(failure).toMatch(/channel_sessions_webhook_path_token_unique|duplicate key/i);
  });

  it("move a FK da extensão para a sessão canônica preservando alias e vínculo", () => {
    seedKey();
    const slug = `telegram-expand-fk-${Date.now()}`;
    const orgId = org(slug);
    const botId = `${Date.now() + 5}`;
    sql(`insert into public.telegram_bot_connections (
      organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status
    ) values (
      '${orgId}','${botId}','FK bot',public.fn_encrypt_oauth('synthetic-token-${botId}'),'${botId.slice(-4)}','configured'
    )`);
    const legacyId = sql(
      `select id::text from public.telegram_bot_connections where telegram_bot_id='${botId}'`,
    );
    runMigration();
    sql(`insert into public.telegram_bot_bindings (organization_id,connection_id,surface)
      values ('${orgId}','${legacyId}','agent_tools')`);

    runFkMigration();
    runFkMigration();

    expect(
      sql(`select pg_get_constraintdef(oid) from pg_constraint
        where conname='telegram_bot_bindings_session_alias_fk'`),
    ).toContain("REFERENCES channel_sessions(organization_id, telegram_bot_connection_id)");
    expect(
      sql(`select count(*) from public.telegram_bot_bindings
        where organization_id='${orgId}' and connection_id='${legacyId}'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.channel_sessions
        where organization_id='${orgId}' and telegram_bot_connection_id='${legacyId}'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from pg_constraint
        where conname in (
          'telegram_bot_bindings_session_alias_fk',
          'telegram_webhook_updates_session_alias_fk',
          'telegram_case_pairing_challenges_session_alias_fk',
          'telegram_case_operators_session_alias_fk',
          'telegram_team_group_settings_session_alias_fk',
          'telegram_case_alert_deliveries_session_alias_fk',
          'telegram_case_interactions_session_alias_fk'
        ) and confrelid='public.channel_sessions'::regclass`),
    ).toBe("7");

    runBindingsMigration();
    runBindingsMigration();
    const actor = "55555555-5555-4555-8555-555555555555";
    sql(`insert into auth.users (id, email)
      values ('${actor}', 'telegram-bindings-invariant@invariant.test') on conflict (id) do nothing`);
    sql(`select public.fn_telegram_bot_save_bindings(
      '${orgId}'::uuid, '${legacyId}'::uuid,
      '[{"surface":"inbox","capabilities":["receive_messages","human_replies","ai_replies","group_messages"]},{"surface":"team_alerts","capabilities":["send_alerts"]},{"surface":"human_cases","capabilities":["read_cases","reply_to_cases"]},{"surface":"agent_tools","capabilities":["tool_read","tool_write"]},{"surface":"mini_app","capabilities":["mini_app_access"]}]'::jsonb,
      '${actor}'::uuid
    )`);
    expect(
      sql(`select status || ':' || status_reason || ':' || (metadata #>> '{telegram,last_updated_by}')
        from public.channel_sessions where organization_id='${orgId}' and telegram_bot_connection_id='${legacyId}'`),
    ).toBe(`STOPPED:telegram_configured:${actor}`);
    expect(
      sql(`select string_agg(surface || ':' || capability, ',' order by surface, capability)
        from public.telegram_bot_surface_capabilities
        where organization_id='${orgId}' and connection_id='${legacyId}'`),
    ).toBe(
      "agent_tools:tool_read,agent_tools:tool_write,human_cases:read_cases,human_cases:reply_to_cases,inbox:ai_replies,inbox:group_messages,inbox:human_replies,inbox:receive_messages,mini_app:mini_app_access,team_alerts:send_alerts",
    );

    // Saving a later configuration revokes every surface omitted from it.
    sql(`select public.fn_telegram_bot_save_bindings(
      '${orgId}'::uuid, '${legacyId}'::uuid,
      '[{"surface":"inbox","capabilities":["receive_messages"]}]'::jsonb,
      '${actor}'::uuid
    )`);
    expect(
      sql(`select string_agg(surface || ':' || capability, ',' order by surface, capability)
        from public.telegram_bot_surface_capabilities
        where organization_id='${orgId}' and connection_id='${legacyId}'`),
    ).toBe("inbox:receive_messages");

    // A caller cannot cross tenant boundaries by pairing another org ID with this bot ID.
    const otherOrgId = org(`telegram-bindings-cross-org-${Date.now()}`);
    expect(() =>
      sql(`select public.fn_telegram_bot_save_bindings(
        '${otherOrgId}'::uuid, '${legacyId}'::uuid,
        '[{"surface":"team_alerts","capabilities":["send_alerts"]}]'::jsonb,
        '${actor}'::uuid
      )`),
    ).toThrow("telegram_session_not_found");
    expect(
      sql(`select string_agg(surface || ':' || capability, ',' order by surface, capability)
        from public.telegram_bot_surface_capabilities
        where organization_id='${orgId}' and connection_id='${legacyId}'`),
    ).toBe("inbox:receive_messages");
  });

  it("falha antes de adotar se duas sessões discordam na credencial", () => {
    seedKey();
    const slug = `telegram-expand-conflict-${Date.now()}`;
    const orgId = org(slug);
    const botId = `${Date.now() + 2}`;
    sql(`insert into public.telegram_bot_connections (
      organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status
    ) values ('${orgId}','${botId}','Managed conflict',public.fn_encrypt_oauth('legacy-token'),'oken','configured')`);
    sql(`insert into public.channel_sessions (
      organization_id,provider,telegram_bot_id,telegram_token_encrypted,display_name,
      webhook_secret_encrypted,waha_session_name,engine,phone_number
    ) values (
      '${orgId}','telegram','${botId}',public.fn_encrypt_oauth('native-token'),'Native conflict',
      public.fn_encrypt_oauth('webhook-secret'),null,null,null
    )`);

    expect(() => runMigration()).toThrow(/telegram_expand_native_managed_credential_mismatch/);
    expect(
      sql(
        `select count(*) from public.channel_sessions where organization_id='${orgId}' and telegram_bot_connection_id is not null`,
      ),
    ).toBe("0");
  });

  it("não cria segredo placeholder quando a chave de cifragem está ausente", () => {
    const slug = `telegram-expand-no-key-${Date.now()}`;
    const orgId = org(slug);
    const botId = `${Date.now() + 3}`;
    sql(`delete from private.app_secrets where name='${KEY_NAME}'`);
    sql(`insert into public.telegram_bot_connections (
      organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status
    ) values ('${orgId}','${botId}','No key',decode('00','hex'),'0000','draft')`);

    expect(() => runMigration()).toThrow(/NUVEMSHOP_OAUTH_ENCRYPTION_KEY ausente/);
    expect(
      sql(
        `select count(*) from public.channel_sessions where organization_id='${orgId}' and provider='telegram'`,
      ),
    ).toBe("0");
    seedKey();
  });
});
