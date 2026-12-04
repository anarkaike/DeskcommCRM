import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

function fixture(text = "oi") {
  const suffix = randomUUID().replaceAll("-", "");
  const organizationId = randomUUID();
  const connectionId = randomUUID();
  const sessionId = randomUUID();
  const eventId = randomUUID();
  const tokenA = randomUUID();
  const tokenB = randomUUID();
  const botId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const body = JSON.stringify({
    update_id: Number(`${Date.now()}${Math.floor(Math.random() * 1000)}`),
    message: {
      message_id: 15,
      date: 1_767_000_000,
      chat: { id: 5551, type: "private" },
      from: { id: 42, is_bot: false, first_name: "Ana" },
      text,
    },
  }).replaceAll("'", "''");

  sql(`
    insert into public.organizations (id, slug, legal_name, display_name)
    values ('${organizationId}', 'tg-campaign-reply-${suffix}', 'Campaign reply fixture', 'Campaign reply fixture');
    insert into public.telegram_bot_connections (
      id, organization_id, telegram_bot_id, display_name, token_encrypted, token_last4, status
    ) values (
      '${connectionId}', '${organizationId}', '${botId}', 'Campaign reply fixture',
      decode('deadbeef', 'hex'), 'beef', 'active'
    );
    insert into public.channel_sessions (
      id, organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
      display_name, waha_session_name, engine, webhook_secret_encrypted, status, metadata
    ) values (
      '${sessionId}', '${organizationId}', 'telegram', '${connectionId}', '${botId}',
      'Campaign reply fixture', 'tgcr-${suffix.slice(0, 24)}', null, decode('00', 'hex'),
      'WORKING', '{"telegram":{"integration_mode":"managed"}}'
    );
    insert into public.webhook_events_log (
      id, organization_id, channel_session_id, provider, raw_body, status, valid_signature
    ) values (
      '${randomUUID()}', '${organizationId}', '${sessionId}', 'telegram', '${body}', 'received', true
    );
    insert into public.event_log (
      id, organization_id, event_type, entity_kind, entity_id, payload, status, claim_token
    ) values (
      '${eventId}', '${organizationId}', 'channel.update_received', 'webhook_event',
      (select id from public.webhook_events_log where organization_id='${organizationId}' and channel_session_id='${sessionId}'),
      jsonb_build_object('provider','telegram','channel_session_id','${sessionId}',
        'webhook_event_id',(select id::text from public.webhook_events_log where organization_id='${organizationId}' and channel_session_id='${sessionId}')),
      'processing', '${tokenA}'
    );
  `);

  const archiveId = sql(`select id::text from public.webhook_events_log
    where organization_id='${organizationId}' and channel_session_id='${sessionId}'`).trim();
  if (!archiveId) throw new Error("telegram_campaign_reply_fixture_missing_archive");
  const message = JSON.parse(
    sql(`select public.fn_telegram_ingest_claimed(
      '${eventId}', '${tokenA}', '${organizationId}', '${archiveId}', '${sessionId}',
      '42', '5551', '15', '${text.replaceAll("'", "''")}',
      to_timestamp(1767000000), 'Ana'
    )::text`),
  ) as { message_id: string; contact_id: string; conversation_id: string };
  return { organizationId, sessionId, archiveId, eventId, tokenA, tokenB, botId, message };
}

function addRecipient(
  f: ReturnType<typeof fixture>,
  status: string,
  sentAt: string | null,
): string {
  const campaignId = randomUUID();
  const recipientId = randomUUID();
  const sentAtSql = sentAt === null ? "null" : `'${sentAt}'::timestamptz`;
  sql(`
    insert into public.campaigns (
      id, organization_id, name, channel_session_id, base_legal
    ) values (
      '${campaignId}', '${f.organizationId}', 'Telegram reply fixture',
      '${f.sessionId}', 'consent'
    );
    insert into public.campaign_recipients (
      id, organization_id, campaign_id, contact_id, status, sent_at
    ) values (
      '${recipientId}', '${f.organizationId}', '${campaignId}',
      '${f.message.contact_id}', '${status}', ${sentAtSql}
    );
  `);
  return recipientId;
}

