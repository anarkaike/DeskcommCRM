import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

const migration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129180000_9727_telegram_extension_ids_to_sessions.sql",
    import.meta.url,
  ),
  "utf8",
);
const priorRpcMigration = readFileSync(
  new URL(
    "../../supabase/migrations/20261129130000_9724_telegram_bindings_core_session.sql",
    import.meta.url,
  ),
  "utf8",
);
const preflight = readFileSync(
  new URL("../../scripts/fork/telegram-session-id-preflight.sql", import.meta.url),
  "utf8",
);
const uuid = () => randomUUID();

describe("Telegram extension references use canonical channel session IDs", () => {
  it("preflight maps official-only, fork multi-bot, and coexistence fixtures without leaking credentials", () => {
    const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const organizationSlugs = ["official", "fork", "coexist"].map(
      (kind) => `telegram-preflight-${kind}-${suffix}`,
    );
    let actorId = "";
    try {
      const orgIds = organizationSlugs.map(
        (slug) =>
          sql(`insert into public.organizations(slug,legal_name,display_name)
            values ('${slug}','Telegram preflight','Telegram preflight') returning id::text`).split(
            "\n",
          )[0]!,
      );
      const [officialOrg, forkOrg, coexistOrg] = orgIds;
      const sessionIds = [
        "a1111111-1111-4111-8111-111111111111",
        "b2222222-2222-4222-8222-222222222222",
        "c3333333-3333-4333-8333-333333333333",
        "d4444444-4444-4444-8444-444444444444",
        "e5555555-5555-4555-8555-555555555555",
      ];
      const legacyIds = [
        "f6666666-6666-4666-8666-666666666666",
        "07777777-7777-4777-8777-777777777777",
        "18888888-8888-4888-8888-888888888888",
      ];
      const botIds = [0, 1, 2, 3, 4].map((index) => `${Date.now()}${index}`);
      const sessions = [
        { org: officialOrg, id: sessionIds[0]!, alias: null, bot: botIds[0]!, managed: false },
        { org: forkOrg, id: sessionIds[1]!, alias: legacyIds[0]!, bot: botIds[1]!, managed: true },
        { org: forkOrg, id: sessionIds[2]!, alias: legacyIds[1]!, bot: botIds[2]!, managed: true },
        { org: coexistOrg, id: sessionIds[3]!, alias: null, bot: botIds[3]!, managed: false },
        {
          org: coexistOrg,
          id: sessionIds[4]!,
          alias: legacyIds[2]!,
          bot: botIds[4]!,
          managed: true,
        },
      ];

      actorId = sql(`insert into auth.users(id,email)
        values (gen_random_uuid(),'telegram-preflight-${suffix}@invariant.test') returning id::text`).split(
        "\n",
      )[0]!;
      const extensionTables = [
        "telegram_bot_bindings",
        "telegram_bot_surface_capabilities",
        "telegram_webhook_updates",
        "telegram_case_pairing_challenges",
        "telegram_case_operators",
        "telegram_team_group_settings",
        "telegram_case_alert_deliveries",
        "telegram_case_interactions",
      ];
      const seedSession = (session: (typeof sessions)[number], index: number) => {
        if (session.alias) {
          sql(`insert into public.telegram_bot_connections
            (id,organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status)
            values ('${session.alias}','${session.org}','${session.bot}','Fixture bot',decode('deadbeef','hex'),'beef','configured')`);
        }
        sql(`insert into public.channel_sessions
          (id,organization_id,provider,telegram_bot_connection_id,telegram_bot_id,display_name,
           waha_session_name,engine,webhook_secret_encrypted,status,metadata)
          values ('${session.id}','${session.org}','telegram',${session.alias ? `'${session.alias}'` : "null"},
            '${session.bot}','Fixture bot','tg-pre-${session.id}',null,decode('00','hex'),
            'STOPPED','${session.managed ? '{"telegram":{"integration_mode":"managed"}}' : "{}"}')`);
        const contactId = `90000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
        const conversationId = `91000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
        const caseId = `92000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
        const groupId = `93000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
        const settingId = `94000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
        const groupChat = `-100${String(index + 1000)}`;
        sql(`insert into public.contacts(id,organization_id,display_name)
          values ('${contactId}','${session.org}','Telegram matrix contact ${index}');
          insert into public.conversations(id,organization_id,contact_id,channel_session_id,status)
          values ('${conversationId}','${session.org}','${contactId}','${session.id}','open');
          insert into public.agent_cases(id,organization_id,conversation_id,status,source,title,summary,blocker)
          values ('${caseId}','${session.org}','${conversationId}','awaiting_human','agent','Telegram matrix case','fixture','fixture');
          insert into public.channel_session_groups(id,organization_id,channel_session_id,group_chat_id)
          values ('${groupId}','${session.org}','${session.id}','${groupChat}');
          insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
          values ('${session.org}','${session.id}','inbox');
          insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
          values ('${session.org}','${session.id}','inbox','receive_messages');
          insert into public.telegram_webhook_updates(organization_id,connection_id,update_id,update_type,payload)
          values ('${session.org}','${session.id}',8100${index},'message','{"update_id":8100${index}}');
          insert into public.telegram_case_pairing_challenges(organization_id,connection_id,user_id,code_hash,expires_at)
          values ('${session.org}','${session.id}','${actorId}',repeat('${index + 1}',64),now()+interval '5 minutes');
          insert into public.telegram_case_operators(organization_id,connection_id,telegram_user_id,user_id)
          values ('${session.org}','${session.id}','8100${index}','${actorId}');
          insert into public.telegram_team_group_settings(id,organization_id,connection_id,channel_session_group_id,group_chat_id)
          values ('${settingId}','${session.org}','${session.id}','${groupId}','${groupChat}');
          insert into public.telegram_case_alert_deliveries(organization_id,case_id,group_setting_id,connection_id)
          values ('${session.org}','${caseId}','${settingId}','${session.id}');
          insert into public.telegram_case_interactions(organization_id,connection_id,group_setting_id,telegram_user_id,action,update_id)
          values ('${session.org}','${session.id}','${settingId}','8100${index}','view_case',8200${index})`);
      };
      const assertPreflightCounts = (
        name: string,
        expectedRows: number,
        expectedLegacy: number,
      ) => {
        const report = sql(preflight);
        for (const table of extensionTables) {
          const row = report
            .split("\n")
            .find((line) => line.startsWith(`extension_table|${table}|`));
          expect(row, `${name}: missing preflight row for ${table}`).toBeDefined();
          expect(row, `${name}: unexpected counts for ${table}`).toMatch(
            new RegExp(`\\|${expectedRows}\\|${expectedRows}\\|0\\|0\\|0\\|`),
          );
        }
        const legacy = report
          .split("\n")
          .find((line) => line.startsWith("legacy_connection_table|telegram_bot_connections|"));
        expect(legacy, `${name}: unexpected legacy counts`).toMatch(
          new RegExp(`\\|${expectedLegacy}\\|${expectedLegacy}\\|0\\|0\\|0\\|`),
        );
        expect(report).not.toContain("deadbeef");
      };
      const topologies = [
        { name: "official-only", sessions: sessions.slice(0, 1), expected: 1, legacy: 0 },
        { name: "fork-multibot", sessions: sessions.slice(1, 3), expected: 3, legacy: 2 },
        {
          name: "official-managed-coexistence",
          sessions: sessions.slice(3, 5),
          expected: 5,
          legacy: 3,
        },
      ];
      let seededSessions = 0;
      for (const topology of topologies) {
        for (const session of topology.sessions) {
          seedSession(session, sessions.indexOf(session));
          seededSessions++;
        }
        expect(seededSessions).toBe(topology.expected);
        assertPreflightCounts(`${topology.name} before 9727`, topology.expected, topology.legacy);
        sql(`begin; ${migration} commit;`);
        assertPreflightCounts(`${topology.name} after 9727`, topology.expected, topology.legacy);
      }
    } finally {
      const slugList = organizationSlugs.map((slug) => `'${slug}'`).join(",");
      sql(`begin;
        delete from public.organizations where slug in (${slugList});
        delete from auth.users where email='telegram-preflight-${suffix}@invariant.test';
        commit;`);
    }
  });

  it.each(["missing", "ambiguous"] as const)(
    "9727 aborts without changing binding rows for a %s session mapping",
    (mapping) => {
      const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const organizationSlug = `telegram-rekey-${mapping}-${suffix}`;
      let organizationId = "";
      const sessionId = uuid();
      const legacyId = uuid();
      const botId = `${Date.now()}`;
      const canonicalForeignKeys = [
        ["telegram_bot_bindings", "telegram_bot_bindings_session_fk"],
        ["telegram_webhook_updates", "telegram_webhook_updates_session_fk"],
        ["telegram_case_pairing_challenges", "telegram_case_pairing_challenges_session_fk"],
        ["telegram_case_operators", "telegram_case_operators_session_fk"],
        ["telegram_team_group_settings", "telegram_team_group_settings_session_fk"],
        ["telegram_case_alert_deliveries", "telegram_case_alert_deliveries_session_fk"],
        ["telegram_case_interactions", "telegram_case_interactions_session_fk"],
      ] as const;
      const extensionTables = [
        "telegram_bot_bindings",
        "telegram_bot_surface_capabilities",
        "telegram_webhook_updates",
        "telegram_case_pairing_challenges",
        "telegram_case_operators",
        "telegram_team_group_settings",
        "telegram_case_alert_deliveries",
        "telegram_case_interactions",
      ] as const;
      const extensionSnapshot = () =>
        extensionTables.map((table) => [
          table,
          sql(`select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]'::jsonb)::text
            from public.${table} t where organization_id='${organizationId}'`),
        ]);
      let setupCommitted = false;

      // gov-helpers uses the TEST_DB_DATABASE provided by scripts/test-db.sh,
      // which creates a disposable database per invariant file. DDL and seed
      // changes are transaction-scoped here; failed migration SQL rolls its
      // transaction back before the unchanged-row snapshot is read.
      try {
        organizationId = sql(`insert into public.organizations(slug,legal_name,display_name)
          values ('${organizationSlug}','Telegram mapping guard','Telegram mapping guard') returning id::text`).split(
          "\n",
        )[0]!;
        sql(`begin;
          insert into public.telegram_bot_connections
            (id,organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status)
            values ('${legacyId}','${organizationId}','${botId}','Mapping guard',decode('deadbeef','hex'),'beef','configured');
          insert into public.channel_sessions
            (id,organization_id,provider,telegram_bot_connection_id,telegram_bot_id,display_name,waha_session_name,
             engine,webhook_secret_encrypted,status,metadata)
            values ('${sessionId}','${organizationId}','telegram','${legacyId}','${botId}','Mapping guard',
              'tg-map-${suffix}',null,decode('00','hex'),'STOPPED','{"telegram":{"integration_mode":"managed"}}');
          alter table public.telegram_bot_bindings drop constraint if exists telegram_bot_bindings_session_fk;
          alter table public.telegram_bot_bindings drop constraint if exists telegram_bot_bindings_session_alias_fk;
          insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
            values ('${organizationId}','${legacyId}','inbox');
          commit;`);
        setupCommitted = true;

        if (mapping === "missing") {
          sql(`begin;
            delete from public.channel_sessions where organization_id='${organizationId}' and id='${sessionId}';
            commit;`);
        } else {
          sql(`begin;
            insert into public.channel_sessions
              (id,organization_id,provider,telegram_bot_id,display_name,waha_session_name,engine,
               webhook_secret_encrypted,status,metadata)
              values ('${legacyId}','${organizationId}','telegram','${Number(botId) + 1}','Ambiguous mapping',
                'tg-map-ambiguous-${suffix}',null,decode('00','hex'),'STOPPED','{}');
            commit;`);
        }

        expect(
          sql(`select count(*) from pg_constraint
            where conname in ('telegram_bot_bindings_session_fk','telegram_bot_bindings_session_alias_fk')
              and conrelid='public.telegram_bot_bindings'::regclass`),
        ).toBe("0");

        const report = sql(preflight)
          .split("\n")
          .find((line) => line.startsWith("extension_table|telegram_bot_bindings|"));
        expect(report).toBeDefined();
        expect(report).toMatch(mapping === "missing" ? /\|1\|0\|1\|0\|0\|/ : /\|1\|0\|0\|1\|0\|/);
        const snapshotBefore = extensionSnapshot();
        expect(() => sql(`begin; ${migration} commit;`)).toThrow(
          /telegram_session_rekey_mapping_missing_or_ambiguous/,
        );
        const snapshotAfter = extensionSnapshot();
        expect(snapshotAfter).toEqual(snapshotBefore);
      } finally {
        const cleanupOrganizationId =
          organizationId ||
          sql(`select id::text from public.organizations where slug='${organizationSlug}'`).trim();
        if (cleanupOrganizationId) {
          sql(`begin;
            delete from public.telegram_bot_bindings where organization_id='${cleanupOrganizationId}';
            delete from public.channel_sessions where organization_id='${cleanupOrganizationId}';
            do $cleanup$ begin
              alter table public.telegram_bot_bindings drop constraint if exists telegram_bot_bindings_session_alias_fk;
              alter table public.telegram_webhook_updates drop constraint if exists telegram_webhook_updates_session_alias_fk;
              alter table public.telegram_case_pairing_challenges drop constraint if exists telegram_case_pairing_challenges_session_alias_fk;
              alter table public.telegram_case_operators drop constraint if exists telegram_case_operators_session_alias_fk;
              alter table public.telegram_team_group_settings drop constraint if exists telegram_team_group_settings_session_alias_fk;
              alter table public.telegram_case_alert_deliveries drop constraint if exists telegram_case_alert_deliveries_session_alias_fk;
              alter table public.telegram_case_interactions drop constraint if exists telegram_case_interactions_session_alias_fk;
              ${
                setupCommitted
                  ? canonicalForeignKeys
                      .map(
                        ([table, constraint]) => `
                if not exists (select 1 from pg_constraint where conname='${constraint}' and conrelid='public.${table}'::regclass) then
                  alter table public.${table} add constraint ${constraint}
                    foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
                end if;`,
                      )
                      .join("\n")
                  : ""
              }
              if not exists (select 1 from pg_constraint where conname='telegram_bot_surface_capabilities_binding_fk' and conrelid='public.telegram_bot_surface_capabilities'::regclass) then
                alter table public.telegram_bot_surface_capabilities add constraint telegram_bot_surface_capabilities_binding_fk
                  foreign key(organization_id,connection_id,surface) references public.telegram_bot_bindings(organization_id,connection_id,surface) on delete cascade;
              end if;
            end $cleanup$;
            delete from public.organizations where id='${cleanupOrganizationId}';
            commit;`);
          if (setupCommitted) {
            expect(
              sql(`select string_agg(conname, ',' order by conname) from pg_constraint
                where conrelid in (
                  'public.telegram_bot_bindings'::regclass,
                  'public.telegram_bot_surface_capabilities'::regclass,
                  'public.telegram_webhook_updates'::regclass,
                  'public.telegram_case_pairing_challenges'::regclass,
                  'public.telegram_case_operators'::regclass,
                  'public.telegram_team_group_settings'::regclass,
                  'public.telegram_case_alert_deliveries'::regclass,
                  'public.telegram_case_interactions'::regclass
                ) and conname in (
                  'telegram_bot_bindings_session_fk',
                  'telegram_webhook_updates_session_fk',
                  'telegram_case_pairing_challenges_session_fk',
                  'telegram_case_operators_session_fk',
                  'telegram_team_group_settings_session_fk',
                  'telegram_case_alert_deliveries_session_fk',
                  'telegram_case_interactions_session_fk',
                  'telegram_bot_surface_capabilities_binding_fk'
                )`),
            ).toBe(
              [
                ...canonicalForeignKeys.map(([, constraint]) => constraint),
                "telegram_bot_surface_capabilities_binding_fk",
              ]
                .sort()
                .join(","),
            );
          }
        }
      }
    },
  );

  it("rekeys legacy rows, preserves grants, recreates canonical FKs, and accepts alias at RPC boundary", () => {
    const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const organizationId = sql(`insert into public.organizations(slug,legal_name,display_name)
      values ('telegram-rekey-${suffix}','Telegram rekey test','Telegram rekey test') returning id::text`).split(
      "\n",
    )[0]!;
    const sessionId = uuid();
    const legacyId = uuid();
    const actorId = uuid();
    const contactId = uuid();
    const conversationId = uuid();
    const caseId = uuid();
    const groupId = uuid();
    const groupSettingId = uuid();
    try {
      sql(`insert into auth.users(id,email) values ('${actorId}','telegram-rekey-${suffix}@invariant.test');
        insert into public.channel_sessions(id,organization_id,provider,telegram_bot_connection_id,telegram_bot_id,
          display_name,waha_session_name,engine,webhook_secret_encrypted,status,metadata)
        values ('${sessionId}','${organizationId}','telegram','${legacyId}','rekey-${suffix}',
          'Rekey test bot','telegram-rekey-${suffix}',null,decode('00','hex'),'STOPPED','{"telegram":{"integration_mode":"managed"}}');
        insert into public.contacts(id,organization_id,display_name)
          values('${contactId}','${organizationId}','Telegram rekey fixture');
        insert into public.conversations(id,organization_id,contact_id,channel_session_id,status)
          values('${conversationId}','${organizationId}','${contactId}','${sessionId}','open');
        insert into public.agent_cases(id,organization_id,conversation_id,status,source,title,summary,blocker)
          values('${caseId}','${organizationId}','${conversationId}','awaiting_human','agent','Rekey fixture','summary','blocker');
        insert into public.channel_session_groups(id,organization_id,channel_session_id,group_chat_id)
          values('${groupId}','${organizationId}','${sessionId}','-1001234567890@g.us');
        alter table public.telegram_bot_bindings drop constraint telegram_bot_bindings_session_fk;
        alter table public.telegram_bot_surface_capabilities drop constraint telegram_bot_surface_capabilities_binding_fk;
        alter table public.telegram_webhook_updates drop constraint telegram_webhook_updates_session_fk;
        alter table public.telegram_case_pairing_challenges drop constraint telegram_case_pairing_challenges_session_fk;
        alter table public.telegram_case_operators drop constraint telegram_case_operators_session_fk;
        alter table public.telegram_team_group_settings drop constraint telegram_team_group_settings_session_fk;
        alter table public.telegram_case_alert_deliveries drop constraint telegram_case_alert_deliveries_session_fk;
        alter table public.telegram_case_interactions drop constraint telegram_case_interactions_session_fk;
        alter table public.telegram_bot_bindings add constraint telegram_bot_bindings_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_webhook_updates add constraint telegram_webhook_updates_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_pairing_challenges add constraint telegram_case_pairing_challenges_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_operators add constraint telegram_case_operators_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_team_group_settings add constraint telegram_team_group_settings_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_alert_deliveries add constraint telegram_case_alert_deliveries_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_interactions add constraint telegram_case_interactions_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_bot_surface_capabilities add constraint telegram_bot_surface_capabilities_binding_fk
          foreign key(organization_id,connection_id,surface) references public.telegram_bot_bindings(organization_id,connection_id,surface) on delete cascade;
        insert into public.telegram_bot_bindings(organization_id,connection_id,surface) values('${organizationId}','${legacyId}','inbox');
        insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
          values('${organizationId}','${legacyId}','inbox','receive_messages');
        insert into public.telegram_webhook_updates(organization_id,connection_id,update_id,update_type,payload)
          values('${organizationId}','${legacyId}',710001,'message','{"update_id":710001}');
        insert into public.telegram_case_pairing_challenges(organization_id,connection_id,user_id,code_hash,expires_at)
          values('${organizationId}','${legacyId}','${actorId}',repeat('a',64),now()+interval '5 minutes');
        insert into public.telegram_case_operators(organization_id,connection_id,telegram_user_id,user_id)
          values('${organizationId}','${legacyId}','710001','${actorId}');
        insert into public.telegram_team_group_settings(id,organization_id,connection_id,channel_session_group_id,group_chat_id)
          values('${groupSettingId}','${organizationId}','${legacyId}','${groupId}','-1001234567890');
        insert into public.telegram_case_alert_deliveries(organization_id,case_id,group_setting_id,connection_id)
          values('${organizationId}','${caseId}','${groupSettingId}','${legacyId}');
        insert into public.telegram_case_interactions(organization_id,connection_id,group_setting_id,telegram_user_id,action)
          values('${organizationId}','${legacyId}','${groupSettingId}','710001','view_case');`);

      const preflightBeforeRekey = sql(preflight);
      const referencedTables = [
        "telegram_bot_bindings",
        "telegram_bot_surface_capabilities",
        "telegram_webhook_updates",
        "telegram_case_pairing_challenges",
        "telegram_case_operators",
        "telegram_team_group_settings",
        "telegram_case_alert_deliveries",
        "telegram_case_interactions",
      ];
      const canonicalForeignKeys = [
        "telegram_bot_bindings_session_fk",
        "telegram_bot_surface_capabilities_binding_fk",
        "telegram_webhook_updates_session_fk",
        "telegram_case_pairing_challenges_session_fk",
        "telegram_case_operators_session_fk",
        "telegram_team_group_settings_session_fk",
        "telegram_case_alert_deliveries_session_fk",
        "telegram_case_interactions_session_fk",
      ].sort();
      const expectCanonicalForeignKeys = () =>
        expect(
          sql(`select string_agg(conname,',' order by conname) from pg_constraint
            where conrelid in (${referencedTables.map((table) => `'public.${table}'::regclass`).join(",")})
              and conname in (${canonicalForeignKeys.map((name) => `'${name}'`).join(",")},
                'telegram_bot_bindings_session_alias_fk','telegram_webhook_updates_session_alias_fk',
                'telegram_case_pairing_challenges_session_alias_fk','telegram_case_operators_session_alias_fk',
                'telegram_team_group_settings_session_alias_fk','telegram_case_alert_deliveries_session_alias_fk',
                'telegram_case_interactions_session_alias_fk')`),
        ).toBe(canonicalForeignKeys.join(","));
      for (const table of referencedTables) {
        const row = preflightBeforeRekey
          .split("\n")
          .find((line) => line.startsWith(`extension_table|${table}|`));
        expect(row, `preflight row missing for ${table}`).toBeDefined();
        expect(row).toMatch(/\|1\|1\|0\|0\|0\|$/);
      }

      sql(`begin; ${migration} commit;`);
      expectCanonicalForeignKeys();
      sql(`begin; ${migration} commit;`);
      expectCanonicalForeignKeys();
      const preflightReport = sql(preflight);
      for (const table of referencedTables) {
        const row = preflightReport
          .split("\n")
          .find((line) => line.startsWith(`extension_table|${table}|`));
        expect(row, `post-rekey preflight row missing for ${table}`).toBeDefined();
        expect(row).toMatch(/\|1\|1\|0\|0\|0\|$/);
      }

      expect(
        sql(`select b.connection_id::text || ':' || c.capability
          from public.telegram_bot_bindings b join public.telegram_bot_surface_capabilities c
            using(organization_id,connection_id,surface)
          where b.organization_id='${organizationId}' and b.surface='inbox'`),
      ).toBe(`${sessionId}:receive_messages`);
      expect(
        sql(`select pg_get_constraintdef(oid) from pg_constraint
          where conname='telegram_bot_bindings_session_fk' and conrelid='public.telegram_bot_bindings'::regclass`),
      ).toContain("REFERENCES channel_sessions(organization_id, id)");
      expect(
        sql(`select string_agg(table_name,',' order by table_name) from (
          select 'telegram_bot_bindings' table_name, connection_id from public.telegram_bot_bindings where organization_id='${organizationId}'
          union all select 'telegram_bot_surface_capabilities', connection_id from public.telegram_bot_surface_capabilities where organization_id='${organizationId}'
          union all select 'telegram_webhook_updates', connection_id from public.telegram_webhook_updates where organization_id='${organizationId}'
          union all select 'telegram_case_pairing_challenges', connection_id from public.telegram_case_pairing_challenges where organization_id='${organizationId}'
          union all select 'telegram_case_operators', connection_id from public.telegram_case_operators where organization_id='${organizationId}'
          union all select 'telegram_team_group_settings', connection_id from public.telegram_team_group_settings where organization_id='${organizationId}'
          union all select 'telegram_case_alert_deliveries', connection_id from public.telegram_case_alert_deliveries where organization_id='${organizationId}'
          union all select 'telegram_case_interactions', connection_id from public.telegram_case_interactions where organization_id='${organizationId}'
        ) refs where connection_id='${sessionId}'`),
      ).toBe(
        "telegram_bot_bindings,telegram_bot_surface_capabilities,telegram_case_alert_deliveries,telegram_case_interactions,telegram_case_operators,telegram_case_pairing_challenges,telegram_team_group_settings,telegram_webhook_updates",
      );

      sql(`select public.fn_telegram_bot_save_bindings(
        '${organizationId}'::uuid,'${legacyId}'::uuid,
        '[{"surface":"inbox","capabilities":["receive_messages","human_replies"]}]'::jsonb,
        '${actorId}'::uuid)`);
      expect(
        sql(`select count(*) from public.telegram_bot_surface_capabilities
          where organization_id='${organizationId}' and connection_id='${sessionId}' and capability='human_replies'`),
      ).toBe("1");
      expect(
        sql(`select count(*) from public.telegram_bot_surface_capabilities
          where organization_id='${organizationId}' and connection_id='${legacyId}'`),
      ).toBe("0");

      // Simulate app rollback: restore the old alias keys and RPC contract in a
      // disposable database, then prove the forward migration remains repeatable.
      sql(`begin;
        alter table public.telegram_bot_surface_capabilities drop constraint telegram_bot_surface_capabilities_binding_fk;
        alter table public.telegram_bot_bindings drop constraint telegram_bot_bindings_session_fk;
        alter table public.telegram_webhook_updates drop constraint telegram_webhook_updates_session_fk;
        alter table public.telegram_case_pairing_challenges drop constraint telegram_case_pairing_challenges_session_fk;
        alter table public.telegram_case_operators drop constraint telegram_case_operators_session_fk;
        alter table public.telegram_team_group_settings drop constraint telegram_team_group_settings_session_fk;
        alter table public.telegram_case_alert_deliveries drop constraint telegram_case_alert_deliveries_session_fk;
        alter table public.telegram_case_interactions drop constraint telegram_case_interactions_session_fk;
        update public.telegram_bot_bindings t set connection_id=s.telegram_bot_connection_id from public.channel_sessions s where s.organization_id=t.organization_id and s.id=t.connection_id;
        update public.telegram_bot_surface_capabilities t set connection_id=s.telegram_bot_connection_id from public.channel_sessions s where s.organization_id=t.organization_id and s.id=t.connection_id;
        update public.telegram_webhook_updates t set connection_id=s.telegram_bot_connection_id from public.channel_sessions s where s.organization_id=t.organization_id and s.id=t.connection_id;
        update public.telegram_case_pairing_challenges t set connection_id=s.telegram_bot_connection_id from public.channel_sessions s where s.organization_id=t.organization_id and s.id=t.connection_id;
        update public.telegram_case_operators t set connection_id=s.telegram_bot_connection_id from public.channel_sessions s where s.organization_id=t.organization_id and s.id=t.connection_id;
        update public.telegram_team_group_settings t set connection_id=s.telegram_bot_connection_id from public.channel_sessions s where s.organization_id=t.organization_id and s.id=t.connection_id;
        update public.telegram_case_alert_deliveries t set connection_id=s.telegram_bot_connection_id from public.channel_sessions s where s.organization_id=t.organization_id and s.id=t.connection_id;
        update public.telegram_case_interactions t set connection_id=s.telegram_bot_connection_id from public.channel_sessions s where s.organization_id=t.organization_id and s.id=t.connection_id;
        alter table public.telegram_bot_bindings add constraint telegram_bot_bindings_session_alias_fk foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_webhook_updates add constraint telegram_webhook_updates_session_alias_fk foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_pairing_challenges add constraint telegram_case_pairing_challenges_session_alias_fk foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_operators add constraint telegram_case_operators_session_alias_fk foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_team_group_settings add constraint telegram_team_group_settings_session_alias_fk foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_alert_deliveries add constraint telegram_case_alert_deliveries_session_alias_fk foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_interactions add constraint telegram_case_interactions_session_alias_fk foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_bot_surface_capabilities add constraint telegram_bot_surface_capabilities_binding_fk foreign key(organization_id,connection_id,surface) references public.telegram_bot_bindings(organization_id,connection_id,surface) on delete cascade;
        commit;`);
      sql(priorRpcMigration);
      sql(`select public.fn_telegram_bot_save_bindings(
        '${organizationId}'::uuid,'${legacyId}'::uuid,
        '[{"surface":"inbox","capabilities":["receive_messages"]}]'::jsonb,
        '${actorId}'::uuid)`);
      expect(
        sql(`select count(*) from public.telegram_bot_surface_capabilities
          where organization_id='${organizationId}' and connection_id='${legacyId}' and capability='receive_messages'`),
      ).toBe("1");
      sql(`begin; ${migration} commit;`);
      expect(
        sql(`select count(*) from public.telegram_bot_surface_capabilities
          where organization_id='${organizationId}' and connection_id='${sessionId}' and capability='receive_messages'`),
      ).toBe("1");
    } finally {
      sql(`begin;
        alter table public.telegram_bot_surface_capabilities drop constraint if exists telegram_bot_surface_capabilities_binding_fk;
        alter table public.telegram_bot_bindings drop constraint if exists telegram_bot_bindings_session_alias_fk;
        alter table public.telegram_bot_bindings drop constraint if exists telegram_bot_bindings_session_fk;
        alter table public.telegram_webhook_updates drop constraint if exists telegram_webhook_updates_session_alias_fk;
        alter table public.telegram_webhook_updates drop constraint if exists telegram_webhook_updates_session_fk;
        alter table public.telegram_case_pairing_challenges drop constraint if exists telegram_case_pairing_challenges_session_alias_fk;
        alter table public.telegram_case_pairing_challenges drop constraint if exists telegram_case_pairing_challenges_session_fk;
        alter table public.telegram_case_operators drop constraint if exists telegram_case_operators_session_alias_fk;
        alter table public.telegram_case_operators drop constraint if exists telegram_case_operators_session_fk;
        alter table public.telegram_team_group_settings drop constraint if exists telegram_team_group_settings_session_alias_fk;
        alter table public.telegram_team_group_settings drop constraint if exists telegram_team_group_settings_session_fk;
        alter table public.telegram_case_alert_deliveries drop constraint if exists telegram_case_alert_deliveries_session_alias_fk;
        alter table public.telegram_case_alert_deliveries drop constraint if exists telegram_case_alert_deliveries_session_fk;
        alter table public.telegram_case_interactions drop constraint if exists telegram_case_interactions_session_alias_fk;
        alter table public.telegram_case_interactions drop constraint if exists telegram_case_interactions_session_fk;
        delete from public.organizations where id='${organizationId}';
        alter table public.telegram_bot_bindings add constraint telegram_bot_bindings_session_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
        alter table public.telegram_webhook_updates add constraint telegram_webhook_updates_session_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
        alter table public.telegram_case_pairing_challenges add constraint telegram_case_pairing_challenges_session_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
        alter table public.telegram_case_operators add constraint telegram_case_operators_session_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
        alter table public.telegram_team_group_settings add constraint telegram_team_group_settings_session_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
        alter table public.telegram_case_alert_deliveries add constraint telegram_case_alert_deliveries_session_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
        alter table public.telegram_case_interactions add constraint telegram_case_interactions_session_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
        alter table public.telegram_bot_surface_capabilities add constraint telegram_bot_surface_capabilities_binding_fk
          foreign key(organization_id,connection_id,surface) references public.telegram_bot_bindings(organization_id,connection_id,surface) on delete cascade;
        delete from auth.users where id='${actorId}';
        commit;`);
    }
  });

  it("aborta sem alterar linhas quando alias e ID canônico colidem numa chave única", () => {
    const suffix = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const botId = suffix;
    const organizationSlug = `telegram-rekey-collision-${suffix}`;
    let organizationId = "";
    let actorId = "";
    const sessionId = uuid();
    const legacyId = uuid();
    const contactId = uuid();
    const conversationId = uuid();
    const caseId = uuid();
    const groupId = uuid();
    const settingId = uuid();
    const tables = [
      "telegram_bot_bindings",
      "telegram_bot_surface_capabilities",
      "telegram_webhook_updates",
      "telegram_case_pairing_challenges",
      "telegram_case_operators",
      "telegram_team_group_settings",
      "telegram_case_alert_deliveries",
      "telegram_case_interactions",
    ];
    const snapshot = () =>
      tables.map((table) => [
        table,
        sql(`select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]'::jsonb)::text
          from public.${table} t where organization_id='${organizationId}'`),
      ]);

    try {
      organizationId = sql(`insert into public.organizations(slug,legal_name,display_name)
        values ('${organizationSlug}','Telegram rekey collision','Telegram rekey collision') returning id::text`).split(
        "\n",
      )[0]!;
      actorId = sql(
        `insert into auth.users(id,email) values(gen_random_uuid(),'telegram-collision-${suffix}@invariant.test') returning id::text`,
      ).split("\n")[0]!;
      sql(`insert into public.telegram_bot_connections
          (id,organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status)
        values ('${legacyId}','${organizationId}','${botId}','Collision bot',decode('deadbeef','hex'),'beef','configured');
        insert into public.channel_sessions(id,organization_id,provider,telegram_bot_connection_id,telegram_bot_id,
          display_name,waha_session_name,engine,webhook_secret_encrypted,status,metadata)
        values ('${sessionId}','${organizationId}','telegram','${legacyId}','${botId}',
          'Collision bot','telegram-collision-${suffix}',null,decode('00','hex'),'STOPPED','{"telegram":{"integration_mode":"managed"}}');
        insert into public.contacts(id,organization_id,display_name) values('${contactId}','${organizationId}','Collision contact');
        insert into public.conversations(id,organization_id,contact_id,channel_session_id,status)
          values('${conversationId}','${organizationId}','${contactId}','${sessionId}','open');
        insert into public.agent_cases(id,organization_id,conversation_id,status,source,title,summary,blocker)
          values('${caseId}','${organizationId}','${conversationId}','awaiting_human','agent','Collision case','fixture','fixture');
        insert into public.channel_session_groups(id,organization_id,channel_session_id,group_chat_id)
          values('${groupId}','${organizationId}','${sessionId}','-100${suffix}');
        alter table public.telegram_bot_surface_capabilities drop constraint telegram_bot_surface_capabilities_binding_fk;
        alter table public.telegram_bot_bindings drop constraint telegram_bot_bindings_session_fk;
        alter table public.telegram_webhook_updates drop constraint telegram_webhook_updates_session_fk;
        alter table public.telegram_case_pairing_challenges drop constraint telegram_case_pairing_challenges_session_fk;
        alter table public.telegram_case_operators drop constraint telegram_case_operators_session_fk;
        alter table public.telegram_team_group_settings drop constraint telegram_team_group_settings_session_fk;
        alter table public.telegram_case_alert_deliveries drop constraint telegram_case_alert_deliveries_session_fk;
        alter table public.telegram_case_interactions drop constraint telegram_case_interactions_session_fk;
        -- Keep bindings unconstrained in this fixture so it can represent the
        -- mixed alias/canonical state that the preflight must reject.
        alter table public.telegram_webhook_updates add constraint telegram_webhook_updates_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_pairing_challenges add constraint telegram_case_pairing_challenges_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_operators add constraint telegram_case_operators_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_team_group_settings add constraint telegram_team_group_settings_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_alert_deliveries add constraint telegram_case_alert_deliveries_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_case_interactions add constraint telegram_case_interactions_session_alias_fk
          foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,telegram_bot_connection_id) on delete cascade;
        alter table public.telegram_bot_surface_capabilities add constraint telegram_bot_surface_capabilities_binding_fk
          foreign key(organization_id,connection_id,surface) references public.telegram_bot_bindings(organization_id,connection_id,surface) on delete cascade;
        insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
          values('${organizationId}','${legacyId}','inbox'),('${organizationId}','${sessionId}','inbox');
        insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
          values('${organizationId}','${legacyId}','inbox','receive_messages'),('${organizationId}','${sessionId}','inbox','receive_messages');
        insert into public.telegram_webhook_updates(organization_id,connection_id,update_id,update_type,payload)
          values('${organizationId}','${legacyId}',910001,'message','{"update_id":910001}');
        insert into public.telegram_case_pairing_challenges(organization_id,connection_id,user_id,code_hash,expires_at)
          values('${organizationId}','${legacyId}','${actorId}',repeat('a',64),now()+interval '5 minutes');
        insert into public.telegram_case_operators(organization_id,connection_id,telegram_user_id,user_id)
          values('${organizationId}','${legacyId}','910001','${actorId}');
        insert into public.telegram_team_group_settings(id,organization_id,connection_id,channel_session_group_id,group_chat_id)
          values('${settingId}','${organizationId}','${legacyId}','${groupId}','-100${suffix}');
        insert into public.telegram_case_alert_deliveries(organization_id,case_id,group_setting_id,connection_id)
          values('${organizationId}','${caseId}','${settingId}','${legacyId}');
        insert into public.telegram_case_interactions(organization_id,connection_id,group_setting_id,telegram_user_id,action,update_id)
          values('${organizationId}','${legacyId}','${settingId}','910001','view_case',920001);`);

      const collisionReport = sql(preflight);
      for (const table of tables) {
        const row = collisionReport
          .split("\n")
          .find((line) => line.startsWith(`extension_table|${table}|`));
        expect(row, `preflight missing ${table}`).toBeDefined();
        if (table === "telegram_bot_bindings" || table === "telegram_bot_surface_capabilities") {
          expect(row, `preflight did not detect collision in ${table}`).toMatch(
            /\|\d+\|\d+\|0\|0\|2\|[^|]+$/,
          );
        } else {
          expect(row, `unexpected collision in ${table}`).toMatch(/\|\d+\|\d+\|0\|0\|0\|$/);
        }
      }
      const before = snapshot();
      expect(() => sql(`begin; ${migration} commit;`)).toThrow(
        /telegram_session_rekey_unique_collision/,
      );
      expect(snapshot()).toEqual(before);
    } finally {
      if (organizationId) {
        sql(`begin;
          alter table public.telegram_bot_surface_capabilities drop constraint if exists telegram_bot_surface_capabilities_binding_fk;
          alter table public.telegram_bot_bindings drop constraint if exists telegram_bot_bindings_session_alias_fk;
          alter table public.telegram_bot_bindings drop constraint if exists telegram_bot_bindings_session_fk;
          alter table public.telegram_webhook_updates drop constraint if exists telegram_webhook_updates_session_alias_fk;
          alter table public.telegram_webhook_updates drop constraint if exists telegram_webhook_updates_session_fk;
          alter table public.telegram_case_pairing_challenges drop constraint if exists telegram_case_pairing_challenges_session_alias_fk;
          alter table public.telegram_case_pairing_challenges drop constraint if exists telegram_case_pairing_challenges_session_fk;
          alter table public.telegram_case_operators drop constraint if exists telegram_case_operators_session_alias_fk;
          alter table public.telegram_case_operators drop constraint if exists telegram_case_operators_session_fk;
          alter table public.telegram_team_group_settings drop constraint if exists telegram_team_group_settings_session_alias_fk;
          alter table public.telegram_team_group_settings drop constraint if exists telegram_team_group_settings_session_fk;
          alter table public.telegram_case_alert_deliveries drop constraint if exists telegram_case_alert_deliveries_session_alias_fk;
          alter table public.telegram_case_alert_deliveries drop constraint if exists telegram_case_alert_deliveries_session_fk;
          alter table public.telegram_case_interactions drop constraint if exists telegram_case_interactions_session_alias_fk;
          alter table public.telegram_case_interactions drop constraint if exists telegram_case_interactions_session_fk;
          delete from public.organizations where id='${organizationId}';
          alter table public.telegram_bot_bindings add constraint telegram_bot_bindings_session_fk
            foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
          alter table public.telegram_webhook_updates add constraint telegram_webhook_updates_session_fk
            foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
          alter table public.telegram_case_pairing_challenges add constraint telegram_case_pairing_challenges_session_fk
            foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
          alter table public.telegram_case_operators add constraint telegram_case_operators_session_fk
            foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
          alter table public.telegram_team_group_settings add constraint telegram_team_group_settings_session_fk
            foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
          alter table public.telegram_case_alert_deliveries add constraint telegram_case_alert_deliveries_session_fk
            foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
          alter table public.telegram_case_interactions add constraint telegram_case_interactions_session_fk
            foreign key(organization_id,connection_id) references public.channel_sessions(organization_id,id) on delete cascade;
          alter table public.telegram_bot_surface_capabilities add constraint telegram_bot_surface_capabilities_binding_fk
            foreign key(organization_id,connection_id,surface) references public.telegram_bot_bindings(organization_id,connection_id,surface) on delete cascade;
          delete from auth.users where id='${actorId}';
          commit;`);
      }
    }
  });
});
