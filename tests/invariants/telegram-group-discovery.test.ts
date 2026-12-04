import { afterAll, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

import { handleTelegramGroupMembershipUpdate } from "@/lib/channels/telegram/group-membership";
import { sql } from "./gov-helpers";

vi.mock("@/lib/channels/telegram/session", () => ({
  resolverSessaoTelegram: vi.fn(async () => ({ session: null, error: "synthetic_test" })),
}));

const { state } = vi.hoisted(() => ({ state: { pool: null as Pool | null } }));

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
  state.pool = pool;
  return { getRequestPool: () => pool };
});

function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

afterAll(async () => {
  await state.pool?.end();
});

describe("Telegram discovered groups in the shared Postgres schema", () => {
  it("creates a new group disabled and does not grant team actions during bot membership discovery", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = sql(
      `with inserted as (insert into public.organizations(slug,legal_name,display_name)
        values (${literal(`telegram-group-discovery-${suffix}`)},'Telegram Group Discovery','Telegram Group Discovery') returning id)
       select id::text from inserted`,
    );
    const adminId = "36ea2fb1-0e4d-44f0-8cd8-cce152f10cb3";
    sql(`insert into auth.users(id,email) values
      (${literal(adminId)},${literal(`telegram-group-admin-${suffix}@invariant.test`)})
      on conflict(id) do nothing`);
    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const sessionId = sql(
      `with inserted as (insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata
      ) values (${literal(organizationId)},'telegram',${literal(botId)},'Synthetic Group Bot','WORKING',decode('00','hex'),'{"telegram":{"integration_mode":"managed"}}'::jsonb)
      returning id) select id::text from inserted`,
    );

    await expect(
      handleTelegramGroupMembershipUpdate({} as never, {
        organizationId,
        connectionId: sessionId,
        update: {
          update_id: Date.now(),
          my_chat_member: {
            chat: { id: "-1001234567890123", type: "supergroup", title: "Synthetic team" },
            new_chat_member: {
              status: "administrator",
              user: { id: botId, is_bot: true, first_name: "Synthetic Group Bot" },
            },
          },
        },
      }),
    ).resolves.toBe(true);

    expect(
      sql(`select enabled::text from public.channel_session_groups
        where organization_id=${literal(organizationId)} and channel_session_id=${literal(sessionId)}
          and group_chat_id='-1001234567890123'`),
    ).toBe("false");
    expect(
      sql(`select case_actions_enabled::text || '|' || team_assistant_enabled::text || '|' || membership_state
        from public.telegram_team_group_settings
        where organization_id=${literal(organizationId)} and connection_id=${literal(sessionId)}
          and group_chat_id='-1001234567890123'`),
    ).toBe("false|false|stale");

    // Start the next observation from a reviewed/attested state so the test
    // proves a newly seen participant revokes an existing authorization.
    sql(`update public.channel_session_groups set enabled=true
      where organization_id=${literal(organizationId)} and id=(select channel_session_group_id
        from public.telegram_team_group_settings where organization_id=${literal(organizationId)}
          and connection_id=${literal(sessionId)} and group_chat_id='-1001234567890123')`);
    sql(`update public.telegram_team_group_settings set membership_state='healthy',
        membership_attested_at=now(),membership_attested_by=${literal(adminId)},
        case_actions_enabled=true,team_assistant_enabled=true,assistant_disabled_reason=null
      where organization_id=${literal(organizationId)} and connection_id=${literal(sessionId)}
        and group_chat_id='-1001234567890123'`);

    const observedMemberId = "98765432101234567890";
    await expect(
      handleTelegramGroupMembershipUpdate({} as never, {
        organizationId,
        connectionId: sessionId,
        update: {
          update_id: Date.now() + 1,
          message: {
            chat: {
              id: "-1001234567890123",
              type: "supergroup",
              title: "Synthetic team",
            },
            from: {
              id: observedMemberId,
              is_bot: false,
              first_name: "Synthetic participant",
              username: "synthetic_participant",
            },
          },
        },
      }),
    ).resolves.toBe(false);

    expect(
      sql(`select telegram_user_id || '|' || membership_status || '|' || approval_state || '|' ||
          coalesce(paired_user_id::text,'') || '|' || can_read_cases::text || '|' || can_use_assistant::text
        from public.telegram_team_group_members
        where organization_id=${literal(organizationId)} and telegram_user_id=${literal(observedMemberId)}`),
    ).toBe(`${observedMemberId}|member|pending||false|false`);
    expect(
      sql(`select membership_state || '|' || case_actions_enabled::text || '|' || team_assistant_enabled::text
        from public.telegram_team_group_settings
        where organization_id=${literal(organizationId)} and connection_id=${literal(sessionId)}
          and group_chat_id='-1001234567890123'`),
    ).toBe("suspended|false|false");
    expect(
      sql(`select (membership_attested_at is null)::text || '|' || coalesce(assistant_disabled_reason,'')
        from public.telegram_team_group_settings
        where organization_id=${literal(organizationId)} and connection_id=${literal(sessionId)}
          and group_chat_id='-1001234567890123'`),
    ).toBe("true|unknown_member_observed");
    expect(
      sql(`select string_agg(action,',' order by action) from public.telegram_case_interactions
        where organization_id=${literal(organizationId)} and target_telegram_user_id=${literal(observedMemberId)}
          and status='received' and expires_at>now()`),
    ).toBe("approve_member,deny_member");

    const operatorId = "e1425b1e-924b-4d31-a410-133b39120f45";
    const pairedMemberId = "98765432101234567891";
    sql(`insert into auth.users(id,email)
      values (${literal(operatorId)},${literal(`telegram-member-${suffix}@invariant.test`)})
      on conflict(id) do nothing`);
    sql(`insert into public.user_organizations(organization_id,user_id,role,accepted_at)
      values (${literal(organizationId)},${literal(operatorId)},'agent',now())`);
    sql(`insert into public.telegram_case_operators(organization_id,connection_id,telegram_user_id,user_id)
      values (${literal(organizationId)},${literal(sessionId)},${literal(pairedMemberId)},${literal(operatorId)})`);
    await expect(
      handleTelegramGroupMembershipUpdate({} as never, {
        organizationId,
        connectionId: sessionId,
        update: {
          update_id: Date.now() + 2,
          message: {
            chat: {
              id: "-1001234567890123",
              type: "supergroup",
              title: "Synthetic team",
            },
            from: { id: pairedMemberId, is_bot: false, first_name: "Paired operator" },
          },
        },
      }),
    ).resolves.toBe(false);
    expect(
      sql(`select paired_user_id::text || '|' || approval_state || '|' || can_read_cases::text || '|' || can_act_on_cases::text
        from public.telegram_team_group_members
        where organization_id=${literal(organizationId)} and telegram_user_id=${literal(pairedMemberId)}`),
    ).toBe(`${operatorId}|pending|false|false`);

    sql(`update public.telegram_team_group_members set approval_state='approved',can_read_cases=true,
        can_use_assistant=true,can_act_on_cases=true,can_approve_members=true,reviewed_by=${literal(adminId)},reviewed_at=now()
      where organization_id=${literal(organizationId)} and telegram_user_id=${literal(pairedMemberId)}`);
    sql(`update public.telegram_case_operators set revoked_at=now()
      where organization_id=${literal(organizationId)} and connection_id=${literal(sessionId)}
        and telegram_user_id=${literal(pairedMemberId)}`);
    await expect(
      handleTelegramGroupMembershipUpdate({} as never, {
        organizationId,
        connectionId: sessionId,
        update: {
          update_id: Date.now() + 5,
          message: {
            chat: { id: "-1001234567890123", type: "supergroup", title: "Synthetic team" },
            from: { id: pairedMemberId, is_bot: false, first_name: "Unpaired operator" },
          },
        },
      }),
    ).resolves.toBe(false);
    expect(
      sql(`select coalesce(paired_user_id::text,'') || '|' || approval_state || '|' || can_read_cases::text || '|' ||
          can_use_assistant::text || '|' || can_act_on_cases::text || '|' || can_approve_members::text || '|' || (reviewed_at is null)::text
        from public.telegram_team_group_members
        where organization_id=${literal(organizationId)} and telegram_user_id=${literal(pairedMemberId)}`),
    ).toBe("|pending|false|false|false|false|true");

    const observedChatMemberId = "98765432101234567893";
    await expect(
      handleTelegramGroupMembershipUpdate({} as never, {
        organizationId,
        connectionId: sessionId,
        update: {
          update_id: Date.now() + 3,
          chat_member: {
            chat: { id: "-1001234567890123", type: "supergroup", title: "Synthetic team" },
            new_chat_member: {
              status: "member",
              user: { id: observedChatMemberId, is_bot: false, first_name: "Joined by event" },
            },
          },
        },
      }),
    ).resolves.toBe(true);
    expect(
      sql(`select membership_status || '|' || approval_state || '|' || can_read_cases::text || '|' || can_act_on_cases::text
        from public.telegram_team_group_members
        where organization_id=${literal(organizationId)} and telegram_user_id=${literal(observedChatMemberId)}`),
    ).toBe("member|pending|false|false");
    expect(
      sql(`select membership_state || '|' || case_actions_enabled::text || '|' || team_assistant_enabled::text
        from public.telegram_team_group_settings
        where organization_id=${literal(organizationId)} and connection_id=${literal(sessionId)}
          and group_chat_id='-1001234567890123'`),
    ).toBe("suspended|false|false");

    sql(`update public.telegram_team_group_members set approval_state='approved',can_read_cases=true,
        can_use_assistant=true,can_act_on_cases=true,can_approve_members=true,reviewed_by=${literal(adminId)},reviewed_at=now()
      where organization_id=${literal(organizationId)} and telegram_user_id=${literal(observedChatMemberId)}`);
    await expect(
      handleTelegramGroupMembershipUpdate({} as never, {
        organizationId,
        connectionId: sessionId,
        update: {
          update_id: Date.now() + 4,
          chat_member: {
            chat: { id: "-1001234567890123", type: "supergroup", title: "Synthetic team" },
            new_chat_member: {
              status: "left",
              user: { id: observedChatMemberId, is_bot: false, first_name: "Joined by event" },
            },
          },
        },
      }),
    ).resolves.toBe(true);
    expect(
      sql(`select membership_status || '|' || approval_state || '|' || can_read_cases::text || '|' || can_act_on_cases::text || '|' || can_use_assistant::text || '|' || (reviewed_at is null)::text
        from public.telegram_team_group_members
        where organization_id=${literal(organizationId)} and telegram_user_id=${literal(observedChatMemberId)}`),
    ).toBe("left|pending|false|false|false|true");
    expect(
      sql(`select membership_state || '|' || case_actions_enabled::text || '|' || team_assistant_enabled::text
        from public.telegram_team_group_settings
        where organization_id=${literal(organizationId)} and connection_id=${literal(sessionId)}
          and group_chat_id='-1001234567890123'`),
    ).toBe("stale|false|false");
  });
});
