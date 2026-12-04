import { afterAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { Pool } from "pg";

import { sql } from "./gov-helpers";

const { h } = vi.hoisted(() => ({
  h: {
    pool: null as Pool | null,
    organizationId: "",
    adminId: "",
    role: vi.fn(),
    support: vi.fn(),
    moduleDisabled: vi.fn(),
    audit: vi.fn(),
    loggerError: vi.fn(),
  },
}));

vi.mock("@/lib/agent-engine/db/request-pool", async () => {
  const { Pool } = await import("pg");
  const pool = new Pool({
    host: "127.0.0.1",
    port: Number(process.env.TEST_DB_PORT),
    user: "postgres",
    password: "postgres",
    database: "postgres",
    max: 2,
  });
  h.pool = pool;
  return { getRequestPool: () => pool };
});
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: (...args: unknown[]) => h.role(...args),
}));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: () => h.support() }));
vi.mock("@/lib/channels/telegram/module-guard", () => ({
  telegramModuleDisabledResponse: () => h.moduleDisabled(),
}));
vi.mock("@/lib/audit", () => ({ audit: (...args: unknown[]) => h.audit(...args) }));
vi.mock("@/lib/logger", () => ({
  logger: { error: (...args: unknown[]) => h.loggerError(...args) },
}));

import { PATCH } from "@/app/api/v1/channels/telegram/[id]/groups/members/[telegramUserId]/route";
import { POST as reconcileGroup } from "@/app/api/v1/channels/telegram/[id]/groups/reconcile/route";

function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

afterAll(async () => {
  await h.pool?.end();
});

