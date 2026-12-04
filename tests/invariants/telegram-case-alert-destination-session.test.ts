import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { motivoDoErro, sql } from "./psql-transporte";

const migration = readFileSync(
  new URL(
    "../../supabase/migrations/20261130213000_9729_telegram_case_alerts_use_core_session.sql",
    import.meta.url,
  ),
  "utf8",
);

const ORG = "7f000000-0000-4000-8000-000000009729";
const ADMIN = "7f000000-0000-4000-8000-000000009728";
const BOT = "7f000000-0000-4000-8000-000000009727";
const SESSION = "7f000000-0000-4000-8000-000000009726";
const GROUP_OK = "7f000000-0000-4000-8000-000000009725";
const GROUP_BLOCKED = "7f000000-0000-4000-8000-000000009724";
const SETTING_OK = "7f000000-0000-4000-8000-000000009723";
const SETTING_BLOCKED = "7f000000-0000-4000-8000-000000009722";

function comoAdmin(): string {
  return `set role authenticated;
    select set_config('request.jwt.claims','{"sub":"${ADMIN}","aal":"aal2"}',false);`;
}

function erroDaConfiguracao(settingId: string): string {
  try {
    sql(`${comoAdmin()}
      select public.fn_definir_aviso_de_caso_telegram('${ORG}','${settingId}');`);
    return "";
  } catch (error) {
    return motivoDoErro(error);
  }
}

describe("Telegram case-alert destination uses the canonical core session", () => {
  it("rejects an ineligible group and accepts the attested group through its channel_sessions ID", () => {
    sql(migration);
    sql(migration); // The self-host updater reapplies its migration snippets on later releases.
    sql(`
      insert into auth.users(id,email) values ('${ADMIN}','telegram-9729-admin@invariant.test') on conflict do nothing;
      insert into public.organizations(id,slug,legal_name,display_name)
        values ('${ORG}','telegram-9729','Telegram 9729','Telegram 9729') on conflict do nothing;
      insert into public.user_organizations(user_id,organization_id,role,accepted_at)
        values ('${ADMIN}','${ORG}','admin',now()) on conflict do nothing;
      insert into public.telegram_bot_connections
        (id,organization_id,telegram_bot_id,display_name,token_encrypted,token_last4,status)
        values ('${BOT}','${ORG}','97290001','Synthetic 9729',decode('00','hex'),'0001','active');
      insert into public.channel_sessions
        (id,organization_id,provider,telegram_bot_connection_id,display_name,status,webhook_secret_encrypted,metadata)
        values ('${SESSION}','${ORG}','telegram','${BOT}','Synthetic 9729','WORKING',decode('00','hex'),'{}'::jsonb);
      insert into public.channel_session_groups
        (id,organization_id,channel_session_id,group_chat_id,subject,enabled)
        values
          ('${GROUP_OK}','${ORG}','${SESSION}','-10097290001','Eligible QA',false),
          ('${GROUP_BLOCKED}','${ORG}','${SESSION}','-10097290002','Blocked QA',false);
      insert into public.telegram_team_group_settings
        (id,organization_id,connection_id,channel_session_group_id,group_chat_id,
         case_alerts_enabled,membership_state,membership_attested_at)
        values
          ('${SETTING_OK}','${ORG}','${SESSION}','${GROUP_OK}','-10097290001',true,'healthy',now()),
          ('${SETTING_BLOCKED}','${ORG}','${SESSION}','${GROUP_BLOCKED}','-10097290002',true,'stale',null);
      insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
        values ('${ORG}','${SESSION}','team_alerts');
      insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
        values ('${ORG}','${SESSION}','team_alerts','send_alerts');
    `);

    expect(
      sql(`select coalesce(s.provider,'<no-session>') || '|' || coalesce(s.status,'<no-status>') || '|' ||
        coalesce(s.archived_at::text,'null') || '|' || t.membership_state || '|' || t.case_alerts_enabled::text || '|' ||
        coalesce(t.membership_attested_at::text,'null') || '|' || count(x.id)::text
        from public.telegram_team_group_settings t
        left join public.channel_sessions s on s.organization_id=t.organization_id and s.id=t.connection_id
        left join public.telegram_bot_surface_capabilities x on x.organization_id=t.organization_id
          and x.connection_id=s.id and x.surface='team_alerts' and x.capability='send_alerts'
        where t.organization_id='${ORG}' and t.id='${SETTING_OK}'
        group by s.provider,s.status,s.archived_at,t.membership_state,t.case_alerts_enabled,t.membership_attested_at`),
    ).toMatch(/^telegram\|WORKING\|null\|healthy\|true\|[^|]+\|1$/);

    expect(erroDaConfiguracao(SETTING_BLOCKED)).toContain("telegram_case_alert_group_ineligible");
    sql(`update public.telegram_team_group_settings
      set membership_state='healthy', membership_attested_at=now()
      where organization_id='${ORG}' and id='${SETTING_BLOCKED}';
      update public.telegram_team_group_settings set case_alerts_enabled=false
      where organization_id='${ORG}' and id='${SETTING_BLOCKED}';`);
    expect(erroDaConfiguracao(SETTING_BLOCKED)).toContain("telegram_case_alert_group_ineligible");

    sql(
      `update public.channel_sessions set status='STOPPED' where organization_id='${ORG}' and id='${SESSION}';`,
    );
    expect(erroDaConfiguracao(SETTING_OK)).toContain("telegram_case_alert_group_ineligible");
    sql(`update public.channel_sessions set status='WORKING' where organization_id='${ORG}' and id='${SESSION}';
      delete from public.telegram_bot_surface_capabilities
      where organization_id='${ORG}' and connection_id='${SESSION}' and surface='team_alerts' and capability='send_alerts';`);
    expect(erroDaConfiguracao(SETTING_OK)).toContain("telegram_case_alert_group_ineligible");
    sql(`insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
      values ('${ORG}','${SESSION}','team_alerts','send_alerts');`);
    expect(
      sql(`select count(*) from public.config_aviso_de_caso
        where organization_id='${ORG}' and destino_tipo='telegram' and ligado=true`),
    ).toBe("0");

    expect(
      sql(`${comoAdmin()}
        select public.fn_definir_aviso_de_caso_telegram('${ORG}','${SETTING_OK}')->>'saved';`),
    ).toMatch(/\ntrue$/);
    expect(
      sql(`select destino_tipo || '|' || telegram_group_setting_id::text || '|' || ligado::text
        from public.config_aviso_de_caso where organization_id='${ORG}'`),
    ).toBe(`telegram|${SETTING_OK}|true`);
  });
});