function applyWithScope(
  f: ReturnType<typeof fixture>,
  overrides: Partial<{
    token: string;
    organizationId: string;
    archiveId: string;
    sessionId: string;
    messageId: string;
    contactId: string;
    conversationId: string;
  }> = {},
) {
  const token = overrides.token ?? f.tokenA;
  const organizationId = overrides.organizationId ?? f.organizationId;
  const archiveId = overrides.archiveId ?? f.archiveId;
  const sessionId = overrides.sessionId ?? f.sessionId;
  const messageId = overrides.messageId ?? f.message.message_id;
  const contactId = overrides.contactId ?? f.message.contact_id;
  const conversationId = overrides.conversationId ?? f.message.conversation_id;
  return JSON.parse(
    sql(`select public.fn_telegram_campaign_reply_claimed(
      '${f.eventId}', '${token}', '${organizationId}', '${archiveId}',
      '${sessionId}', '${messageId}', '${contactId}', '${conversationId}'
    )::text`),
  ) as {
    status: string;
    outcome: string;
    attributed: boolean;
    attributed_recipient_id: string | null;
    opt_out_closed: number;
  };
}

function apply(f: ReturnType<typeof fixture>, token = f.tokenA, organizationId = f.organizationId) {
  return applyWithScope(f, { token, organizationId });
}