describe("Telegram group member grants through the real route and PostgreSQL", () => {
  it("persists four independent grants and rejects actions without bot capabilities", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = sql(
      `with inserted as (insert into public.organizations(slug,legal_name,display_name)
        values (${literal(`telegram-group-grants-${suffix}`)},'Telegram Group Grants','Telegram Group Grants') returning id)
       select id::text from inserted`,
    );
    const adminId = "36ea2fb1-0e4d-44f0-8cd8-cce152f10cb3";
    const operatorId = "e1425b1e-924b-4d31-a410-133b39120f45";
    const telegramUserId = "98765432101234567892";
    sql(`insert into auth.users(id,email) values
      (${literal(adminId)},${literal(`admin-${suffix}@invariant.test`)}),
      (${literal(operatorId)},${literal(`operator-${suffix}@invariant.test`)})
      on conflict(id) do nothing`);
    sql(`insert into public.user_organizations(organization_id,user_id,role,accepted_at)
      values (${literal(organizationId)},${literal(operatorId)},'agent',now())`);
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const sessionId = sql(
      `with inserted as (insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata
      ) values (${literal(organizationId)},'telegram',${literal(botId)},'Synthetic Grants Bot','WORKING',decode('00','hex'),
        '{"telegram":{"integration_mode":"managed"}}'::jsonb) returning id)
       select id::text from inserted`,
    );
    const groupId = sql(
      `with inserted as (insert into public.channel_session_groups
        (organization_id,channel_session_id,group_chat_id,subject,enabled)
       values (${literal(organizationId)},${literal(sessionId)},'-1001234567890123','Synthetic group',true)
       returning id) select id::text from inserted`,
    );
    const settingId = sql(
      `with inserted as (insert into public.telegram_team_group_settings (
        organization_id,connection_id,channel_session_group_id,group_chat_id,membership_state,
        membership_attested_at,membership_attested_by
      ) values (${literal(organizationId)},${literal(sessionId)},${literal(groupId)},'-1001234567890123',
        'healthy',now(),${literal(adminId)}) returning id)
       select id::text from inserted`,
    );
    sql(`insert into public.telegram_team_group_members
      (organization_id,group_setting_id,telegram_user_id,paired_user_id,membership_status,approval_state)
      values (${literal(organizationId)},${literal(settingId)},${literal(telegramUserId)},${literal(operatorId)},'member','pending')`);
    sql(`insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
      values (${literal(organizationId)},${literal(sessionId)},'human_cases')`);
    sql(`insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
      values (${literal(organizationId)},${literal(sessionId)},'human_cases','read_cases'),
        (${literal(organizationId)},${literal(sessionId)},'human_cases','reply_to_cases')`);

    h.organizationId = organizationId;
    h.adminId = adminId;
    h.role.mockResolvedValue({ ok: true, org: { orgId: organizationId }, user: { id: adminId } });
    h.support.mockResolvedValue(null);
    h.moduleDisabled.mockResolvedValue(null);
    h.audit.mockResolvedValue(undefined);

    const submit = async (grants: {
      can_use_assistant: boolean;
      can_read_cases: boolean;
      can_act_on_cases: boolean;
      can_approve_members: boolean;
    }) =>
      PATCH(
        new NextRequest(
          `https://crm.example/api/v1/channels/telegram/${sessionId}/groups/members/${telegramUserId}`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(grants),
          },
        ),
        { params: Promise.resolve({ id: sessionId, telegramUserId }) },
      );

    const reconcile = () =>
      reconcileGroup(
        new NextRequest(
          `https://crm.example/api/v1/channels/telegram/${sessionId}/groups/reconcile`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              group_chat_id: "-1001234567890123",
              confirm_observed_members_reviewed: true,
            }),
          },
        ),
        { params: Promise.resolve({ id: sessionId }) },
      );

    const assertMember = (expected: string) =>
      expect(
        sql(`select can_read_cases::text || '|' || can_use_assistant::text || '|' ||
            can_act_on_cases::text || '|' || can_approve_members::text || '|' || approval_state
          from public.telegram_team_group_members
          where organization_id=${literal(organizationId)} and group_setting_id=${literal(settingId)}
            and telegram_user_id=${literal(telegramUserId)}`),
      ).toBe(expected);

    const beforeReview = await reconcile();
    expect(beforeReview.status).toBe(409);
    expect(
      sql(`select membership_state from public.telegram_team_group_settings
        where organization_id=${literal(organizationId)} and id=${literal(settingId)}`),
    ).toBe("healthy");

    expect(
      (
        await submit({
          can_use_assistant: false,
          can_read_cases: true,
          can_act_on_cases: false,
          can_approve_members: false,
        })
      ).status,
    ).toBe(200);
    assertMember("true|false|false|false|approved");

    expect(
      (
        await submit({
          can_use_assistant: true,
          can_read_cases: true,
          can_act_on_cases: false,
          can_approve_members: false,
        })
      ).status,
    ).toBe(200);
    assertMember("true|true|false|false|approved");

    expect(
      (
        await submit({
          can_use_assistant: false,
          can_read_cases: true,
          can_act_on_cases: true,
          can_approve_members: false,
        })
      ).status,
    ).toBe(200);
    assertMember("true|false|true|false|approved");

    expect(
      (
        await submit({
          can_use_assistant: false,
          can_read_cases: false,
          can_act_on_cases: false,
          can_approve_members: true,
        })
      ).status,
    ).toBe(200);
    assertMember("false|false|false|true|approved");

    const afterReview = await reconcile();
    expect(afterReview.status).toBe(200);
    expect(await afterReview.json()).toMatchObject({
      data: { membership_state: "healthy", inventory_complete: false },
    });
    expect(
      sql(`select membership_state || '|' || case_actions_enabled::text || '|' || team_assistant_enabled::text || '|' ||
          (membership_attested_at is not null)::text
        from public.telegram_team_group_settings
        where organization_id=${literal(organizationId)} and id=${literal(settingId)}`),
    ).toBe("healthy|false|false|true");

    sql(`delete from public.telegram_bot_surface_capabilities
      where organization_id=${literal(organizationId)} and connection_id=${literal(sessionId)}
        and surface='human_cases' and capability='reply_to_cases'`);
    const denied = await submit({
      can_use_assistant: false,
      can_read_cases: true,
      can_act_on_cases: true,
      can_approve_members: false,
    });
    expect(denied.status).toBe(403);
    assertMember("false|false|false|true|approved");
  });
});
