import { afterAll, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

import { sql } from "./gov-helpers";

const { h } = vi.hoisted(() => ({
  h: {
    pool: null as Pool | null,
    answer: vi.fn(),
    send: vi.fn(),
    audit: vi.fn(),
    resolveSession: vi.fn(),
    decrypt: vi.fn(),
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
vi.mock("@/lib/channels/telegram/bot-api", () => ({
  answerTelegramCallbackQuery: (...args: unknown[]) => h.answer(...args),
  sendTelegramText: (...args: unknown[]) => h.send(...args),
}));
vi.mock("@/lib/audit", () => ({ audit: (...args: unknown[]) => h.audit(...args) }));
vi.mock("@/lib/channels/telegram/session", () => ({
  resolverSessaoTelegram: (...args: unknown[]) => h.resolveSession(...args),
}));
vi.mock("@/lib/webhooks/secrets", () => ({
  decryptWebhookSecret: (...args: unknown[]) => h.decrypt(...args),
}));

import { handleTelegramGroupCaseUpdate } from "@/lib/channels/telegram/group-cases";

function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function makeAdmin(connectionId: string, organizationId: string) {
  return {
    from: () => {
      const query = {
        select: () => query,
        eq: () => query,
        is: () => query,
        maybeSingle: async () => ({
          data: { telegram_token_encrypted: "synthetic-ciphertext" },
          error: null,
        }),
      };
      return query;
    },
    __fixture: { connectionId, organizationId },
  } as never;
}

afterAll(async () => {
  await h.pool?.end();
});

describe("Telegram: callback vencido no handler com PostgreSQL", () => {
  it("recusa interação persistida expirada sem autorizá-la nem consumi-la", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = sql(
      `with inserted as (insert into public.organizations(slug,legal_name,display_name)
        values (${literal(`telegram-case-expiry-${suffix}`)},'Telegram Expiry','Telegram Expiry') returning id)
       select id::text from inserted`,
    );
    const adminId = "0478fdb9-7d0d-4f9d-b875-85bb460327fa";
    sql(`insert into auth.users(id,email) values
      (${literal(adminId)},${literal(`expiry-admin-${suffix}@invariant.test`)}) on conflict(id) do nothing`);

    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const sessionId = sql(
      `with inserted as (insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata
      ) values (${literal(organizationId)},'telegram',${literal(botId)},'Synthetic expiry bot','WORKING',decode('00','hex'),
        '{"telegram":{"integration_mode":"managed"}}'::jsonb) returning id)
       select id::text from inserted`,
    );
    const groupId = sql(
      `with inserted as (insert into public.channel_session_groups
        (organization_id,channel_session_id,group_chat_id,subject,enabled)
       values (${literal(organizationId)},${literal(sessionId)},'-1001234500000001','Expiry invariant group',true)
       returning id) select id::text from inserted`,
    );
    const settingId = sql(
      `with inserted as (insert into public.telegram_team_group_settings (
        organization_id,connection_id,channel_session_group_id,group_chat_id,membership_state,
        membership_attested_at,membership_attested_by
      ) values (${literal(organizationId)},${literal(sessionId)},${literal(groupId)},'-1001234500000001',
        'healthy',now(),${literal(adminId)}) returning id) select id::text from inserted`,
    );
    const callbackToken = `synthetic-expired-callback-${suffix}`;
    const callbackHash = await import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(callbackToken).digest("hex"),
    );
    const interactionId = sql(
      `with inserted as (insert into public.telegram_case_interactions (
        organization_id,connection_id,group_setting_id,telegram_user_id,action,status,
        callback_token_hash,group_message_id,expires_at
      ) values (${literal(organizationId)},${literal(sessionId)},${literal(settingId)},'0','list_open','received',
        ${literal(callbackHash)},'991',now()-interval '1 second') returning id)
       select id::text from inserted`,
    );

    h.answer.mockReset().mockResolvedValue(undefined);
    h.resolveSession.mockReset().mockResolvedValue({
      session: { id: sessionId, telegram_bot_connection_id: null },
      error: null,
      schemaOutdated: false,
    });
    h.decrypt.mockReset().mockResolvedValue("synthetic-bot-token");

    const handled = await handleTelegramGroupCaseUpdate(makeAdmin(sessionId, organizationId), {
      organizationId,
      connectionId: sessionId,
      update: {
        update_id: 991001,
        callback_query: {
          id: "callback-expired",
          data: callbackToken,
          from: { id: 556677, is_bot: false },
          message: { message_id: 991, chat: { id: -1001234500000001, type: "supergroup" } },
        },
      },
    });

    expect(handled).toBe(true);
    expect(h.answer).toHaveBeenCalledWith({
      token: "synthetic-bot-token",
      callbackQueryId: "callback-expired",
      text: "Ação expirada ou indisponível.",
      showAlert: true,
    });
    expect(
      sql(`select status || '|' || (consumed_at is null)::text
        from public.telegram_case_interactions where id=${literal(interactionId)}`),
    ).toBe("received|true");
    expect(h.resolveSession).toHaveBeenCalledOnce();
  });

  it("applies case replies only with reply_to_cases and stops creating work after revocation", async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const organizationId = sql(
      `with inserted as (insert into public.organizations(slug,legal_name,display_name)
        values (${literal(`telegram-case-reply-${suffix}`)},'Telegram Case Reply','Telegram Case Reply') returning id)
       select id::text from inserted`,
    );
    const operatorId = "4e908f4e-1143-4f39-b1a4-f053aef8c00d";
    sql(`insert into auth.users(id,email) values
      (${literal(operatorId)},${literal(`case-reply-${suffix}@invariant.test`)}) on conflict(id) do nothing;
      insert into public.user_organizations(user_id,organization_id,role,accepted_at)
      values (${literal(operatorId)},${literal(organizationId)},'agent',now());`);

    const botId = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    const sessionId = sql(
      `with inserted as (insert into public.channel_sessions (
        organization_id,provider,telegram_bot_id,display_name,status,webhook_secret_encrypted,metadata
      ) values (${literal(organizationId)},'telegram',${literal(botId)},'Synthetic reply bot','WORKING',decode('00','hex'),
        '{"telegram":{"integration_mode":"managed"}}'::jsonb) returning id)
       select id::text from inserted`,
    );
    const contactId = sql(
      `with inserted as (insert into public.contacts(organization_id,display_name)
       values (${literal(organizationId)},'Synthetic reply contact') returning id) select id::text from inserted`,
    );
    const conversationId = sql(
      `with inserted as (insert into public.conversations(
        organization_id,contact_id,channel_session_id,channel,status,provider_conversation_id
      ) values (${literal(organizationId)},${literal(contactId)},${literal(sessionId)},'telegram','open','-1001234500000002')
       returning id) select id::text from inserted`,
    );
    const groupChatId = "-1001234500000002";
    const groupId = sql(
      `with inserted as (insert into public.channel_session_groups
        (organization_id,channel_session_id,group_chat_id,subject,enabled)
       values (${literal(organizationId)},${literal(sessionId)},${literal(groupChatId)},'Reply invariant group',true)
       returning id) select id::text from inserted`,
    );
    const settingId = sql(
      `with inserted as (insert into public.telegram_team_group_settings (
        organization_id,connection_id,channel_session_group_id,group_chat_id,case_actions_enabled,
        membership_state,membership_attested_at,membership_attested_by
      ) values (${literal(organizationId)},${literal(sessionId)},${literal(groupId)},${literal(groupChatId)},true,
        'healthy',now(),${literal(operatorId)}) returning id) select id::text from inserted`,
    );
    sql(`insert into public.telegram_bot_bindings(organization_id,connection_id,surface)
      values (${literal(organizationId)},${literal(sessionId)},'human_cases'),
             (${literal(organizationId)},${literal(sessionId)},'inbox');
      insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
      values (${literal(organizationId)},${literal(sessionId)},'human_cases','read_cases'),
             (${literal(organizationId)},${literal(sessionId)},'inbox','ai_replies');
      insert into public.telegram_case_operators(organization_id,connection_id,telegram_user_id,user_id)
      values (${literal(organizationId)},${literal(sessionId)},'556677',${literal(operatorId)});
      insert into public.telegram_team_group_members(
        organization_id,group_setting_id,telegram_user_id,paired_user_id,membership_status,approval_state,
        can_read_cases,can_act_on_cases,reviewed_by,reviewed_at
      ) values (${literal(organizationId)},${literal(settingId)},'556677',${literal(operatorId)},'member','approved',
        true,true,${literal(operatorId)},now());`);

    const caseIds = [0, 1].map((index) =>
      sql(
        `with inserted as (insert into public.agent_cases(
          organization_id,conversation_id,status,source,title,summary,blocker
        ) values (${literal(organizationId)},${literal(conversationId)},'awaiting_human','agent',
          ${literal(`Synthetic pending case ${index}`)},'Synthetic summary','Synthetic blocker') returning id)
         select id::text from inserted`,
      ),
    );
    const replyMessageIds = ["99001", "99002"];
    const interactionIds = caseIds.map((caseId, index) => {
      const replyMessageId = replyMessageIds[index]!;
      return sql(
        `with inserted as (insert into public.telegram_case_interactions(
          organization_id,connection_id,group_setting_id,telegram_user_id,actor_user_id,case_id,
          action,status,reply_to_message_id,expires_at
        ) values (${literal(organizationId)},${literal(sessionId)},${literal(settingId)},'556677',
          ${literal(operatorId)},${literal(caseId)},'guide_reply','confirmed',${literal(replyMessageId)},now()+interval '1 hour')
         returning id) select id::text from inserted`,
      );
    });
    const update = (messageId: number, updateId: number, replyTo: string) => ({
      update_id: updateId,
      message: {
        message_id: messageId,
        text: `Approved in synthetic system ${messageId}`,
        chat: { id: groupChatId, type: "supergroup" },
        from: { id: 556677 },
        reply_to_message: { message_id: Number(replyTo) },
      },
    });

    h.resolveSession.mockReset().mockResolvedValue({
      session: { id: sessionId, telegram_bot_connection_id: null },
      error: null,
      schemaOutdated: false,
    });
    h.decrypt.mockReset().mockResolvedValue("synthetic-bot-token");
    h.send.mockReset().mockResolvedValue({ messageId: "99003", chatId: groupChatId, date: 1 });
    h.audit.mockReset().mockResolvedValue(undefined);

    // ai_replies is deliberately enabled on another surface. It cannot authorize a human case action.
    const denied = await handleTelegramGroupCaseUpdate(makeAdmin(sessionId, organizationId), {
      organizationId,
      connectionId: sessionId,
      update: update(991, 991001, replyMessageIds[0]!),
    });
    expect(denied).toBe(false);
    expect(
      sql(
        `select status from public.agent_cases where organization_id=${literal(organizationId)} and id=${literal(caseIds[0]!)}`,
      ),
    ).toBe("awaiting_human");
    expect(
      sql(
        `select count(*) from public.job_queue where organization_id=${literal(organizationId)} and kind='case_reply_turn'`,
      ),
    ).toBe("0");

    sql(`insert into public.telegram_bot_surface_capabilities(organization_id,connection_id,surface,capability)
      values (${literal(organizationId)},${literal(sessionId)},'human_cases','reply_to_cases');`);
    const accepted = await handleTelegramGroupCaseUpdate(makeAdmin(sessionId, organizationId), {
      organizationId,
      connectionId: sessionId,
      update: update(992, 992001, replyMessageIds[0]!),
    });
    expect(accepted).toBe(true);
    expect(
      sql(
        `select status from public.agent_cases where organization_id=${literal(organizationId)} and id=${literal(caseIds[0]!)}`,
      ),
    ).toBe("resolved");
    expect(
      sql(
        `select count(*) from public.agent_case_events where organization_id=${literal(organizationId)} and case_id=${literal(caseIds[0]!)} and kind='human_replied' and actor_user_id=${literal(operatorId)}`,
      ),
    ).toBe("1");
    expect(
      sql(
        `select count(*) from public.job_queue where organization_id=${literal(organizationId)} and kind='case_reply_turn' and contact_id=${literal(contactId)} and payload->>'case_id'=${literal(caseIds[0]!)}`,
      ),
    ).toBe("1");
    expect(
      sql(
        `select status from public.telegram_case_interactions where organization_id=${literal(organizationId)} and id=${literal(interactionIds[0]!)}`,
      ),
    ).toBe("completed");

    sql(`delete from public.telegram_bot_surface_capabilities
      where organization_id=${literal(organizationId)} and connection_id=${literal(sessionId)}
        and surface='human_cases' and capability='reply_to_cases';`);
    const deniedAfterRevocation = await handleTelegramGroupCaseUpdate(
      makeAdmin(sessionId, organizationId),
      {
        organizationId,
        connectionId: sessionId,
        update: update(993, 993001, replyMessageIds[1]!),
      },
    );
    expect(deniedAfterRevocation).toBe(false);
    expect(
      sql(
        `select status from public.agent_cases where organization_id=${literal(organizationId)} and id=${literal(caseIds[1]!)}`,
      ),
    ).toBe("awaiting_human");
    expect(
      sql(
        `select count(*) from public.job_queue where organization_id=${literal(organizationId)} and kind='case_reply_turn'`,
      ),
    ).toBe("1");
    expect(
      sql(
        `select status from public.telegram_case_interactions where organization_id=${literal(organizationId)} and id=${literal(interactionIds[1]!)}`,
      ),
    ).toBe("confirmed");
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0]?.[0]).toMatchObject({ chatId: groupChatId });
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "telegram.case_replied" }),
    );
    expect(h.resolveSession).toHaveBeenCalledOnce();
    expect(h.decrypt).toHaveBeenCalledOnce();
  });
});