describe("Telegram claim-fenced campaign reply attribution", () => {
  it("attributes the newest eligible recipient using the exact message event time and replays once", () => {
    const f = fixture();
    const old = addRecipient(f, "sent", new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString());
    const newest = addRecipient(f, "read", new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString());

    const first = apply(f);
    const replay = apply(f);

    expect(first).toMatchObject({
      status: "applied",
      outcome: "processed",
      attributed: true,
      attributed_recipient_id: newest,
      opt_out_closed: 0,
    });
    expect(replay).toMatchObject({ ...first, status: "replayed" });
    expect(sql(`select status from public.campaign_recipients where id='${newest}'`).trim()).toBe(
      "replied",
    );
    expect(
      sql(`select count(*) from public.telegram_campaign_reply_receipts
        where organization_id='${f.organizationId}' and event_id='${f.eventId}'`).trim(),
    ).toBe("1");
    expect(sql(`select status from public.campaign_recipients where id='${old}'`).trim()).toBe(
      "sent",
    );
  });

  it("uses the configured window and falls back to the complete default object when any setting is invalid", () => {
    const configured = fixture();
    const withinCustom = addRecipient(
      configured,
      "sent",
      new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString(),
    );
    sql(`update public.organizations set settings=jsonb_build_object(
      'campanhas', jsonb_build_object('atribuicao_horas', 24)
    ) where id='${configured.organizationId}'`);
    expect(apply(configured).attributed).toBe(false);
    expect(
      sql(`select status from public.campaign_recipients where id='${withinCustom}'`).trim(),
    ).toBe("sent");

    const invalid = fixture();
    const insideDefault = addRecipient(
      invalid,
      "sent",
      new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString(),
    );
    sql(`update public.organizations set settings=jsonb_build_object(
      'campanhas', jsonb_build_object('atribuicao_horas', 10, 'teto_diario', 0)
    ) where id='${invalid.organizationId}'`);
    expect(apply(invalid).attributed_recipient_id).toBe(insideDefault);
  });

  it("does not attribute a personal contact and closes campaign recipients after STOP", () => {
    const personal = fixture();
    const personalRecipient = addRecipient(
      personal,
      "sent",
      new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    );
    sql(`update public.contacts set is_personal=true, is_blocked=true
      where id='${personal.message.contact_id}' and organization_id='${personal.organizationId}'`);
    expect(apply(personal)).toMatchObject({
      status: "applied",
      outcome: "personal_contact",
      attributed: false,
      opt_out_closed: 0,
    });
    expect(
      sql(`select status from public.campaign_recipients where id='${personalRecipient}'`).trim(),
    ).toBe("sent");

    const stopped = fixture();
    const sent = addRecipient(stopped, "sent", new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const queued = addRecipient(stopped, "queued", null);
    const failed = addRecipient(stopped, "failed", null);
    sql(`update public.contacts set is_blocked=true
      where id='${stopped.message.contact_id}' and organization_id='${stopped.organizationId}'`);
    const result = apply(stopped);
    expect(result).toMatchObject({ attributed: true, opt_out_closed: 2 });
    expect(sql(`select status from public.campaign_recipients where id='${sent}'`).trim()).toBe(
      "opted_out",
    );
    expect(sql(`select status from public.campaign_recipients where id='${queued}'`).trim()).toBe(
      "opted_out",
    );
    expect(sql(`select status from public.campaign_recipients where id='${failed}'`).trim()).toBe(
      "failed",
    );
  });

  it("rejects a stale claim and a missing marker without changing campaign rows", () => {
    const stale = fixture();
    const staleRecipient = addRecipient(
      stale,
      "sent",
      new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    );
    sql(`update public.event_log set claim_token='${stale.tokenB}'
      where id='${stale.eventId}' and organization_id='${stale.organizationId}'`);
    expect(() => apply(stale)).toThrow();
    expect(
      sql(`select status from public.campaign_recipients where id='${staleRecipient}'`).trim(),
    ).toBe("sent");
    expect(
      sql(
        `select count(*) from public.telegram_campaign_reply_receipts where event_id='${stale.eventId}'`,
      ).trim(),
    ).toBe("0");

    const unmarked = fixture();
    const unmarkedRecipient = addRecipient(
      unmarked,
      "sent",
      new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    );
    sql(`update public.event_log set payload=payload - 'telegram_claimed_ingress_event_id'
      where organization_id='${unmarked.organizationId}'
        and event_type='message.received' and entity_id='${unmarked.message.message_id}'`);
    expect(() => apply(unmarked)).toThrow();
    expect(
      sql(`select status from public.campaign_recipients where id='${unmarkedRecipient}'`).trim(),
    ).toBe("sent");
  });

  it("rejects tenant, archive, session, message, contact, and conversation mismatches without writes", () => {
    const f = fixture();
    const recipient = addRecipient(f, "sent", new Date(Date.now() - 60 * 60 * 1000).toISOString());
    const mismatches: Array<Parameters<typeof applyWithScope>[1]> = [
      { organizationId: randomUUID() },
      { archiveId: randomUUID() },
      { sessionId: randomUUID() },
      { messageId: randomUUID() },
      { contactId: randomUUID() },
      { conversationId: randomUUID() },
    ];

    for (const mismatch of mismatches) {
      expect(() => applyWithScope(f, mismatch)).toThrow();
    }
    expect(
      sql(`select status from public.campaign_recipients where id='${recipient}'`).trim(),
    ).toBe("sent");
    expect(
      sql(
        `select count(*) from public.telegram_campaign_reply_receipts where event_id='${f.eventId}'`,
      ).trim(),
    ).toBe("0");
  });

  it("reclaim B resumes the receipt and the top-ten candidate behavior matches the canonical handler", () => {
    const f = fixture();
    const eligible = addRecipient(f, "sent", new Date(Date.now() - 60 * 60 * 1000).toISOString());
    expect(apply(f).attributed_recipient_id).toBe(eligible);
    sql(`update public.event_log set claim_token='${f.tokenB}'
      where id='${f.eventId}' and organization_id='${f.organizationId}'`);
    expect(apply(f, f.tokenB)).toMatchObject({ status: "replayed", attributed: true });

    const limited = fixture();
    const hiddenEligible = addRecipient(
      limited,
      "sent",
      new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    );
    for (let index = 0; index < 10; index += 1) {
      addRecipient(limited, "failed", new Date(Date.now() - (index + 1) * 60 * 1000).toISOString());
    }
    expect(apply(limited).attributed).toBe(false);
    expect(
      sql(`select status from public.campaign_recipients where id='${hiddenEligible}'`).trim(),
    ).toBe("sent");
  });
});
