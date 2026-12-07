import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { sql } from "./gov-helpers";

function fixture(
  input: {
    firstName?: string;
    username?: string;
    text?: string;
    chatType?: string;
    telegramMessageId?: number;
  } = {},
) {
  const suffix = randomUUID().replaceAll("-", "");
  const organizationId = randomUUID();
  const connectionId = randomUUID();
  const sessionId = randomUUID();
  const tokenA = randomUUID();
  const tokenB = randomUUID();
  const botId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const updateId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const body = JSON.stringify({
    update_id: Number(updateId),
    message: {
      message_id: input.telegramMessageId ?? 15,
      date: 1_767_000_000,
      chat: { id: 5551, type: input.chatType ?? "private" },
      from: {
        id: 42,
        is_bot: false,
        first_name: input.firstName ?? "Ana",
        ...(input.username ? { username: input.username } : {}),
      },
      text: input.text ?? "mensagem de fencing",
    },
  }).replaceAll("'", "''");

  sql(`
    insert into public.organizations (id, slug, legal_name, display_name)
    values ('${organizationId}', 'tg-fence-${suffix}', 'Telegram fence', 'Telegram fence');

    insert into public.telegram_bot_connections (
      id, organization_id, telegram_bot_id, display_name,
      token_encrypted, token_last4, status
    ) values (
      '${connectionId}', '${organizationId}', '${botId}', 'Fence fixture',
      decode('deadbeef', 'hex'), 'beef', 'active'
    );

    insert into public.channel_sessions (
      id, organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
      display_name, waha_session_name, engine, webhook_secret_encrypted,
      status, metadata
    ) values (
      '${sessionId}', '${organizationId}', 'telegram', '${connectionId}', '${botId}',
      'Fence fixture', 'telegram-fence-${suffix}', null, decode('00', 'hex'),
      'WORKING', '{"telegram":{"integration_mode":"managed"}}'
    );

    insert into public.webhook_events_log (
      organization_id, channel_session_id, provider, raw_body,
      status, valid_signature
    ) values (
      '${organizationId}', '${sessionId}', 'telegram', '${body}',
      'received', false
    );
    update public.webhook_events_log
       set valid_signature = true
     where organization_id = '${organizationId}' and channel_session_id = '${sessionId}';
  `);

  const archiveId = sql(`select id::text from public.webhook_events_log
    where organization_id='${organizationId}' and channel_session_id='${sessionId}'`).trim();
  const eventId = sql(`select id::text from public.event_log
    where organization_id='${organizationId}' and event_type='channel.update_received'
      and entity_kind='webhook_event' and entity_id='${archiveId}'`).trim();
  if (!archiveId || !eventId) throw new Error("telegram_claim_fixture_missing_event_or_archive");

  sql(`update public.event_log
    set status='processing', claim_token='${tokenA}'
    where id='${eventId}' and organization_id='${organizationId}' and status='pending'`);

  const displayName = input.firstName?.trim() ? input.firstName : (input.username ?? "Ana");
  return {
    organizationId,
    sessionId,
    archiveId,
    eventId,
    tokenA,
    tokenB,
    botId,
    displayName,
    text: input.text ?? "mensagem de fencing",
    telegramMessageId: input.telegramMessageId ?? 15,
  };
}

function ingest(f: ReturnType<typeof fixture>, token: string, displayName = f.displayName): string {
  return sql(`select public.fn_telegram_ingest_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '42', '5551', '${f.telegramMessageId}', '${f.text.replaceAll("'", "''")}',
    to_timestamp(1767000000), '${displayName}'
  )::text`);
}

function applyOptOut(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
): string {
  return sql(`select public.fn_telegram_opt_out_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}'
  )::text`);
}

function closeOptOutDemands(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
): string {
  return sql(`select public.fn_telegram_opt_out_demands_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}'
  )::text`);
}

function createLeadFixture(f: ReturnType<typeof fixture>, contactId: string) {
  const pipelineId = randomUUID();
  const sourceStageId = randomUUID();
  const lostStageId = randomUUID();
  const leadId = randomUUID();
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  sql(`
    insert into public.crm_pipelines (id, organization_id, name, slug)
    values ('${pipelineId}', '${f.organizationId}', 'Telegram fixture', 'tg-${suffix}');
    insert into public.crm_stages (id, organization_id, pipeline_id, name, slug, position)
    values
      ('${sourceStageId}', '${f.organizationId}', '${pipelineId}', 'Aberta', 'aberta-${suffix}', 1),
      ('${lostStageId}', '${f.organizationId}', '${pipelineId}', 'Perdida', 'perdida-${suffix}', 2);
    update public.crm_stages set is_lost = true
     where id = '${lostStageId}' and organization_id = '${f.organizationId}';
    insert into public.crm_leads (
      id, organization_id, pipeline_id, stage_id, contact_id, title
    ) values (
      '${leadId}', '${f.organizationId}', '${pipelineId}', '${sourceStageId}', '${contactId}',
      'Telegram STOP fixture'
    );
  `);
  const lead = JSON.parse(
    sql(`select json_build_object(
    'stage_id', stage_id, 'updated_at', updated_at
  )::text from public.crm_leads where id='${leadId}' and organization_id='${f.organizationId}'`),
  );
  return { pipelineId, sourceStageId, lostStageId, leadId, expectedUpdatedAt: lead.updated_at };
}

function closeOptOutLead(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  lead: ReturnType<typeof createLeadFixture>,
): string {
  return sql(`select public.fn_telegram_opt_out_lead_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}', '${lead.leadId}',
    '${lead.sourceStageId}', '${String(lead.expectedUpdatedAt).replaceAll("'", "''")}',
    '${lead.lostStageId}', -1, 'opted_out_of_messages'
  )::text`);
}

function pendingOptOutLeadClosures(
  f: ReturnType<typeof fixture>,
  token: string,
  leadId: string,
): string {
  return sql(`select public.fn_telegram_opt_out_lead_closures_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${leadId}'
  )::text`);
}

function applyOptOutLeadEffects(
  f: ReturnType<typeof fixture>,
  token: string,
  closureId: string,
): string {
  return sql(`select public.fn_telegram_opt_out_lead_effects_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${closureId}'
  )::text`);
}

function applyProspectingRefusal(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
): string {
  return sql(`select public.fn_telegram_prospecting_refusal_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}'
  )::text`);
}

function applyPageOrigin(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  organizationId = f.organizationId,
  archiveId = f.archiveId,
): string {
  return sql(`select public.fn_telegram_origin_claimed(
    '${f.eventId}', '${token}', '${organizationId}', '${archiveId}', '${f.sessionId}',
    '${contactId}', '${conversationId}', '${messageId}'
  )::text`);
}

function createFollowupEnrollment(
  f: ReturnType<typeof fixture>,
  contactId: string,
  conversationId: string,
  opts: {
    status?: "active" | "waiting_reply";
    nodeId?: string;
    nodeType?: "match_reply";
    saveTo?: { kind: "contact_name" } | { kind: "lead_custom"; key: string };
    updatedAt?: string;
    graph?: { nodes: unknown[]; edges: unknown[] };
  } = {},
): string {
  const versionId = randomUUID();
  const pointerId = randomUUID();
  const enrollmentId = randomUUID();
  const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
  const graph =
    opts.graph ??
    (opts.nodeType
      ? {
          nodes: [
            { id: opts.nodeId ?? "waiting", type: opts.nodeType, config: { save_to: opts.saveTo } },
          ],
          edges: [],
        }
      : {});
  sql(`
    insert into public.followup_flow_versions (id, organization_id, graph)
    values ('${versionId}', '${f.organizationId}', '${JSON.stringify(graph)}'::jsonb);
    insert into public.followup_flow_pointers (id, organization_id, name, status, active_version_id)
    values ('${pointerId}', '${f.organizationId}', 'Telegram claim follow-up ${suffix}', 'active', '${versionId}');
    insert into public.followup_enrollments (
      id, organization_id, pointer_id, version_id, contact_id, conversation_id,
      current_node_id, status, next_eval_at, updated_at
    ) values (
      '${enrollmentId}', '${f.organizationId}', '${pointerId}', '${versionId}',
      '${contactId}', '${conversationId}', '${opts.nodeId ?? "waiting"}', '${opts.status ?? "active"}',
      now(), '${opts.updatedAt ?? new Date().toISOString()}'
    );
  `);
  return enrollmentId;
}

function createOtherTelegramConversation(f: ReturnType<typeof fixture>, contactId: string): string {
  const suffix = randomUUID().replaceAll("-", "");
  const connectionId = randomUUID();
  const sessionId = randomUUID();
  const conversationId = randomUUID();
  const botId = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  sql(`
    insert into public.telegram_bot_connections (
      id, organization_id, telegram_bot_id, display_name,
      token_encrypted, token_last4, status
    ) values (
      '${connectionId}', '${f.organizationId}', '${botId}', 'Other fence fixture',
      decode('deadbeef', 'hex'), 'beef', 'active'
    );
    insert into public.channel_sessions (
      id, organization_id, provider, telegram_bot_connection_id, telegram_bot_id,
      display_name, waha_session_name, engine, webhook_secret_encrypted,
      status, metadata
    ) values (
      '${sessionId}', '${f.organizationId}', 'telegram', '${connectionId}', '${botId}',
      'Other fence fixture', 'telegram-fence-other-${suffix}', null, decode('00', 'hex'),
      'WORKING', '{"telegram":{"integration_mode":"managed"}}'
    );
    insert into public.conversations (
      id, organization_id, contact_id, channel_session_id, channel
    ) values (
      '${conversationId}', '${f.organizationId}', '${contactId}', '${sessionId}', 'telegram'
    );
  `);
  return conversationId;
}

function createTelegramContactTwin(
  f: ReturnType<typeof fixture>,
  contactId: string,
): { contactId: string; conversationId: string } {
  const twinContactId = randomUUID();
  const conversationId = randomUUID();
  sql(`
    update public.contacts set phone_number = '+553284793302'
     where organization_id = '${f.organizationId}' and id = '${contactId}';
    insert into public.contacts (id, organization_id, display_name, phone_number)
    values ('${twinContactId}', '${f.organizationId}', 'Ficha duplicada fixture', '+5532984793302');
    insert into public.conversations (
      id, organization_id, contact_id, channel_session_id, channel
    ) values (
      '${conversationId}', '${f.organizationId}', '${twinContactId}', '${f.sessionId}', 'telegram'
    );
  `);
  return { contactId: twinContactId, conversationId };
}

function applyClaimedMatchReplyDecision(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  enrollmentId: string,
  opts: { nextNodeId?: string; intentExtra?: Record<string, unknown> } = {},
): string {
  const patch = {
    current_node_id: opts.nextNodeId ?? "after_match_reply",
    status: "active",
    next_eval_at: "2026-12-05T17:00:00.000Z",
  };
  const step = {
    node_id: "match_reply",
    event_type: "inbound_woke",
    payload: { inbound_message_id: messageId, applied_patch: patch },
  };
  const context = {
    version: 1,
    match_reply: "turn",
    menu_gate: "not_handled",
    human_gate: "not_pending",
    response_eligible: "yes",
  };
  const intent = {
    kind: "followup_turn",
    idempotency_key: `telegram-response:${messageId}`,
    payload: {
      followup_enrollment_id: enrollmentId,
      inbound_message_id: messageId,
      ...opts.intentExtra,
    },
  };
  return sql(`select public.fn_telegram_match_reply_decide_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}', '${enrollmentId}', 1,
    '${JSON.stringify(patch)}'::jsonb,
    '${JSON.stringify(step)}'::jsonb,
    '${JSON.stringify(context)}'::jsonb,
    '${JSON.stringify(intent)}'::jsonb
  )::text`);
}

function applyClaimedMatchReplyBatch(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  enrollmentIds: string[],
  opts: {
    staleRevisionFor?: string;
    decisionContext?: {
      version: number;
      match_reply: string;
      menu_gate: string;
      human_gate: string;
      response_eligible: string;
    };
    savedRepliesByEnrollment?: Record<
      string,
      {
        save_to: { kind: "contact_name" } | { kind: "lead_custom"; key: string };
        value: string;
      }
    >;
  } = {},
): string {
  const ids = [...enrollmentIds].sort();
  const steps = ids.map((enrollmentId, index) => {
    const patch = {
      current_node_id: `after_match_reply_${index}`,
      status: "active",
      next_eval_at: "2026-12-05T17:00:00.000Z",
    };
    return {
      enrollment_id: enrollmentId,
      revision: opts.staleRevisionFor === enrollmentId ? 2 : 1,
      patch,
      ...(opts.savedRepliesByEnrollment?.[enrollmentId]
        ? { saved_reply: opts.savedRepliesByEnrollment[enrollmentId] }
        : {}),
      step: {
        node_id: "match_reply",
        event_type: "inbound_woke",
        payload: { inbound_message_id: messageId, applied_patch: patch },
      },
    };
  });
  const context = opts.decisionContext ?? {
    version: 1,
    match_reply: "turn",
    menu_gate: "not_handled",
    human_gate: "not_pending",
    response_eligible: "yes",
  };
  const intent = {
    kind: "followup_turn",
    idempotency_key: `telegram-response:${messageId}`,
    payload: {
      followup_enrollment_ids: ids,
      inbound_message_id: messageId,
      response_policy: "all_recognized",
      response_resolution: "all_explicit",
      policy_version: 1,
    },
  };
  return sql(`select public.fn_telegram_match_reply_batch_decide_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}',
    '${JSON.stringify(steps)}'::jsonb, '${JSON.stringify(context)}'::jsonb,
    '${JSON.stringify(intent)}'::jsonb
  )::text`);
}

function applyClaimedMatchReplySequence(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  enrollmentIds: string | string[],
  actionNodeId = "reply_action",
  responseText = "Recebi sua resposta.",
): string {
  const ids = (Array.isArray(enrollmentIds) ? enrollmentIds : [enrollmentIds]).sort();
  const sequence = ids.map((enrollmentId) => ({
    enrollment_id: enrollmentId,
    revision: 1,
    steps: [
      {
        patch: {
          current_node_id: actionNodeId,
          status: "active",
          next_eval_at: "2026-12-01T00:00:00.000Z",
        },
        step: {
          node_id: "match_reply",
          event_type: "node_advanced",
          idempotency_key: `m1:${messageId}:${enrollmentId}`,
          payload: { inbound_message_id: messageId },
        },
      },
      {
        patch: {
          current_node_id: actionNodeId,
          status: "active",
          next_eval_at: "2026-12-01T00:00:00.000Z",
        },
        step: {
          node_id: actionNodeId,
          event_type: "turn_enqueued",
          idempotency_key: `action:${messageId}:${enrollmentId}`,
          payload: { purpose: "send_message", wake_status: "active" },
        },
      },
    ],
  }));
  const context = {
    version: 1,
    match_reply: "turn",
    menu_gate: "not_handled",
    human_gate: "not_pending",
    response_eligible: "yes",
  };
  const intent = {
    kind: "followup_turn",
    idempotency_key: `telegram-response:${messageId}`,
    payload: {
      followup_enrollment_ids: ids,
      inbound_message_id: messageId,
      response_policy: "all_recognized",
      response_resolution: "all_explicit",
      policy_version: 1,
      followup_batch_response: {
        kind: "single_response",
        enrollment_ids: ids,
        response: { kind: "fixed_text", text: ids.map(() => responseText).join("\n\n") },
        source_actions: ids.map((enrollmentId) => ({
          enrollment_id: enrollmentId,
          step_index: 1,
          label: "Resposta",
          kind: "fixed_text",
          content: responseText,
        })),
      },
    },
  };
  return sql(`select public.fn_telegram_match_reply_batch_sequence_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}',
    '${JSON.stringify(sequence)}'::jsonb, '${JSON.stringify(context)}'::jsonb,
    '${JSON.stringify(intent)}'::jsonb
  )::text`);
}

function prepararClaimDaIntentBatch(
  f: ReturnType<typeof fixture>,
  receiptId: string,
  eventClaimToken: string,
  completarPai: boolean,
): string {
  const intentEventId = sql(`select intent_event_id::text
    from public.telegram_followup_batch_receipts
    where organization_id='${f.organizationId}' and id='${receiptId}'`).trim();
  if (!intentEventId) throw new Error("telegram_batch_intent_missing");
  sql(`update public.event_log
    set status='processing', claim_token='${eventClaimToken}'
    where id='${intentEventId}' and organization_id='${f.organizationId}' and status='pending';
    ${
      completarPai
        ? `update public.event_log
      set status='done', claim_token=null, consumed_by=array['telegram-claimed-ingest']::text[], updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}' and status='processing';`
        : ""
    }`);
  return intentEventId;
}

function claimTelegramBatchDelivery(
  f: ReturnType<typeof fixture>,
  intentEventId: string,
  eventClaimToken: string,
): Record<string, unknown> {
  return JSON.parse(
    sql(`select public.fn_telegram_claim_followup_batch_delivery(
    '${intentEventId}', '${eventClaimToken}', '${f.organizationId}', 90
  )::text`),
  );
}

function enqueueTelegramBatchJob(
  f: ReturnType<typeof fixture>,
  intentEventId: string,
  eventClaimToken: string,
): Record<string, unknown> {
  return JSON.parse(
    sql(`select public.fn_telegram_enqueue_followup_batch_job_claimed(
    '${intentEventId}', '${eventClaimToken}', '${f.organizationId}'
  )::text`),
  );
}

function claimTelegramBatchJob(
  f: ReturnType<typeof fixture>,
  jobId: string,
  workerId = `telegram-test-${randomUUID()}`,
): { workerId: string; acquiredAt: string } {
  const acquiredAt = sql(`with claimed as (
    update public.job_queue
       set status='running', locked_by='${workerId}', locked_at=clock_timestamp()
     where id='${jobId}' and organization_id='${f.organizationId}'
       and kind='followup_turn' and status='pending'
    returning locked_at
  ) select locked_at::text from claimed`).trim();
  if (!acquiredAt) throw new Error("telegram_batch_job_claim_fixture_missing");
  return { workerId, acquiredAt };
}

function claimTelegramBatchDeliveryForJob(
  f: ReturnType<typeof fixture>,
  jobId: string,
  claim: { workerId: string; acquiredAt: string },
): Record<string, unknown> {
  return JSON.parse(
    sql(`select public.fn_telegram_claim_followup_batch_delivery_for_job(
      '${jobId}', '${claim.workerId}', '${claim.acquiredAt}', '${f.organizationId}', 90
    )::text`),
  );
}

function deferTelegramBatchDeliveryForJob(
  f: ReturnType<typeof fixture>,
  jobId: string,
  claim: { workerId: string; acquiredAt: string },
  deliveryToken: string | null,
  reason: string,
): Record<string, unknown> {
  return JSON.parse(
    sql(`select public.fn_telegram_defer_followup_batch_delivery_for_job(
      '${jobId}', '${claim.workerId}', '${claim.acquiredAt}', '${f.organizationId}',
      ${deliveryToken ? `'${deliveryToken}'::uuid` : "null"},
      clock_timestamp() + interval '2 minutes', '${reason}'
    )::text`),
  );
}

function pauseTelegramBatchNoSendForJob(
  f: ReturnType<typeof fixture>,
  jobId: string,
  claim: { workerId: string; acquiredAt: string },
  deliveryToken: string | null,
  reason: string,
): Record<string, unknown> {
  return JSON.parse(
    sql(`select public.fn_telegram_pause_followup_batch_no_send_for_job(
      '${jobId}', '${claim.workerId}', '${claim.acquiredAt}', '${f.organizationId}',
      ${deliveryToken ? `'${deliveryToken}'::uuid` : "null"}, '${reason}'
    )::text`),
  );
}

function retryTelegramBatchNoOutputForJob(
  f: ReturnType<typeof fixture>,
  jobId: string,
  claim: { workerId: string; acquiredAt: string },
  deliveryToken: string,
): Record<string, unknown> {
  return JSON.parse(
    sql(`select public.fn_telegram_retry_followup_batch_ai_no_output_for_job(
      '${jobId}', '${claim.workerId}', '${claim.acquiredAt}', '${f.organizationId}',
      '${deliveryToken}', clock_timestamp() + interval '2 minutes'
    )::text`),
  );
}

function setupClaimedTelegramBatchJob() {
  const f = fixture({ text: "sim" });
  const ingested = JSON.parse(ingest(f, f.tokenA));
  applyPageOrigin(f, f.tokenA, ingested.message_id, ingested.contact_id, ingested.conversation_id);
  const enrollmentId = createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id, {
    status: "waiting_reply",
    nodeId: "match_reply",
    nodeType: "match_reply",
    updatedAt: new Date(1_767_000_000 * 1000).toISOString(),
    graph: {
      nodes: [
        { id: "match_reply", type: "match_reply", label: "Resposta", config: {} },
        {
          id: "reply_action",
          type: "action",
          label: "Enviar resposta",
          config: { mode: "text", body: "Recebi sua resposta." },
        },
      ],
      edges: [
        {
          id: "match-to-action",
          source: "match_reply",
          target: "reply_action",
          priority: 0,
          condition: { type: "always" },
        },
      ],
    },
  });
  const applied = JSON.parse(
    applyClaimedMatchReplySequence(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
      enrollmentId,
    ),
  );
  const eventClaimToken = randomUUID();
  const intentEventId = prepararClaimDaIntentBatch(f, applied.receipt_id, eventClaimToken, true);
  const queued = enqueueTelegramBatchJob(f, intentEventId, eventClaimToken);
  if (queued.status !== "enqueued") throw new Error("telegram_batch_job_fixture_not_enqueued");
  return { f, applied, enrollmentId, jobId: String(queued.job_id) };
}

function moveLeadUnderTelegramClaim(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  lead: ReturnType<typeof createLeadFixture>,
  enrollmentId: string,
  targetStageId: string,
  idempotencyKey: string,
  sourceStageId = lead.sourceStageId,
): string {
  return sql(`select public.fn_telegram_followup_move_stage_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}', '${sourceStageId}',
    '${targetStageId}', '${enrollmentId}', 1, '${idempotencyKey}'
  )::text`);
}

function openFollowupClarification(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  candidateEnrollmentIds: string[],
  question: string,
  decisionContext = {
    version: "1",
    match_reply: "turn",
    menu_gate: "not_handled",
    human_gate: "not_pending",
    response_eligible: "yes",
  },
): string {
  const ids = [...candidateEnrollmentIds].sort();
  const sqlIds = ids.map((id) => `'${id}'::uuid`).join(", ");
  return sql(`select public.fn_telegram_open_followup_clarification_reserved(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}', array[${sqlIds}],
    '${question.replaceAll("'", "''")}', 1, '${JSON.stringify(decisionContext)}'::jsonb
  )::text`);
}

function secondTelegramInbound(
  f: ReturnType<typeof fixture>,
  telegramMessageId: number,
  text: string,
): {
  fixture: ReturnType<typeof fixture>;
  ingested: { message_id: string; contact_id: string; conversation_id: string };
} {
  const timestamp = 1_767_000_000;
  const body = JSON.stringify({
    update_id: Number(`${Date.now()}${Math.floor(Math.random() * 1000)}`),
    message: {
      message_id: telegramMessageId,
      date: timestamp,
      chat: { id: 5551, type: "private" },
      from: { id: 42, is_bot: false, first_name: "Ana" },
      text,
    },
  }).replaceAll("'", "''");
  sql(`insert into public.webhook_events_log (
      organization_id, channel_session_id, provider, raw_body, status, valid_signature
    ) values (
      '${f.organizationId}', '${f.sessionId}', 'telegram', '${body}', 'received', true
    )`);
  const row = sql(`select json_build_object(
      'archive_id', w.id, 'event_id', e.id
    )::text
    from public.webhook_events_log w
    join public.event_log e on e.organization_id=w.organization_id
      and e.event_type='channel.update_received' and e.entity_kind='webhook_event'
      and e.entity_id=w.id
    where w.organization_id='${f.organizationId}' and w.channel_session_id='${f.sessionId}'
      and w.provider='telegram' and w.raw_body::jsonb #>> '{message,text}'='${text.replaceAll("'", "''")}'
    order by w.received_at desc limit 1`);
  const ids = JSON.parse(row) as { archive_id: string; event_id: string };
  const token = randomUUID();
  sql(`update public.event_log set status='processing', claim_token='${token}'
    where id='${ids.event_id}' and organization_id='${f.organizationId}' and status='pending'`);
  const m2 = {
    ...f,
    archiveId: ids.archive_id,
    eventId: ids.event_id,
    tokenA: token,
    text,
    telegramMessageId,
  };
  const ingested = JSON.parse(ingest(m2, token)) as {
    message_id: string;
    contact_id: string;
    conversation_id: string;
  };
  applyPageOrigin(m2, token, ingested.message_id, ingested.contact_id, ingested.conversation_id);
  return { fixture: m2, ingested };
}

function resolveFollowupClarification(
  m2: ReturnType<typeof secondTelegramInbound>,
  token: string,
  clarificationId: string,
  selectedEnrollmentIds: string[],
): string {
  const ids = selectedEnrollmentIds.length
    ? `array[${selectedEnrollmentIds.map((id) => `'${id}'::uuid`).join(", ")}]`
    : "array[]::uuid[]";
  return sql(`select public.fn_telegram_resolve_followup_clarification_claimed(
    '${m2.fixture.eventId}', '${token}', '${m2.fixture.organizationId}', '${m2.fixture.archiveId}', '${m2.fixture.sessionId}',
    '${m2.ingested.message_id}', '${m2.ingested.contact_id}', '${m2.ingested.conversation_id}', '${clarificationId}', ${ids}
  )::text`);
}

function applyClaimedFollowupStep(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  enrollmentId: string,
  revision: number,
  eventType: "inbound_woke" | "reactivity_replied" = "inbound_woke",
): string {
  return sql(`select public.fn_telegram_followup_apply_step_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}', '${enrollmentId}', ${revision},
    '{"next_eval_at":"2026-12-04T20:00:00.000Z"}'::jsonb,
    jsonb_build_object('node_id', 'waiting', 'event_type', '${eventType}', 'payload', '{}'::jsonb)
  )::text`);
}

function closeProspectingLead(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
  lead: ReturnType<typeof createLeadFixture>,
): string {
  return sql(`select public.fn_telegram_prospecting_refusal_lead_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}', '${lead.leadId}',
    '${lead.sourceStageId}', '${String(lead.expectedUpdatedAt).replaceAll("'", "''")}',
    '${lead.lostStageId}', -1, 'other'
  )::text`);
}

function pendingProspectingClosures(f: ReturnType<typeof fixture>, token: string): string {
  return sql(`select public.fn_telegram_prospecting_refusal_lead_closures_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', null
  )::text`);
}

function applyProspectingLeadEffects(
  f: ReturnType<typeof fixture>,
  token: string,
  closureId: string,
): string {
  return sql(`select public.fn_telegram_prospecting_refusal_lead_effects_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${closureId}'
  )::text`);
}

function cancelProspectingFollowups(
  f: ReturnType<typeof fixture>,
  token: string,
  messageId: string,
  contactId: string,
  conversationId: string,
): string {
  return sql(`select public.fn_telegram_prospecting_refusal_followups_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
    '${messageId}', '${contactId}', '${conversationId}'
  )::text`);
}

function ignore(f: ReturnType<typeof fixture>, token: string): string {
  return sql(`select public.fn_telegram_ignore_claimed(
    '${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}'
  )::text`);
}

function settle(f: ReturnType<typeof fixture>, token: string): string {
  return sql(`with settled as (
    update public.event_log set status='done', claim_token=null, updated_at=now()
    where id='${f.eventId}' and organization_id='${f.organizationId}'
      and status='processing' and claim_token='${token}'
    returning id
  ) select count(*) from settled`);
}

describe("Telegram P05.1: cada write core exige o claim vigente", () => {
  it("restringe o writer interno de etapa ao service role", () => {
    expect(
      sql(`select
        has_function_privilege('service_role',
          'public.fn_crm_lead_stage_transition_write(uuid,uuid,timestamp with time zone,uuid,uuid,numeric,text,text,text,text,jsonb,jsonb,uuid,uuid)',
          'EXECUTE')::text || ':' ||
        has_function_privilege('anon',
          'public.fn_crm_lead_stage_transition_write(uuid,uuid,timestamp with time zone,uuid,uuid,numeric,text,text,text,text,jsonb,jsonb,uuid,uuid)',
          'EXECUTE')::text || ':' ||
        has_function_privilege('authenticated',
          'public.fn_crm_lead_stage_transition_write(uuid,uuid,timestamp with time zone,uuid,uuid,numeric,text,text,text,text,jsonb,jsonb,uuid,uuid)',
          'EXECUTE')::text`),
    ).toBe("true:false:false");
    expect(
      sql(`select
        has_table_privilege('service_role', 'public.crm_lead_stage_finance_intents', 'SELECT')::text || ':' ||
        has_table_privilege('anon', 'public.crm_lead_stage_finance_intents', 'SELECT')::text || ':' ||
        has_table_privilege('authenticated', 'public.crm_lead_stage_finance_intents', 'INSERT')::text`),
    ).toBe("true:false:false");
    expect(
      sql(`select
        has_function_privilege('service_role',
          'public.fn_claim_crm_lead_stage_finance_intents(uuid,integer)', 'EXECUTE')::text || ':' ||
        has_function_privilege('anon',
          'public.fn_claim_crm_lead_stage_finance_intents(uuid,integer)', 'EXECUTE')::text || ':' ||
        has_function_privilege('authenticated',
          'public.fn_retry_crm_lead_stage_finance_intent(uuid,uuid,text)', 'EXECUTE')::text`),
    ).toBe("true:false:false");
  });

  it("writer compartilhado executa movimento genérico sem claim e grava evento/timeline", () => {
    const f = fixture({ text: "generic stage writer" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const lead = createLeadFixture(f, ingested.contact_id);
    const targetStageId = randomUUID();
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    sql(`insert into public.crm_stages (
      id, organization_id, pipeline_id, name, slug, position
    ) values (
      '${targetStageId}', '${f.organizationId}', '${lead.pipelineId}',
      'Comum', 'comum-${suffix}', 3
    )`);
    const activity = JSON.stringify({
      organization_id: f.organizationId,
      lead_id: lead.leadId,
      contact_id: ingested.contact_id,
      source_module: "crm",
      source_id: lead.leadId,
      type: "stage_changed",
      actor_kind: "system",
      reason: "Shared stage writer test",
      payload: {
        from_stage_id: lead.sourceStageId,
        to_stage_id: targetStageId,
        pipeline_id: lead.pipelineId,
      },
    }).replaceAll("'", "''");
    const resultOutput = sql(`begin;
        set local role service_role;
        select public.fn_crm_lead_stage_transition_write(
          '${f.organizationId}', '${lead.leadId}', '${lead.expectedUpdatedAt}',
          '${lead.sourceStageId}', '${targetStageId}', 1000,
          null, null, 'generic_test', 'req-shared-writer',
          '{"actor_type":"system"}'::jsonb, '${activity}'::jsonb, null, null
        )::text;
        commit;`);
    const resultLine = resultOutput.split(/\r?\n/).find((line) => line.trim().startsWith("{"));
    expect(resultLine).toBeDefined();
    const result = JSON.parse(resultLine!);
    expect(result).toMatchObject({
      lead: { id: lead.leadId, stage_id: targetStageId },
      event_error: null,
      activity_error: null,
    });
    expect(
      sql(`select
        (select count(*) from public.event_log
          where organization_id='${f.organizationId}' and event_type='lead.stage_changed'
            and entity_kind='crm_lead' and entity_id='${lead.leadId}')::text || ':' ||
        (select count(*) from public.crm_lead_activities
          where organization_id='${f.organizationId}' and lead_id='${lead.leadId}'
            and reason='Shared stage writer test')::text`),
    ).toBe("1:1");
  });

  it("grava intent financeira atômica e a claim respeita ordem por lead", () => {
    const f = fixture({ text: "generic terminal stage writer" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const lead = createLeadFixture(f, ingested.contact_id);
    const wonStageId = randomUUID();
    const secondIntentId = randomUUID();
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    sql(`insert into public.crm_stages (
      id, organization_id, pipeline_id, name, slug, position, is_won
    ) values (
      '${wonStageId}', '${f.organizationId}', '${lead.pipelineId}',
      'Ganho', 'ganho-${suffix}', 3, true
    )`);
    const activity = JSON.stringify({
      organization_id: f.organizationId,
      lead_id: lead.leadId,
      contact_id: ingested.contact_id,
      source_module: "crm",
      source_id: lead.leadId,
      type: "stage_changed",
      actor_kind: "system",
      reason: "Terminal stage with durable finance intent",
      payload: { from_stage_id: lead.sourceStageId, to_stage_id: wonStageId },
    }).replaceAll("'", "''");
    sql(`begin;
      set local role service_role;
      select public.fn_crm_lead_stage_transition_write(
        '${f.organizationId}', '${lead.leadId}', '${lead.expectedUpdatedAt}',
        '${lead.sourceStageId}', '${wonStageId}', 1000,
        null, null, 'generic_test', 'req-terminal-writer',
        '{"actor_type":"system"}'::jsonb, '${activity}'::jsonb, null, null
      )::text;
      commit;`);

    const created = JSON.parse(
      sql(`select json_build_object(
        'status', status, 'request_id', request_id, 'won', destination_is_won,
        'lead_id', lead_id, 'attempts', attempts
      )::text from public.crm_lead_stage_finance_intents
       where organization_id='${f.organizationId}' and lead_id='${lead.leadId}'`),
    );
    expect(created).toEqual({
      status: "pending",
      request_id: "req-terminal-writer",
      won: true,
      lead_id: lead.leadId,
      attempts: 0,
    });

    sql(`set role service_role; insert into public.crm_lead_stage_finance_intents (
      id, organization_id, lead_id, transition_key, request_id, pipeline_id,
      from_stage_id, to_stage_id, destination_is_won, destination_is_lost, service_origin
    ) values (
      '${secondIntentId}', '${f.organizationId}', '${lead.leadId}', 'second', 'req-second',
      '${lead.pipelineId}', '${lead.sourceStageId}', '${wonStageId}', true, false, 'test'
    ); reset role;`);
    const claim = () =>
      JSON.parse(
        sql(`select json_build_object('id', id, 'token', claim_token, 'status', status)::text
          from public.fn_claim_crm_lead_stage_finance_intents('${randomUUID()}', 10)`),
      );
    const firstClaim = claim();
    expect(firstClaim).toMatchObject({ status: "running" });
    expect(firstClaim.id).not.toBe(secondIntentId);
    expect(
      sql(
        `select count(*) from public.fn_claim_crm_lead_stage_finance_intents('${randomUUID()}', 10)`,
      ),
    ).toBe("0");
    expect(
      sql(
        `select public.fn_finish_crm_lead_stage_finance_intent('${firstClaim.id}', '${randomUUID()}')::text`,
      ),
    ).toBe("false");
    sql(`set role service_role;
      update public.crm_lead_stage_finance_intents
        set locked_at=now() - interval '3 minutes'
        where id='${firstClaim.id}';
      reset role;`);
    const reclaimed = claim();
    expect(reclaimed).toMatchObject({ id: firstClaim.id, status: "running" });
    expect(reclaimed.token).not.toBe(firstClaim.token);
    expect(
      sql(
        `select public.fn_finish_crm_lead_stage_finance_intent('${firstClaim.id}', '${firstClaim.token}')::text`,
      ),
    ).toBe("false");
    expect(
      sql(
        `select public.fn_finish_crm_lead_stage_finance_intent('${reclaimed.id}', '${reclaimed.token}')::text`,
      ),
    ).toBe("true");
    const secondClaim = claim();
    expect(secondClaim).toMatchObject({ id: secondIntentId, status: "running" });
    expect(
      sql(`select public.fn_retry_crm_lead_stage_finance_intent(
        '${secondClaim.id}', '${secondClaim.token}', 'transient_test_error'
      )::text`),
    ).toBe("pending");
    expect(
      JSON.parse(
        sql(`select json_build_object(
          'status', status, 'attempts', attempts, 'error', last_error,
          'unlocked', locked_by is null and locked_at is null and claim_token is null
        )::text from public.crm_lead_stage_finance_intents where id='${secondIntentId}'`),
      ),
    ).toMatchObject({
      status: "pending",
      attempts: 1,
      error: "transient_test_error",
      unlocked: true,
    });
    sql(`set role service_role;
      update public.crm_lead_stage_finance_intents
        set attempts=7, run_after=now() - interval '1 second'
        where id='${secondIntentId}';
      reset role;`);
    const eighthClaim = claim();
    expect(eighthClaim).toMatchObject({ id: secondIntentId, status: "running" });
    expect(
      sql(`select public.fn_retry_crm_lead_stage_finance_intent(
        '${eighthClaim.id}', '${eighthClaim.token}', 'repeated_test_error'
      )::text`),
    ).toBe("dead");
    expect(
      sql(`select status from public.crm_lead_stage_finance_intents where id='${secondIntentId}'`),
    ).toBe("dead");
  });

  it("versiona a política organizacional sem sobrescrever outras preferências", () => {
    const f = fixture();
    sql(`update public.organizations
      set settings = '{"routing":{"mode":"manual"},"telegram":{"other_setting":true}}'::jsonb
      where id='${f.organizationId}'`);
    const policy = (value: string) =>
      sql(`select public.fn_definir_politica_followup_telegram(
        '${f.organizationId}', '${value}'
      )::text`);

    expect(JSON.parse(policy("clarify_ambiguous"))).toEqual({
      policy: "clarify_ambiguous",
      version: 1,
    });
    expect(JSON.parse(policy("clarify_ambiguous"))).toEqual({
      policy: "clarify_ambiguous",
      version: 1,
    });
    expect(JSON.parse(policy("one_at_a_time"))).toEqual({
      policy: "one_at_a_time",
      version: 2,
    });
    expect(
      sql(`select settings->'routing'->>'mode' || ':' ||
        (settings->'telegram'->>'other_setting') || ':' ||
        (settings->'telegram'->'followup_reply'->>'policy') || ':' ||
        (settings->'telegram'->'followup_reply'->>'version')
        from public.organizations where id='${f.organizationId}'`),
    ).toBe("manual:true:one_at_a_time:2");
    expect(() => policy("not-a-policy")).toThrow(/telegram_followup_response_policy_invalid/);
    expect(() =>
      sql(`select public.fn_definir_politica_followup_telegram('${f.organizationId}', null)`),
    ).toThrow(/telegram_followup_response_policy_invalid/);
  });

  it("avança o lote inteiro com uma decisão/intenção e replay estável", () => {
    const f = fixture({ text: "a resposta reconhece os dois fluxos" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const twin = createTelegramContactTwin(f, ingested.contact_id);
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const enrollmentIds = [
      createFollowupEnrollment(f, twin.contactId, twin.conversationId, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
      createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
    ].sort();
    const decide = () =>
      applyClaimedMatchReplyBatch(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentIds,
      );

    expect(JSON.parse(decide())).toMatchObject({
      status: "applied",
      replayed: false,
      owner: "followup",
    });
    expect(JSON.parse(decide())).toMatchObject({
      status: "applied",
      replayed: true,
      owner: "followup",
    });
    expect(
      sql(`select
        (select count(*)::text from public.followup_enrollment_events
          where organization_id='${f.organizationId}' and enrollment_id in ('${enrollmentIds.join("','")}')) || ':' ||
        (select count(*)::text from public.telegram_inbound_response_decisions
          where organization_id='${f.organizationId}' and message_id='${ingested.message_id}') || ':' ||
        (select count(*)::text from public.event_log
          where organization_id='${f.organizationId}' and event_type='telegram.inbound_response_intent'
            and payload->>'message_id'='${ingested.message_id}')`),
    ).toBe("2:1:1");
  });

  it("abre uma clarificação cercada uma vez e rejeita claim substituído", () => {
    const f = fixture({ text: "sim, os dois" });
    expect(
      JSON.parse(
        sql(`select public.fn_definir_politica_followup_telegram(
          '${f.organizationId}', 'clarify_ambiguous'
        )::text`),
      ),
    ).toEqual({ policy: "clarify_ambiguous", version: 1 });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const twin = createTelegramContactTwin(f, ingested.contact_id);
    const enrollmentIds = [
      createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
      createFollowupEnrollment(f, twin.contactId, twin.conversationId, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
    ].sort();
    const question = "Você está falando do interesse A ou do interesse B?";
    const open = (token: string) =>
      openFollowupClarification(
        f,
        token,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentIds,
        question,
      );

    sql(`update public.event_log set claim_token='${f.tokenB}'
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    expect(() => open(f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(
      sql(`select count(*) from public.telegram_followup_clarifications
        where organization_id='${f.organizationId}'`),
    ).toBe("0");

    expect(JSON.parse(open(f.tokenB))).toMatchObject({ status: "opened" });
    expect(JSON.parse(open(f.tokenB))).toMatchObject({ status: "replayed" });
    expect(
      sql(`select
        (select count(*)::text from public.telegram_followup_clarifications
          where organization_id='${f.organizationId}' and source_message_id='${ingested.message_id}') || ':' ||
        (select count(*)::text from public.telegram_inbound_response_decisions
          where organization_id='${f.organizationId}' and message_id='${ingested.message_id}') || ':' ||
        (select count(*)::text from public.event_log
          where organization_id='${f.organizationId}' and event_type='telegram.inbound_response_intent'
            and payload->>'message_id'='${ingested.message_id}')`),
    ).toBe("1:1:1");
    expect(
      sql(`select d.intent_payload->>'response_resolution' || ':' ||
        (d.intent_payload->'followup_enrollment_ids' = to_jsonb(array['${enrollmentIds.join("','")}']::uuid[]))::text
        from public.telegram_inbound_response_decisions d
        where d.organization_id='${f.organizationId}' and d.message_id='${ingested.message_id}'`),
    ).toBe("clarification_pending:true");
  });

  it("expõe apenas a abertura reservada e mantém a função core inacessível ao service_role", () => {
    expect(
      sql(`select
        has_function_privilege('service_role',
          'public.fn_telegram_open_followup_clarification_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid[],text,bigint,jsonb)', 'execute')::text
        || ':' ||
        has_function_privilege('service_role',
          'public.fn_telegram_open_followup_clarification_reserved(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid[],text,bigint,jsonb)', 'execute')::text
        || ':' ||
        has_function_privilege('service_role',
          'public.fn_telegram_guard_clarification_candidate_lease()', 'execute')::text`),
    ).toBe("false:true:false");
  });

  it("reserva candidatos pendentes e selecionados do cron até o settlement", () => {
    const f = fixture({ text: "sim, os dois" });
    sql(`select public.fn_definir_politica_followup_telegram(
      '${f.organizationId}', 'clarify_ambiguous'
    )`);
    const m1 = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(f, f.tokenA, m1.message_id, m1.contact_id, m1.conversation_id);
    const twin = createTelegramContactTwin(f, m1.contact_id);
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const ids = [
      createFollowupEnrollment(f, m1.contact_id, m1.conversation_id, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
      createFollowupEnrollment(f, twin.contactId, twin.conversationId, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
    ].sort();
    const opened = JSON.parse(
      openFollowupClarification(
        f,
        f.tokenA,
        m1.message_id,
        m1.contact_id,
        m1.conversation_id,
        ids,
        "Você quis dizer A ou B?",
      ),
    ) as { clarification_id: string };
    const sqlIds = ids.map((id) => `'${id}'::uuid`).join(", ");

    expect(
      sql(`select count(*) from public.fn_claim_due_followup_enrollments(100, 60)
        where id in (${sqlIds})`),
    ).toBe("0");

    const m2 = secondTelegramInbound(f, 16, "A");
    expect(
      JSON.parse(
        resolveFollowupClarification(m2, m2.fixture.tokenA, opened.clarification_id, [ids[0]]),
      ),
    ).toMatchObject({ status: "resolved" });
    expect(
      sql(`select count(*) from public.fn_claim_due_followup_enrollments(100, 60)
        where id in (${sqlIds})`),
    ).toBe("0");
  });

  it("recusa abrir esclarecimento sobre enrollment com lease ativo e expira o pendente vencido", () => {
    const f = fixture({ text: "sim, os dois" });
    sql(`select public.fn_definir_politica_followup_telegram(
      '${f.organizationId}', 'clarify_ambiguous'
    )`);
    const m1 = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(f, f.tokenA, m1.message_id, m1.contact_id, m1.conversation_id);
    const twin = createTelegramContactTwin(f, m1.contact_id);
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const ids = [
      createFollowupEnrollment(f, m1.contact_id, m1.conversation_id, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
      createFollowupEnrollment(f, twin.contactId, twin.conversationId, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
    ].sort();
    const sqlIds = ids.map((id) => `'${id}'::uuid`).join(", ");
    sql(`update public.followup_enrollments
      set claimed_until=now()+interval '5 minutes'
      where organization_id='${f.organizationId}' and id='${ids[0]}'`);
    expect(() =>
      openFollowupClarification(
        f,
        f.tokenA,
        m1.message_id,
        m1.contact_id,
        m1.conversation_id,
        ids,
        "Você quis dizer A ou B?",
      ),
    ).toThrow(/candidate_claimed/);
    expect(
      sql(`select count(*) from public.telegram_followup_clarifications
        where organization_id='${f.organizationId}'`),
    ).toBe("0");

    sql(`update public.followup_enrollments set claimed_until=null
      where organization_id='${f.organizationId}' and id in (${sqlIds})`);
    const opened = JSON.parse(
      openFollowupClarification(
        f,
        f.tokenA,
        m1.message_id,
        m1.contact_id,
        m1.conversation_id,
        ids,
        "Você quis dizer A ou B?",
      ),
    ) as { clarification_id: string };
    sql(`update public.telegram_followup_clarifications
      set created_at=now()-interval '2 days', expires_at=now()-interval '1 second'
      where id='${opened.clarification_id}'`);

    const m2 = secondTelegramInbound(f, 17, "ainda pensando");
    const reopened = JSON.parse(
      openFollowupClarification(
        m2.fixture,
        m2.fixture.tokenA,
        m2.ingested.message_id,
        m2.ingested.contact_id,
        m2.ingested.conversation_id,
        ids,
        "Você quis dizer A ou B?",
      ),
    ) as { status: string };
    expect(reopened.status).toBe("opened");
    expect(
      sql(`select string_agg(status, ',' order by created_at)
        from public.telegram_followup_clarifications
        where organization_id='${f.organizationId}'`),
    ).toBe("expired,pending");
  });

  it("devolve ao cron candidatos quando a pergunta pendente venceu", () => {
    const f = fixture({ text: "sim, os dois" });
    sql(`select public.fn_definir_politica_followup_telegram(
      '${f.organizationId}', 'clarify_ambiguous'
    )`);
    const m1 = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(f, f.tokenA, m1.message_id, m1.contact_id, m1.conversation_id);
    const twin = createTelegramContactTwin(f, m1.contact_id);
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const ids = [
      createFollowupEnrollment(f, m1.contact_id, m1.conversation_id, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
      createFollowupEnrollment(f, twin.contactId, twin.conversationId, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
    ].sort();
    const opened = JSON.parse(
      openFollowupClarification(
        f,
        f.tokenA,
        m1.message_id,
        m1.contact_id,
        m1.conversation_id,
        ids,
        "Você quis dizer A ou B?",
      ),
    ) as { clarification_id: string };
    sql(`update public.telegram_followup_clarifications
      set created_at=now()-interval '2 days', expires_at=now()-interval '1 second'
      where id='${opened.clarification_id}'`);
    const sqlIds = ids.map((id) => `'${id}'::uuid`).join(", ");

    expect(
      sql(`select count(*) from public.fn_claim_due_followup_enrollments(100, 60)
        where id in (${sqlIds})`),
    ).toBe("2");
  });

  it("resolve M2 sob claim mantendo M1 como fonte, com subconjunto e replay estável", () => {
    const f = fixture({ text: "sim, os dois", telegramMessageId: 15 });
    sql(`select public.fn_definir_politica_followup_telegram(
      '${f.organizationId}', 'clarify_ambiguous'
    )`);
    const m1 = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(f, f.tokenA, m1.message_id, m1.contact_id, m1.conversation_id);
    const twin = createTelegramContactTwin(f, m1.contact_id);
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const ids = [
      createFollowupEnrollment(f, m1.contact_id, m1.conversation_id, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
      createFollowupEnrollment(f, twin.contactId, twin.conversationId, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
    ].sort();
    const opened = JSON.parse(
      openFollowupClarification(
        f,
        f.tokenA,
        m1.message_id,
        m1.contact_id,
        m1.conversation_id,
        ids,
        "Você quer dizer A ou B?",
      ),
    ) as { clarification_id: string };
    const m2 = secondTelegramInbound(f, 16, "A");
    const resolve = (token: string, selected = [ids[0]]) =>
      resolveFollowupClarification(m2, token, opened.clarification_id, selected);

    expect(() => resolve(f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(
      sql(`select status from public.telegram_followup_clarifications
      where id='${opened.clarification_id}'`),
    ).toBe("pending");
    expect(() => resolve(m2.fixture.tokenA, [...ids].reverse())).toThrow(/selection_invalid/);
    expect(() => resolve(m2.fixture.tokenA, [ids[0], ids[0]])).toThrow(/selection_invalid/);
    expect(() => resolve(m2.fixture.tokenA, [randomUUID()])).toThrow(/outside_snapshot/);
    expect(
      sql(`select status from public.telegram_followup_clarifications
      where id='${opened.clarification_id}'`),
    ).toBe("pending");
    expect(JSON.parse(resolve(m2.fixture.tokenA))).toMatchObject({
      status: "resolved",
      replayed: false,
    });
    expect(JSON.parse(resolve(m2.fixture.tokenA))).toMatchObject({
      status: "resolved",
      replayed: true,
    });
    expect(
      sql(`select
      c.status || ':' || (c.source_message_id='${m1.message_id}')::text || ':' ||
      (c.resolution_message_id='${m2.ingested.message_id}')::text || ':' ||
      (c.resolution_event_id='${m2.fixture.eventId}')::text || ':' ||
      (c.resolution_archive_id='${m2.fixture.archiveId}')::text || ':' ||
      (c.resolved_enrollment_ids= array['${ids[0]}']::uuid[])::text
      from public.telegram_followup_clarifications c where c.id='${opened.clarification_id}'`),
    ).toBe("resolved:true:true:true:true:true");
    expect(
      sql(`select
      d.owner || ':' || (d.intent_payload->>'response_resolution') || ':' ||
      d.intent_event_id::text || ':' ||
      (e.payload#>>'{intent_payload,inbound_message_id}'='${m1.message_id}')::text || ':' ||
      (e.payload#>>'{intent_payload,response_resolution}'='clarification_answer')::text || ':' ||
      (e.payload#>'{intent_payload,followup_enrollment_ids}'=to_jsonb(array['${ids[0]}']::uuid[]))::text
      from public.telegram_inbound_response_decisions d
      join public.event_log e on e.id=d.intent_event_id
      where d.organization_id='${f.organizationId}' and d.message_id='${m1.message_id}'`),
    ).toBe(
      `followup:clarification_pending:${sql(`select intent_event_id::text from public.telegram_followup_clarifications where id='${opened.clarification_id}'`)}:true:true:true`,
    );
  });

  it("cancela a clarificação sem ativar a intent M1", () => {
    const f = fixture({ text: "sim, os dois", telegramMessageId: 15 });
    sql(`select public.fn_definir_politica_followup_telegram(
      '${f.organizationId}', 'clarify_ambiguous'
    )`);
    const m1 = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(f, f.tokenA, m1.message_id, m1.contact_id, m1.conversation_id);
    const twin = createTelegramContactTwin(f, m1.contact_id);
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const ids = [
      createFollowupEnrollment(f, m1.contact_id, m1.conversation_id, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
      createFollowupEnrollment(f, twin.contactId, twin.conversationId, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
    ].sort();
    const opened = JSON.parse(
      openFollowupClarification(
        f,
        f.tokenA,
        m1.message_id,
        m1.contact_id,
        m1.conversation_id,
        ids,
        "Você quer dizer A ou B?",
      ),
    ) as { clarification_id: string };
    const m2 = secondTelegramInbound(f, 16, "Cancelar");
    const resolve = () =>
      resolveFollowupClarification(m2, m2.fixture.tokenA, opened.clarification_id, []);
    expect(JSON.parse(resolve())).toMatchObject({
      status: "cancelled",
      selected_enrollment_ids: [],
      replayed: false,
    });
    expect(JSON.parse(resolve())).toMatchObject({ status: "cancelled", replayed: true });
    expect(
      sql(`select c.status || ':' || (c.resolved_enrollment_ids is null)::text || ':' ||
      (e.status='pending')::text || ':' || (e.payload->>'resolution_state') || ':' ||
      (e.payload#>>'{intent_payload,response_resolution}')
      from public.telegram_followup_clarifications c join public.event_log e on e.id=c.intent_event_id
      where c.id='${opened.clarification_id}'`),
    ).toBe("cancelled:true:true:cancelled:clarification_pending");
    const sqlIds = ids.map((id) => `'${id}'::uuid`).join(", ");
    expect(
      sql(`select count(*) from public.fn_claim_due_followup_enrollments(100, 60)
        where id in (${sqlIds})`),
    ).toBe("2");
  });

  it("persiste respostas salvas por enrollment na mesma transação sem duplicá-las na trilha", () => {
    const f = fixture({ text: "Catarina" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const twin = createTelegramContactTwin(f, ingested.contact_id);
    const lead = createLeadFixture(f, ingested.contact_id);
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const contactNameEnrollment = createFollowupEnrollment(f, twin.contactId, twin.conversationId, {
      status: "waiting_reply",
      nodeId: "match_reply",
      nodeType: "match_reply",
      updatedAt: sentAt,
      saveTo: { kind: "contact_name" },
    });
    const leadCustomEnrollment = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
        saveTo: { kind: "lead_custom", key: "nome_preferido" },
      },
    );
    const enrollmentIds = [contactNameEnrollment, leadCustomEnrollment].sort();
    const savedRepliesByEnrollment = {
      [contactNameEnrollment]: {
        save_to: { kind: "contact_name" } as const,
        value: "  Catarina  ",
      },
      [leadCustomEnrollment]: {
        save_to: { kind: "lead_custom", key: "nome_preferido" } as const,
        value: "Catarina",
      },
    };
    const decide = () =>
      applyClaimedMatchReplyBatch(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentIds,
        { savedRepliesByEnrollment },
      );

    expect(JSON.parse(decide())).toMatchObject({ status: "applied", replayed: false });
    expect(JSON.parse(decide())).toMatchObject({ status: "applied", replayed: true });
    expect(
      sql(
        `select name from public.contacts where organization_id='${f.organizationId}' and id='${twin.contactId}'`,
      ),
    ).toBe("Catarina");
    expect(
      sql(
        `select custom_fields->>'nome_preferido' from public.crm_leads where organization_id='${f.organizationId}' and id='${lead.leadId}'`,
      ),
    ).toBe("Catarina");
    expect(
      sql(`select count(*)::text from public.followup_enrollment_events
      where organization_id='${f.organizationId}' and enrollment_id in ('${enrollmentIds.join("','")}')
        and payload::text like '%Catarina%'`),
    ).toBe("0");
  });

  it("rejeita destino de resposta salva que não corresponde ao nó antes de avançar o lote", () => {
    const f = fixture({ text: "Resposta" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        saveTo: { kind: "contact_name" },
        updatedAt: sentAt,
      },
    );

    expect(() =>
      applyClaimedMatchReplyBatch(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        [enrollmentId],
        {
          savedRepliesByEnrollment: {
            [enrollmentId]: {
              save_to: { kind: "lead_custom", key: "nao_configurado" },
              value: "Resposta",
            },
          },
        },
      ),
    ).toThrow(/telegram_match_reply_batch_saved_reply_target_mismatch/);
    expect(
      sql(`select status || ':' || revision::text || ':' ||
      (select count(*)::text from public.followup_enrollment_events where enrollment_id='${enrollmentId}')
      from public.followup_enrollments where organization_id='${f.organizationId}' and id='${enrollmentId}'`),
    ).toBe("waiting_reply:1:0");
  });

  it("valida todas as revisões antes do primeiro avanço e recusa IDs nulos", () => {
    const f = fixture({ text: "resposta do lote" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const twin = createTelegramContactTwin(f, ingested.contact_id);
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const enrollmentIds = [
      createFollowupEnrollment(f, twin.contactId, twin.conversationId, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
      createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      }),
    ].sort();

    expect(() =>
      applyClaimedMatchReplyBatch(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentIds,
        { staleRevisionFor: enrollmentIds[1] },
      ),
    ).toThrow(/telegram_match_reply_batch_enrollment_stale/);
    expect(
      sql(`select
        (select count(*)::text from public.followup_enrollment_events
          where organization_id='${f.organizationId}' and enrollment_id in ('${enrollmentIds.join("','")}')) || ':' ||
        (select count(*)::text from public.telegram_inbound_response_decisions
          where organization_id='${f.organizationId}' and message_id='${ingested.message_id}') || ':' ||
        (select count(*)::text from public.event_log
          where organization_id='${f.organizationId}' and event_type='telegram.inbound_response_intent'
            and payload->>'message_id'='${ingested.message_id}')`),
    ).toBe("0:0:0");
    expect(
      sql(`select public.fn_telegram_followup_payload_contract_ok(
        '{"followup_enrollment_ids":[null],"inbound_message_id":"${ingested.message_id}",
          "response_policy":"all_recognized","response_resolution":"all_explicit","policy_version":1}'::jsonb
      )::text`),
    ).toBe("false");
  });

  it("persiste uma única decisão de owner e intent sob claim, com replay estável", () => {
    const f = fixture({ text: "resposta para a pergunta do fluxo" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const intentKey = `telegram-response:${ingested.message_id}`;
    const context = {
      version: 1,
      match_reply: "turn",
      menu_gate: "not_handled",
      human_gate: "not_pending",
      response_eligible: "yes",
    };
    const intent = {
      kind: "followup_turn",
      idempotency_key: intentKey,
      payload: {
        followup_enrollment_id: randomUUID(),
        inbound_message_id: ingested.message_id,
      },
    };
    const decide = (
      owner: string,
      claimToken = f.tokenA,
      selectedIntent = intent,
      selectedContext = context,
    ) =>
      sql(`select public.fn_telegram_decide_inbound_claimed(
        '${f.eventId}', '${claimToken}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
        '${ingested.message_id}', '${ingested.contact_id}', '${ingested.conversation_id}',
        '${owner}', '${JSON.stringify(selectedContext)}'::jsonb, '${JSON.stringify(selectedIntent)}'::jsonb
      )::text`);
    const readDecision = (
      claimToken = f.tokenA,
      scope: Partial<{
        organizationId: string;
        archiveId: string;
        sessionId: string;
        messageId: string;
        contactId: string;
        conversationId: string;
      }> = {},
    ) =>
      sql(`select public.fn_telegram_read_inbound_decision_claimed(
        '${f.eventId}', '${claimToken}', '${scope.organizationId ?? f.organizationId}',
        '${scope.archiveId ?? f.archiveId}', '${scope.sessionId ?? f.sessionId}',
        '${scope.messageId ?? ingested.message_id}', '${scope.contactId ?? ingested.contact_id}',
        '${scope.conversationId ?? ingested.conversation_id}'
      )::text`);

    expect(JSON.parse(readDecision())).toEqual({ status: "not_found" });
    const first = JSON.parse(decide("followup"));
    const replay = JSON.parse(decide("followup"));
    expect(first).toMatchObject({ status: "decided", owner: "followup", replayed: false });
    expect(replay).toMatchObject({
      status: "decided",
      owner: "followup",
      replayed: true,
      decision_id: first.decision_id,
      intent_event_id: first.intent_event_id,
    });
    expect(JSON.parse(readDecision())).toMatchObject({
      status: "found",
      decision_id: first.decision_id,
      owner: "followup",
      decision_context: context,
      intent_kind: "followup_turn",
      intent_idempotency_key: intentKey,
      intent_payload: intent.payload,
      intent_event_id: first.intent_event_id,
      intent_event_status: "pending",
    });
    expect(() => readDecision(f.tokenA, { organizationId: randomUUID() })).toThrow(
      /event_log_claim_lost/,
    );
    expect(() => readDecision(f.tokenA, { archiveId: randomUUID() })).toThrow(
      /telegram_inbound_decision_read_event_scope_mismatch/,
    );
    expect(() => readDecision(f.tokenA, { contactId: randomUUID() })).toThrow(
      /telegram_inbound_decision_read_scope_mismatch/,
    );
    expect(
      sql(`select count(*)::text from public.telegram_inbound_response_decisions
        where organization_id='${f.organizationId}' and message_id='${ingested.message_id}'`),
    ).toBe("1");
    expect(
      sql(`select count(*)::text from public.event_log
        where organization_id='${f.organizationId}'
          and event_type='telegram.inbound_response_intent'
          and payload->>'message_id'='${ingested.message_id}'`),
    ).toBe("1");
    expect(() => decide("followup", f.tokenA, intent, { ...context, menu_gate: null })).toThrow(
      /telegram_inbound_decision_context_invalid/,
    );
    expect(
      sql(`select (
        select relrowsecurity from pg_class where oid='public.telegram_inbound_response_decisions'::regclass
      )::text || ':' ||
      has_table_privilege('anon', 'public.telegram_inbound_response_decisions', 'SELECT')::text || ':' ||
      has_table_privilege('authenticated', 'public.telegram_inbound_response_decisions', 'SELECT')::text || ':' ||
      has_table_privilege('service_role', 'public.telegram_inbound_response_decisions', 'SELECT')::text`),
    ).toBe("true:false:false:false");
    expect(
      sql(`select
        has_function_privilege('service_role', 'public.fn_telegram_decide_inbound_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,text,jsonb,jsonb)', 'EXECUTE')::text || ':' ||
        has_function_privilege('anon', 'public.fn_telegram_decide_inbound_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,text,jsonb,jsonb)', 'EXECUTE')::text || ':' ||
        has_function_privilege('authenticated', 'public.fn_telegram_decide_inbound_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,text,jsonb,jsonb)', 'EXECUTE')::text`),
    ).toBe("true:false:false");

    const conflictingContext = { ...context, match_reply: "no_turn" };
    const conflictingIntent = {
      kind: "inbound_turn",
      idempotency_key: intentKey,
      payload: {
        inbound_message_id: ingested.message_id,
        conversation_id: ingested.conversation_id,
        contact_id: ingested.contact_id,
        channel_session_id: f.sessionId,
      },
    };
    expect(() => decide("agent", f.tokenA, conflictingIntent, conflictingContext)).toThrow(
      /telegram_inbound_decision_conflict/,
    );
    expect(() => decide("followup", f.tokenB)).toThrow(/event_log_claim_lost/);
    expect(() => readDecision(f.tokenB)).toThrow(/event_log_claim_lost/);

    sql(`update public.event_log set claim_token='${f.tokenB}'
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    expect(() => readDecision(f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(JSON.parse(readDecision(f.tokenB))).toMatchObject({
      status: "found",
      decision_id: first.decision_id,
      owner: "followup",
      intent_event_id: first.intent_event_id,
    });
    expect(
      sql(`select owner || ':' || intent_event_id::text
        from public.telegram_inbound_response_decisions
        where organization_id='${f.organizationId}' and message_id='${ingested.message_id}'`),
    ).toBe(`followup:${first.intent_event_id}`);
  });

  it("aplica follow-up com CAS e evento atômicos, replay-safe e cercados pelo claim", () => {
    const f = fixture();
    const ingested = JSON.parse(ingest(f, f.tokenA));
    expect(ingested).toMatchObject({ status: "ingested" });
    expect(
      JSON.parse(
        applyPageOrigin(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ).status,
    ).toBe("not_applicable");
    const enrollmentId = createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id);

    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
      'enrollment', (select json_build_object(
        'revision', revision, 'status', status, 'current_node_id', current_node_id,
        'next_eval_at', next_eval_at
      ) from public.followup_enrollments
        where id='${enrollmentId}' and organization_id='${f.organizationId}'),
      'events', (select count(*) from public.followup_enrollment_events
        where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}')
    )::text`),
      );

    expect(
      JSON.parse(
        applyClaimedFollowupStep(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          enrollmentId,
          1,
        ),
      ),
    ).toEqual({ status: "applied", revision: 2 });
    const afterApply = snapshot();
    expect(afterApply.enrollment).toMatchObject({
      revision: 2,
      status: "active",
      current_node_id: "waiting",
    });
    expect(afterApply.events).toBe(1);

    expect(
      JSON.parse(
        applyClaimedFollowupStep(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          enrollmentId,
          1,
        ),
      ),
    ).toEqual({ status: "already_applied", revision: 2 });
    expect(
      JSON.parse(
        applyClaimedFollowupStep(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          enrollmentId,
          1,
          "reactivity_replied",
        ),
      ),
    ).toEqual({ status: "stale", revision: 2 });
    expect(snapshot()).toEqual(afterApply);

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    const afterReclaim = snapshot();
    expect(() =>
      applyClaimedFollowupStep(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentId,
        2,
      ),
    ).toThrow(/event_log_claim_lost/);
    expect(snapshot()).toEqual(afterReclaim);

    expect(
      JSON.parse(
        applyClaimedFollowupStep(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          enrollmentId,
          1,
        ),
      ),
    ).toEqual({ status: "already_applied", revision: 2 });
    expect(snapshot()).toEqual(afterApply);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("vincula match_reply exato, CAS, owner e intent no mesmo commit, com replay estável", () => {
    const f = fixture({ text: "1" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      },
    );
    const decision = () =>
      JSON.parse(
        applyClaimedMatchReplyDecision(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          enrollmentId,
        ),
      );

    const first = decision();
    expect(first).toMatchObject({
      status: "applied",
      replayed: false,
      owner: "followup",
      revision: 2,
    });
    expect(decision()).toMatchObject({
      status: "applied",
      replayed: true,
      owner: "followup",
      revision: 2,
      decision_id: first.decision_id,
      intent_event_id: first.intent_event_id,
    });
    expect(
      sql(`select
        (select count(*) from public.followup_enrollment_events
          where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}')::text || ':' ||
        (select count(*) from public.telegram_inbound_response_decisions
          where organization_id='${f.organizationId}' and message_id='${ingested.message_id}')::text || ':' ||
        (select count(*) from public.event_log
          where organization_id='${f.organizationId}' and event_type='telegram.inbound_response_intent'
            and payload->>'message_id'='${ingested.message_id}')::text`),
    ).toBe("1:1:1");
    expect(
      sql(`select
        has_function_privilege('service_role',
          'public.fn_telegram_match_reply_decide_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,bigint,jsonb,jsonb,jsonb,jsonb)',
          'EXECUTE')::text || ':' ||
        has_function_privilege('anon',
          'public.fn_telegram_match_reply_decide_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,bigint,jsonb,jsonb,jsonb,jsonb)',
          'EXECUTE')::text || ':' ||
        has_function_privilege('authenticated',
          'public.fn_telegram_match_reply_decide_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,bigint,jsonb,jsonb,jsonb,jsonb)',
          'EXECUTE')::text`),
    ).toBe("true:false:false");
    expect(
      sql(`select
        has_function_privilege('service_role', 'public.fn_telegram_read_inbound_decision_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid)', 'EXECUTE')::text || ':' ||
        has_function_privilege('anon', 'public.fn_telegram_read_inbound_decision_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid)', 'EXECUTE')::text || ':' ||
        has_function_privilege('authenticated', 'public.fn_telegram_read_inbound_decision_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid)', 'EXECUTE')::text`),
    ).toBe("true:false:false");
    expect(() =>
      applyClaimedMatchReplyDecision(
        f,
        f.tokenB,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentId,
      ),
    ).toThrow(/event_log_claim_lost/);
    expect(
      sql(`select
        (select count(*)::text from public.followup_enrollment_events
          where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}') || ':' ||
        (select count(*)::text from public.telegram_inbound_response_decisions
          where organization_id='${f.organizationId}' and message_id='${ingested.message_id}') || ':' ||
        (select count(*)::text from public.event_log
          where organization_id='${f.organizationId}' and event_type='telegram.inbound_response_intent'
            and payload->>'message_id'='${ingested.message_id}')`),
    ).toBe("1:1:1");
  });

  it("recusa inbound anterior à pergunta sem mutar enrollment, evento, decisão ou intent", () => {
    const f = fixture({ text: "1" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const updatedAt = sentAt.replace(".000Z", ".000001Z");
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      { status: "waiting_reply", nodeId: "match_reply", nodeType: "match_reply", updatedAt },
    );

    expect(
      JSON.parse(
        applyClaimedMatchReplyDecision(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          enrollmentId,
        ),
      ),
    ).toMatchObject({ status: "stale", reason: "message_before_wait", revision: 1 });
    expect(
      sql(`select status || ':' || current_node_id || ':' || revision::text || ':' ||
        (select count(*)::text from public.followup_enrollment_events
          where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}') || ':' ||
        (select count(*)::text from public.telegram_inbound_response_decisions
          where organization_id='${f.organizationId}' and message_id='${ingested.message_id}') || ':' ||
        (select count(*)::text from public.event_log
          where organization_id='${f.organizationId}' and event_type='telegram.inbound_response_intent'
            and payload->>'message_id'='${ingested.message_id}')
        from public.followup_enrollments where id='${enrollmentId}' and organization_id='${f.organizationId}'`),
    ).toBe("waiting_reply:match_reply:1:0:0:0");
  });

  it("preserva resposta cross-conversa, mas não aceita conversa fonte forjada", () => {
    const f = fixture({ text: "1" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const otherConversationId = createOtherTelegramConversation(f, ingested.contact_id);
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const enrollmentId = createFollowupEnrollment(f, ingested.contact_id, otherConversationId, {
      status: "waiting_reply",
      nodeId: "match_reply",
      nodeType: "match_reply",
      updatedAt: sentAt,
    });

    const decision = () =>
      applyClaimedMatchReplyDecision(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentId,
      );
    expect(JSON.parse(decision())).toMatchObject({
      status: "applied",
      replayed: false,
      owner: "followup",
      revision: 2,
    });
    expect(JSON.parse(decision())).toMatchObject({
      status: "applied",
      replayed: true,
      revision: 2,
    });
    expect(() =>
      applyClaimedMatchReplyDecision(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        otherConversationId,
        enrollmentId,
      ),
    ).toThrow(/telegram_match_reply_message_invalid/);
    expect(
      sql(`select status || ':' || current_node_id || ':' || revision::text || ':' ||
        (select count(*)::text from public.followup_enrollment_events
          where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}') || ':' ||
        (select count(*)::text from public.telegram_inbound_response_decisions
          where organization_id='${f.organizationId}' and message_id='${ingested.message_id}') || ':' ||
        (select count(*)::text from public.event_log
          where organization_id='${f.organizationId}' and event_type='telegram.inbound_response_intent'
            and payload->>'message_id'='${ingested.message_id}')
        from public.followup_enrollments where id='${enrollmentId}' and organization_id='${f.organizationId}'`),
    ).toBe("active:after_match_reply:2:1:1:1");
  });

  it("faz rollback do passo se persistir a intent exceder o limite", () => {
    const f = fixture({ text: "1" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      },
    );

    expect(() =>
      applyClaimedMatchReplyDecision(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentId,
        { intentExtra: { oversize: "x".repeat(17_000) } },
      ),
    ).toThrow(/telegram_inbound_decision_intent_mismatch/);
    expect(
      sql(`select status || ':' || current_node_id || ':' || revision::text || ':' ||
        (select count(*)::text from public.followup_enrollment_events
          where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}') || ':' ||
        (select count(*)::text from public.telegram_inbound_response_decisions
          where organization_id='${f.organizationId}' and message_id='${ingested.message_id}') || ':' ||
        (select count(*)::text from public.event_log
          where organization_id='${f.organizationId}' and event_type='telegram.inbound_response_intent'
            and payload->>'message_id'='${ingested.message_id}')
        from public.followup_enrollments where id='${enrollmentId}' and organization_id='${f.organizationId}'`),
    ).toBe("waiting_reply:match_reply:1:0:0:0");
  });

  it("recusa campos extras na intent followup_turn e reverte o passo junto", () => {
    const f = fixture({ text: "1" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      },
    );

    expect(() =>
      applyClaimedMatchReplyDecision(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentId,
        { intentExtra: { unexpected: true } },
      ),
    ).toThrow(/telegram_inbound_response_followup_payload_check/);
    expect(
      sql(`select status || ':' || current_node_id || ':' || revision::text || ':' ||
        (select count(*)::text from public.followup_enrollment_events
          where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}') || ':' ||
        (select count(*)::text from public.telegram_inbound_response_decisions
          where organization_id='${f.organizationId}' and message_id='${ingested.message_id}') || ':' ||
        (select count(*)::text from public.event_log
          where organization_id='${f.organizationId}' and event_type='telegram.inbound_response_intent'
            and payload->>'message_id'='${ingested.message_id}')
        from public.followup_enrollments where id='${enrollmentId}' and organization_id='${f.organizationId}'`),
    ).toBe("waiting_reply:match_reply:1:0:0:0");
  });

  it("bloqueia o upgrade se uma intent antiga tiver formato desconhecido sem apagar o dado", () => {
    const f = fixture({ text: "1" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const sentAt = new Date(1_767_000_000 * 1000).toISOString();
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: sentAt,
      },
    );
    applyClaimedMatchReplyDecision(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
      enrollmentId,
    );
    sql(`
      alter table public.telegram_inbound_response_decisions
        drop constraint telegram_inbound_response_followup_payload_check;
      update public.telegram_inbound_response_decisions
         set intent_payload = intent_payload || '{"unexpected":true}'::jsonb
       where organization_id = '${f.organizationId}' and message_id = '${ingested.message_id}';
    `);

    const migration = readFileSync(
      "supabase/migrations/20261205121000_9750_telegram_followup_intent_payload_contract.sql",
      "utf8",
    );
    expect(() => sql(migration)).toThrow(
      /telegram_inbound_response_followup_payload_legacy_invalid/,
    );
    expect(
      sql(`select (intent_payload ? 'unexpected')::text || ':' ||
        (select count(*)::text from pg_constraint
          where conrelid='public.telegram_inbound_response_decisions'::regclass
            and conname='telegram_inbound_response_followup_payload_check')
        from public.telegram_inbound_response_decisions
        where organization_id='${f.organizationId}' and message_id='${ingested.message_id}'`),
    ).toBe("true:0");
  });

  it("marca o message.received no mesmo commit do inbound Telegram reclamado", () => {
    const f = fixture();
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const sourceEvent = sql(`select payload ->> 'telegram_claimed_ingress_event_id'
      from public.event_log
      where organization_id='${f.organizationId}'
        and event_type='message.received' and entity_kind='message'
        and entity_id='${ingested.message_id}'`);

    expect(sourceEvent).toBe(f.eventId);
    expect(settle(f, f.tokenA)).toBe("1");
  });

  it("rejeita A após reclaim, preserva o snapshot e aceita B", () => {
    const f = fixture();
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'contacts', (select count(*) from public.contacts where organization_id='${f.organizationId}'),
          'conversations', (select count(*) from public.conversations where organization_id='${f.organizationId}'),
          'messages', (select count(*) from public.messages where organization_id='${f.organizationId}'),
          'archive', (select status from public.webhook_events_log where id='${f.archiveId}'),
          'event', (select json_build_object(
            'status', e.status, 'claim_token', e.claim_token, 'consumed_by', e.consumed_by,
            'updated_at', e.updated_at
          ) from public.event_log e where e.id='${f.eventId}')
        )::text`),
      );
    const beforeStaleAttempt = snapshot();

    expect(() => ingest(f, f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(snapshot()).toEqual(beforeStaleAttempt);

    expect(JSON.parse(ingest(f, f.tokenB))).toMatchObject({ status: "ingested" });
    expect(
      sql(`select count(*) from public.messages where organization_id='${f.organizationId}'
        and external_id='tg:${f.botId}:5551:15'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.messages where organization_id='${f.organizationId}'
        and body='mensagem de fencing'`),
    ).toBe("1");
    expect(settle(f, f.tokenB)).toBe("1");
    expect(
      sql(`select status || ':' || coalesce(claim_token::text,'cleared')
      from public.event_log where id='${f.eventId}'`),
    ).toBe("done:cleared");
    expect(sql(`select status from public.webhook_events_log where id='${f.archiveId}'`)).toBe(
      "processed",
    );
  });

  it("a mesma regra SQL de trim usa o fallback username para NBSP", () => {
    const f = fixture({ firstName: "\u00a0", username: "ana" });

    expect(JSON.parse(ingest(f, f.tokenA, "ana"))).toMatchObject({ status: "ingested" });
    expect(
      sql(`select display_name from public.contacts where organization_id='${f.organizationId}'`),
    ).toBe("ana");
    expect(settle(f, f.tokenA)).toBe("1");
  });

  it("cerca STOP depois do reclaim: A não bloqueia, B aplica e replay não duplica auditoria", () => {
    const f = fixture({ text: "STOP" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    expect(ingested).toMatchObject({ status: "ingested" });

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const recovered = JSON.parse(ingest(f, f.tokenB));
    expect(recovered).toMatchObject({
      status: "duplicate",
      message_id: ingested.message_id,
      contact_id: ingested.contact_id,
    });

    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'contact', (select json_build_object(
            'is_blocked', is_blocked, 'blocked_reason', blocked_reason, 'blocked_at', blocked_at
          ) from public.contacts where id='${ingested.contact_id}' and organization_id='${f.organizationId}'),
          'audits', (select count(*) from public.api_audit_log
            where organization_id='${f.organizationId}' and resource_id='${ingested.contact_id}'
              and action='contact.blocked' and metadata->>'telegram_event_id'='${f.eventId}')
        )::text`),
      );

    const beforeStaleAttempt = snapshot();
    expect(() => applyOptOut(f, f.tokenA, ingested.message_id, ingested.contact_id)).toThrow(
      /event_log_claim_lost/,
    );
    expect(snapshot()).toEqual(beforeStaleAttempt);

    expect(
      JSON.parse(applyOptOut(f, f.tokenB, recovered.message_id, recovered.contact_id)),
    ).toEqual({ status: "blocked" });
    const afterBlock = snapshot();
    expect(afterBlock.contact).toMatchObject({ is_blocked: true, blocked_reason: "stop_keyword" });
    expect(afterBlock.audits).toBe(1);
    expect(JSON.parse(applyOptOut(f, f.tokenB, ingested.message_id, ingested.contact_id))).toEqual({
      status: "already_applied",
    });
    expect(snapshot()).toEqual(afterBlock);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("fecha demanda pelo contrato canônico e recusa a claim antiga sem alterar snapshot", () => {
    const f = fixture({ text: "STOP" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    expect(ingested).toMatchObject({ status: "ingested" });
    const demandId = sql(`select id::text from public.demandas
      where organization_id='${f.organizationId}' and contact_id='${ingested.contact_id}'
        and fechada_em is null order by created_at desc limit 1`).trim();
    expect(demandId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(JSON.parse(applyOptOut(f, f.tokenA, ingested.message_id, ingested.contact_id))).toEqual({
      status: "blocked",
    });

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'demand', (select json_build_object(
            'revision', revision, 'desfecho', desfecho, 'fechada_em', fechada_em,
            'estado', estado, 'proximo_passo', proximo_passo
          ) from public.demandas where id='${demandId}' and organization_id='${f.organizationId}'),
          'audits', (select count(*) from public.api_audit_log
            where organization_id='${f.organizationId}' and resource_id='${demandId}'
              and action='demanda.encerrada' and metadata->>'telegram_event_id'='${f.eventId}'),
          'claim', (select claim_token from public.event_log where id='${f.eventId}')
        )::text`),
      );
    const beforeStaleAttempt = snapshot();

    expect(() => closeOptOutDemands(f, f.tokenA, ingested.message_id, ingested.contact_id)).toThrow(
      /event_log_claim_lost/,
    );
    expect(snapshot()).toEqual(beforeStaleAttempt);

    expect(
      JSON.parse(closeOptOutDemands(f, f.tokenB, ingested.message_id, ingested.contact_id)),
    ).toEqual({ status: "closed", closed_count: 1 });
    const afterClose = snapshot();
    expect(afterClose.demand).toMatchObject({
      desfecho: "encerrada_pelo_cliente",
      estado: "encerrada",
    });
    expect(afterClose.demand.fechada_em).not.toBeNull();
    expect(afterClose.audits).toBe(1);
    expect(
      JSON.parse(closeOptOutDemands(f, f.tokenB, ingested.message_id, ingested.contact_id)),
    ).toEqual({ status: "already_applied", closed_count: 0 });
    expect(snapshot()).toEqual(afterClose);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("retoma recibo do lead após crash e conclui efeitos uma vez sob claim B", () => {
    const f = fixture({ text: "STOP" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    expect(ingested).toMatchObject({ status: "ingested" });
    expect(JSON.parse(applyOptOut(f, f.tokenA, ingested.message_id, ingested.contact_id))).toEqual({
      status: "blocked",
    });
    const lead = createLeadFixture(f, ingested.contact_id);
    const closed = JSON.parse(
      closeOptOutLead(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        lead,
      ),
    );
    expect(closed).toMatchObject({ status: "closed", effects_completed: false });

    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'lead', (select json_build_object(
            'stage_id', stage_id, 'status', status, 'lost_reason', lost_reason,
            'position_in_stage', position_in_stage, 'updated_at', updated_at
          ) from public.crm_leads where id='${lead.leadId}' and organization_id='${f.organizationId}'),
          'receipt', (select json_build_object(
            'id', id, 'effects_completed', effects_completed, 'to_stage_id', to_stage_id
          ) from public.telegram_opt_out_lead_closures
          where organization_id='${f.organizationId}' and event_id='${f.eventId}' and lead_id='${lead.leadId}'),
          'activities', (select count(*) from public.crm_lead_activities
            where organization_id='${f.organizationId}' and lead_id='${lead.leadId}'
              and type='demand_closed' and metadata->>'telegram_event_id'='${f.eventId}'),
          'audits', (select count(*) from public.api_audit_log
            where organization_id='${f.organizationId}' and resource_id='${lead.leadId}'
              and action='lead.lost' and metadata->>'telegram_event_id'='${f.eventId}')
        )::text`),
      );
    const afterCloseBeforeEffects = snapshot();
    expect(afterCloseBeforeEffects.lead).toMatchObject({
      stage_id: lead.lostStageId,
      status: "lost",
      lost_reason: "opted_out_of_messages",
    });
    expect(afterCloseBeforeEffects.receipt.effects_completed).toBe(false);
    expect(afterCloseBeforeEffects.activities).toBe(0);
    expect(afterCloseBeforeEffects.audits).toBe(0);

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    const pending = JSON.parse(pendingOptOutLeadClosures(f, f.tokenB, lead.leadId));
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ closure_id: closed.closure_id, lead_id: lead.leadId });
    expect(JSON.parse(applyOptOutLeadEffects(f, f.tokenB, closed.closure_id))).toEqual({
      status: "completed",
    });
    const afterEffects = snapshot();
    expect(afterEffects.receipt.effects_completed).toBe(true);
    expect(afterEffects.activities).toBe(1);
    expect(afterEffects.audits).toBe(1);

    expect(JSON.parse(applyOptOutLeadEffects(f, f.tokenB, closed.closure_id))).toEqual({
      status: "already_completed",
    });
    expect(
      JSON.parse(
        closeOptOutLead(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          lead,
        ),
      ),
    ).toMatchObject({ status: "completed", closure_id: closed.closure_id });
    expect(snapshot()).toEqual(afterEffects);
    expect(() => applyOptOutLeadEffects(f, f.tokenA, closed.closure_id)).toThrow(
      /event_log_claim_lost/,
    );
    expect(snapshot()).toEqual(afterEffects);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("aplica recusa de marketing elegível sob claim, preserva consentimentos e retoma o lead", () => {
    const f = fixture({ text: "não tenho interesse" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    expect(ingested).toMatchObject({ status: "ingested" });
    const campaignId = randomUUID();
    sql(`update public.conversations
      set metadata = metadata || jsonb_build_object('prospecting_campaign_id', '${campaignId}')
      where id='${ingested.conversation_id}' and organization_id='${f.organizationId}'`);
    const lead = createLeadFixture(f, ingested.contact_id);
    sql(`update public.crm_leads set source='prospecting'
      where id='${lead.leadId}' and organization_id='${f.organizationId}'`);
    lead.expectedUpdatedAt = sql(`select updated_at::text from public.crm_leads
      where id='${lead.leadId}' and organization_id='${f.organizationId}'`).trim();

    const consentSnapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
        'consent', consent,
        'audits', (select count(*) from public.api_audit_log
          where organization_id='${f.organizationId}' and resource_id='${ingested.contact_id}'
            and action='lgpd.consent_changed' and metadata->>'telegram_event_id'='${f.eventId}')
      )::text from public.contacts where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`),
      );
    const before = consentSnapshot();

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    expect(() =>
      applyProspectingRefusal(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
      ),
    ).toThrow(/event_log_claim_lost/);
    expect(consentSnapshot()).toEqual(before);

    expect(
      JSON.parse(
        applyProspectingRefusal(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "applied", campaign_id: campaignId });
    const applied = consentSnapshot();
    expect(applied.consent.marketing).toMatchObject({
      granted: false,
      motivo: "sem_interesse",
      origem: "conversa_de_prospeccao",
    });
    expect(applied.consent.transactional).toEqual(before.consent.transactional);
    expect(applied.consent.profiling).toEqual(before.consent.profiling);
    expect(applied.audits).toBe(1);
    expect(
      sql(`select metadata::text from public.api_audit_log
        where organization_id='${f.organizationId}' and resource_id='${ingested.contact_id}'
          and action='lgpd.consent_changed' and metadata->>'telegram_event_id'='${f.eventId}'`),
    ).not.toContain("não tenho interesse");
    expect(
      JSON.parse(
        applyProspectingRefusal(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "applied", campaign_id: campaignId });
    expect(consentSnapshot()).toEqual(applied);

    const closed = JSON.parse(
      closeProspectingLead(
        f,
        f.tokenB,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        lead,
      ),
    );
    expect(closed).toMatchObject({ status: "closed", effects_completed: false });
    expect(JSON.parse(pendingProspectingClosures(f, f.tokenB))).toMatchObject([
      { closure_id: closed.closure_id, lead_id: lead.leadId },
    ]);
    expect(JSON.parse(applyProspectingLeadEffects(f, f.tokenB, closed.closure_id))).toEqual({
      status: "completed",
    });
    expect(JSON.parse(applyProspectingLeadEffects(f, f.tokenB, closed.closure_id))).toEqual({
      status: "already_completed",
    });
    expect(
      sql(`select count(*) from public.crm_lead_activities
        where organization_id='${f.organizationId}' and lead_id='${lead.leadId}'
          and type='demand_closed' and metadata->>'telegram_event_id'='${f.eventId}'`),
    ).toBe("1");
    expect(
      sql(`select count(*) from public.api_audit_log
        where organization_id='${f.organizationId}' and resource_id='${lead.leadId}'
          and action='lead.lost' and metadata->>'telegram_event_id'='${f.eventId}'`),
    ).toBe("1");
    expect(
      JSON.parse(
        cancelProspectingFollowups(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "cancelled", count: 0 });
    expect(() => applyProspectingLeadEffects(f, f.tokenA, closed.closure_id)).toThrow(
      /event_log_claim_lost/,
    );
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("não grava consentimento sem marcador da campanha ou sem lead/janela recente", () => {
    const f = fixture({ text: "não tenho interesse" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const before = sql(`select consent::text from public.contacts
      where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`);
    const args = (token: string) =>
      `'${f.eventId}', '${token}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}', ` +
      `'${ingested.message_id}', '${ingested.contact_id}', '${ingested.conversation_id}'`;

    expect(
      JSON.parse(
        sql(`select public.fn_telegram_prospecting_refusal_claimed(${args(f.tokenA)})::text`),
      ),
    ).toEqual({
      status: "not_applicable",
    });
    sql(`update public.conversations
      set metadata = metadata || jsonb_build_object('prospecting_campaign_id', 123)
      where id='${ingested.conversation_id}' and organization_id='${f.organizationId}'`);
    expect(
      JSON.parse(
        sql(`select public.fn_telegram_prospecting_refusal_claimed(${args(f.tokenA)})::text`),
      ),
    ).toEqual({
      status: "not_applicable",
    });
    sql(`update public.conversations
      set metadata = metadata || jsonb_build_object('prospecting_campaign_id', '${randomUUID()}')
      where id='${ingested.conversation_id}' and organization_id='${f.organizationId}'`);
    expect(
      JSON.parse(
        sql(`select public.fn_telegram_prospecting_refusal_claimed(${args(f.tokenA)})::text`),
      ),
    ).toEqual({
      status: "not_applicable",
    });
    expect(
      sql(`select consent::text from public.contacts
        where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`),
    ).toBe(before);
    expect(
      sql(`select count(*) from public.api_audit_log
        where organization_id='${f.organizationId}' and resource_id='${ingested.contact_id}'
          and action='lgpd.consent_changed' and metadata->>'telegram_event_id'='${f.eventId}'`),
    ).toBe("0");
    expect(settle(f, f.tokenA)).toBe("1");
  });

  it("retoma decisão ignored sob B e não aceita settle obsoleto de A", () => {
    const f = fixture({ chatType: "group" });
    expect(JSON.parse(ignore(f, f.tokenA))).toEqual({
      status: "ignored",
      reason: "telegram_chat_type_unsupported",
    });

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    const beforeStaleAttempt = sql(`select status || ':' || error_message
      from public.webhook_events_log where id='${f.archiveId}'`);
    expect(() => ignore(f, f.tokenA)).toThrow(/event_log_claim_lost/);
    expect(
      sql(`select status || ':' || error_message
      from public.webhook_events_log where id='${f.archiveId}'`),
    ).toBe(beforeStaleAttempt);
    expect(JSON.parse(ignore(f, f.tokenB))).toEqual({
      status: "ignored",
      reason: "telegram_chat_type_unsupported",
    });
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("recusa replay processed se a mensagem gravada não corresponder ao arquivo", () => {
    const f = fixture();
    const original = JSON.parse(ingest(f, f.tokenA));
    sql(`update public.messages set body='conteudo divergente'
      where id='${original.message_id}' and organization_id='${f.organizationId}'`);
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const snapshot = sql(`select
      (select status || ':' || coalesce(error_message,'') from public.webhook_events_log where id='${f.archiveId}')
      || ':' || (select body from public.messages where id='${original.message_id}')`);
    expect(() => ingest(f, f.tokenB)).toThrow(
      /telegram_processed_archive_message_missing_or_mismatched/,
    );
    expect(
      sql(`select
        (select status || ':' || coalesce(error_message,'') from public.webhook_events_log where id='${f.archiveId}')
        || ':' || (select body from public.messages where id='${original.message_id}')`),
    ).toBe(snapshot);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("recusa retry ignored se o motivo terminal arquivado divergir", () => {
    const f = fixture({ chatType: "group" });
    expect(JSON.parse(ignore(f, f.tokenA))).toMatchObject({ status: "ignored" });
    sql(`update public.webhook_events_log set error_message='motivo alterado'
      where id='${f.archiveId}' and organization_id='${f.organizationId}'`);
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    const before = sql(`select status || ':' || error_message
      from public.webhook_events_log where id='${f.archiveId}'`);
    expect(() => ignore(f, f.tokenB)).toThrow(/telegram_ignored_archive_reason_mismatch/);
    expect(
      sql(`select status || ':' || error_message
      from public.webhook_events_log where id='${f.archiveId}'`),
    ).toBe(before);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("aplica marcador de página uma vez, exige a claim vigente e valida receipt no replay", () => {
    const marker = Buffer.from(
      JSON.stringify({ utm_source: "site", fbclid: "click-123" }),
    ).toString("base64url");
    const f = fixture({ text: `Olá [dk1:${marker}]` });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    expect(
      sql(`select convert_from(decode(
        translate((regexp_match('${f.text}', E'\\\\[dk1:([A-Za-z0-9_-]+)\\\\]'))[1], '-_', '+/')
          || repeat('=', (4 - length((regexp_match('${f.text}', E'\\\\[dk1:([A-Za-z0-9_-]+)\\\\]'))[1]) % 4) % 4),
        'base64'), 'UTF8')`),
    ).toBe(JSON.stringify({ utm_source: "site", fbclid: "click-123" }));
    const first = JSON.parse(
      applyPageOrigin(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
      ),
    );
    expect(first).toMatchObject({ status: "applied", source_kind: "marker", replayed: false });
    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'contact', (select json_build_object('source', source, 'source_metadata', source_metadata)
            from public.contacts where id='${ingested.contact_id}' and organization_id='${f.organizationId}'),
          'receipts', (select count(*) from public.telegram_origin_receipts
            where organization_id='${f.organizationId}' and event_id='${f.eventId}')
        )::text`),
      );
    const afterApply = snapshot();
    expect(afterApply.contact.source).toBe("site");
    expect(afterApply.contact.source_metadata).toMatchObject({
      ad_platform: "site",
      utm_source: "site",
      fbclid: "click-123",
      fbc: expect.stringMatching(/^fb\.1\.[0-9]+\.click-123$/),
    });

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    expect(() =>
      applyPageOrigin(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
      ),
    ).toThrow(/event_log_claim_lost/);
    expect(snapshot()).toEqual(afterApply);
    expect(
      JSON.parse(
        applyPageOrigin(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "applied", source_kind: "marker", replayed: true });
    expect(snapshot()).toEqual(afterApply);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("não grava atribuição quando o contato é marcado pessoal antes do lock de origem", () => {
    const marker = Buffer.from(
      JSON.stringify({ utm_source: "site", utm_campaign: "pessoal" }),
    ).toString("base64url");
    const f = fixture({ text: `Olá [dk1:${marker}]` });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    sql(`update public.contacts set is_personal=true
      where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`);
    const before = sql(`select json_build_object(
      'source', source, 'source_metadata', source_metadata, 'tags', tags
    )::text from public.contacts
      where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`);

    expect(
      JSON.parse(
        applyPageOrigin(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "personal_contact", replayed: false });
    expect(
      sql(`select json_build_object(
        'source', source, 'source_metadata', source_metadata, 'tags', tags
      )::text from public.contacts
        where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`),
    ).toBe(before);
    expect(
      sql(`select count(*) from public.telegram_origin_receipts
        where organization_id='${f.organizationId}' and event_id='${f.eventId}'
          and outcome='personal_contact'`),
    ).toBe("1");
  });

  it("encerra contato pessoal sob lock mesmo quando já há inbound anterior", () => {
    const marker = Buffer.from(
      JSON.stringify({ utm_source: "site", utm_campaign: "pessoal" }),
    ).toString("base64url");
    const f = fixture({ text: `Olá [dk1:${marker}]` });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    sql(`insert into public.messages (
      id, organization_id, conversation_id, contact_id, channel_session_id, external_id,
      direction, sent_via, status, type, body, metadata, sent_at
    ) select '00000000-0000-0000-0000-000000000002', organization_id, conversation_id, contact_id,
      channel_session_id, external_id || ':earlier', direction, sent_via, status, type,
      'mensagem anterior', metadata, sent_at - interval '1 second'
      from public.messages where id='${ingested.message_id}' and organization_id='${f.organizationId}'`);
    sql(`update public.contacts set is_personal=true
      where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`);
    const before = sql(`select json_build_object(
      'source', source, 'source_metadata', source_metadata, 'tags', tags
    )::text from public.contacts
      where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`);

    expect(
      JSON.parse(
        applyPageOrigin(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "personal_contact", replayed: false });
    expect(
      sql(`select json_build_object(
        'source', source, 'source_metadata', source_metadata, 'tags', tags
      )::text from public.contacts
        where id='${ingested.contact_id}' and organization_id='${f.organizationId}'`),
    ).toBe(before);
    expect(
      sql(`select count(*) from public.telegram_origin_receipts
        where organization_id='${f.organizationId}' and event_id='${f.eventId}'
          and outcome='personal_contact'`),
    ).toBe("1");
  });

  it("transfere ref e reverte a inferência do contato e dos leads na mesma claim", () => {
    const ref = "K7M2P9";
    const f = fixture({ text: `Olá [ref:${ref}]` });
    const linkId = randomUUID();
    const clickId = randomUUID();
    sql(`
      select public.fn_upsert_telegram_contact(
        '${f.organizationId}', 'telegram:${f.botId}:77', 'Contato deduzido'
      );
    `);
    const resolvedOldContactId = sql(`select id::text from public.contacts
      where organization_id='${f.organizationId}'
        and social_identity='telegram:${f.botId}:77'`).trim();
    if (!resolvedOldContactId) throw new Error("telegram_origin_fixture_old_contact_missing");
    const lead = createLeadFixture(f, resolvedOldContactId);
    const inferred = JSON.stringify({
      ad_platform: "site",
      ad_source_id: null,
      origem: "site",
      origem_capturada_em: "2026-12-04T12:00:00.000Z",
      origem_inferida_por: "horario",
      origem_inferida_source_anterior: "referral",
      utm_source: "campaign",
      utm_campaign: "old",
    }).replaceAll("'", "''");
    sql(`
      update public.contacts set source='site', source_metadata='${inferred}'::jsonb
       where id='${resolvedOldContactId}' and organization_id='${f.organizationId}';
      update public.crm_leads set source='site', source_metadata='${inferred}'::jsonb, tags=array['Site','Keep']
       where id='${lead.leadId}' and organization_id='${f.organizationId}';
      insert into public.ad_tracking_links (
        id, organization_id, name, whatsapp_e164, message_template, use_case, utm
      ) values (
        '${linkId}', '${f.organizationId}', 'Telegram origin fixture', '+15551234567',
        'Olá [ref:{token}]', 'site', '{"utm_source":"campaign","utm_campaign":"proved"}'::jsonb
      );
      insert into public.meta_ads_click_refs (
        id, organization_id, token, utm, contact_id, tracking_link_id, created_at
      ) values (
        '${clickId}', '${f.organizationId}', '${ref}',
        '{"utm_source":"campaign","utm_campaign":"proved"}'::jsonb,
        '${resolvedOldContactId}', '${linkId}', now() - interval '1 minute'
      );
    `);
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const applied = JSON.parse(
      applyPageOrigin(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
      ),
    );
    expect(applied).toMatchObject({
      status: "applied",
      source_kind: "ref",
      reverted_contact_id: resolvedOldContactId,
    });
    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'click', (select json_build_object('contact_id', contact_id, 'matched_at', matched_at)
            from public.meta_ads_click_refs where id='${clickId}' and organization_id='${f.organizationId}'),
          'old_contact', (select json_build_object('source', source, 'source_metadata', source_metadata)
            from public.contacts where id='${resolvedOldContactId}' and organization_id='${f.organizationId}'),
          'lead', (select json_build_object('source', source, 'source_metadata', source_metadata, 'tags', tags)
            from public.crm_leads where id='${lead.leadId}' and organization_id='${f.organizationId}'),
          'new_contact', (select json_build_object('source', source, 'source_metadata', source_metadata)
            from public.contacts where id='${ingested.contact_id}' and organization_id='${f.organizationId}'),
          'receipts', (select count(*) from public.telegram_origin_receipts
            where organization_id='${f.organizationId}' and event_id='${f.eventId}')
        )::text`),
      );
    const afterApply = snapshot();
    expect(afterApply.click.contact_id).toBe(ingested.contact_id);
    expect(afterApply.click.matched_at).toBeTruthy();
    expect(afterApply.old_contact).toMatchObject({ source: "referral" });
    expect(afterApply.old_contact.source_metadata).not.toHaveProperty("ad_platform");
    expect(afterApply.lead).toMatchObject({ source: "referral", tags: ["Keep"] });
    expect(afterApply.lead.source_metadata).not.toHaveProperty("origem_inferida_por");
    expect(afterApply.new_contact.source_metadata).toMatchObject({
      ad_platform: "site",
      utm_campaign: "proved",
    });

    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);
    expect(() =>
      applyPageOrigin(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
      ),
    ).toThrow(/event_log_claim_lost/);
    expect(snapshot()).toEqual(afterApply);
    expect(
      JSON.parse(
        applyPageOrigin(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "applied", source_kind: "ref", replayed: true });
    expect(snapshot()).toEqual(afterApply);
    expect(settle(f, f.tokenB)).toBe("1");
  });

  it("infere por horário só com a opção ligada, sem fbc e sem consumir o ref", () => {
    const f = fixture();
    const linkId = randomUUID();
    const clickId = randomUUID();
    sql(`
      update public.organizations set settings = coalesce(settings, '{}'::jsonb)
        || '{"conversions":{"site_origin_by_click_time":true}}'::jsonb
       where id='${f.organizationId}';
      insert into public.ad_tracking_links (
        id, organization_id, name, whatsapp_e164, message_template, use_case, utm
      ) values (
        '${linkId}', '${f.organizationId}', 'Telegram time fixture', '+15551234567',
        'Olá', 'site', '{"utm_source":"site","utm_campaign":"time"}'::jsonb
      );
      insert into public.meta_ads_click_refs (
        id, organization_id, token, utm, tracking_link_id, created_at
      ) values (
        '${clickId}', '${f.organizationId}', 'M8N3P7',
        '{"utm_source":"site","utm_campaign":"time"}'::jsonb,
        '${linkId}', now() - interval '1 minute'
      );
    `);
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const inferred = JSON.parse(
      applyPageOrigin(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
      ),
    );
    expect(inferred).toMatchObject({ status: "applied", source_kind: "click_time" });
    const data = JSON.parse(
      sql(`select json_build_object(
        'contact', (select json_build_object('source', source, 'source_metadata', source_metadata)
          from public.contacts where id='${ingested.contact_id}' and organization_id='${f.organizationId}'),
        'click', (select json_build_object('contact_id', contact_id, 'matched_at', matched_at)
          from public.meta_ads_click_refs where id='${clickId}' and organization_id='${f.organizationId}')
      )::text`),
    );
    expect(data.contact).toMatchObject({
      source: "site",
      source_metadata: {
        ad_platform: "site",
        origem_inferida_por: "horario",
        utm_campaign: "time",
      },
    });
    expect(data.contact.source_metadata).not.toHaveProperty("fbc");
    expect(data.click).toMatchObject({ contact_id: ingested.contact_id, matched_at: null });
    expect(settle(f, f.tokenA)).toBe("1");
  });

  it("reserva o clique mais recente e atribui site quando a interseção UTM do horário é vazia", () => {
    const f = fixture();
    const linkId = randomUUID();
    const olderClickId = randomUUID();
    const newestClickId = randomUUID();
    sql(`
      update public.organizations set settings = coalesce(settings, '{}'::jsonb)
        || '{"conversions":{"site_origin_by_click_time":true}}'::jsonb
       where id='${f.organizationId}';
      insert into public.ad_tracking_links (
        id, organization_id, name, whatsapp_e164, message_template, use_case
      ) values (
        '${linkId}', '${f.organizationId}', 'Telegram empty intersection fixture', '+15551234567',
        'Olá', 'site'
      );
      insert into public.meta_ads_click_refs (
        id, organization_id, token, utm, tracking_link_id, created_at
      ) values
        ('${olderClickId}', '${f.organizationId}', 'M8N3P7', '{"utm_source":"older"}'::jsonb,
         '${linkId}', now() - interval '2 minutes'),
        ('${newestClickId}', '${f.organizationId}', 'P7M3N8', '{"utm_campaign":"newest"}'::jsonb,
         '${linkId}', now() - interval '1 minute');
    `);
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const inferred = JSON.parse(
      applyPageOrigin(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
      ),
    );
    expect(inferred).toMatchObject({ status: "applied", source_kind: "click_time", utm: {} });
    const data = JSON.parse(
      sql(`select json_build_object(
        'contact', (select json_build_object('source', source, 'source_metadata', source_metadata)
          from public.contacts where id='${ingested.contact_id}' and organization_id='${f.organizationId}'),
        'clicks', (select json_agg(json_build_object('id', id, 'contact_id', contact_id, 'matched_at', matched_at)
          order by created_at) from public.meta_ads_click_refs
          where id in ('${olderClickId}', '${newestClickId}') and organization_id='${f.organizationId}')
      )::text`),
    );
    expect(data.contact).toMatchObject({
      source: "site",
      source_metadata: { ad_platform: "site", origem_inferida_por: "horario" },
    });
    expect(data.contact.source_metadata).not.toHaveProperty("utm_source");
    expect(data.contact.source_metadata).not.toHaveProperty("utm_campaign");
    expect(data.clicks).toEqual([
      { id: olderClickId, contact_id: null, matched_at: null },
      { id: newestClickId, contact_id: ingested.contact_id, matched_at: null },
    ]);
    expect(settle(f, f.tokenA)).toBe("1");
  });

  it.each(["", "sem número"])(
    "trata valor telefônico %j sem dígitos como desconhecido na inferência temporal",
    (sessionPhone) => {
      const f = fixture();
      const linkId = randomUUID();
      const clickId = randomUUID();
      const phoneSql = sessionPhone.replaceAll("'", "''");
      expect(
        sql(
          `select nullif(regexp_replace(coalesce('${phoneSql}', ''), '[^0-9]', '', 'g'), '') is null`,
        ),
      ).toBe("t");
      sql(`
        update public.organizations set settings = coalesce(settings, '{}'::jsonb)
          || '{"conversions":{"site_origin_by_click_time":true}}'::jsonb
         where id='${f.organizationId}';
        insert into public.ad_tracking_links (
          id, organization_id, name, whatsapp_e164, message_template, use_case
        ) values (
          '${linkId}', '${f.organizationId}', 'Telegram unknown phone fixture', '+15551234567',
          'Olá', 'site'
        );
        insert into public.meta_ads_click_refs (
          id, organization_id, token, utm, tracking_link_id, created_at
        ) values (
          '${clickId}', '${f.organizationId}', 'M8N3P7',
          '{"utm_source":"site","utm_campaign":"unknown-phone"}'::jsonb,
          '${linkId}', now() - interval '1 minute'
        );
      `);
      const ingested = JSON.parse(ingest(f, f.tokenA));
      expect(
        JSON.parse(
          applyPageOrigin(
            f,
            f.tokenA,
            ingested.message_id,
            ingested.contact_id,
            ingested.conversation_id,
          ),
        ),
      ).toMatchObject({ status: "applied", source_kind: "click_time" });
      expect(
        sql(`select contact_id::text from public.meta_ads_click_refs
          where id='${clickId}' and organization_id='${f.organizationId}'`),
      ).toBe(ingested.contact_id);
      expect(settle(f, f.tokenA)).toBe("1");
    },
  );

  it("recusa tenant/arquivo divergentes sem receipt e mensagem fora de ordem sem escrita", () => {
    const f = fixture({ text: "marcador ausente" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const snapshot = () =>
      JSON.parse(
        sql(`select json_build_object(
          'contact', (select json_build_object('source', source, 'source_metadata', source_metadata)
            from public.contacts where id='${ingested.contact_id}' and organization_id='${f.organizationId}'),
          'receipts', (select count(*) from public.telegram_origin_receipts
            where organization_id='${f.organizationId}' and event_id='${f.eventId}'),
          'clicks', (select count(*) from public.meta_ads_click_refs
            where organization_id='${f.organizationId}' and contact_id='${ingested.contact_id}')
        )::text`),
      );
    const beforeMismatch = snapshot();
    expect(() =>
      applyPageOrigin(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        randomUUID(),
        f.archiveId,
      ),
    ).toThrow(/event_log_claim_lost/);
    expect(() =>
      applyPageOrigin(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        f.organizationId,
        randomUUID(),
      ),
    ).toThrow(/telegram_origin_event_scope_mismatch/);
    expect(snapshot()).toEqual(beforeMismatch);

    sql(`insert into public.messages (
      id, organization_id, conversation_id, contact_id, channel_session_id, external_id,
      direction, sent_via, status, type, body, metadata, sent_at
    ) select '00000000-0000-0000-0000-000000000001', organization_id, conversation_id, contact_id,
      channel_session_id,
      external_id || ':earlier', direction, sent_via, status, type, 'mensagem anterior',
      metadata, sent_at - interval '1 second'
      from public.messages where id='${ingested.message_id}' and organization_id='${f.organizationId}'`);
    const beforeOutOfOrder = snapshot();
    expect(
      JSON.parse(
        applyPageOrigin(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "not_first_inbound", replayed: false });
    expect(snapshot()).toEqual(beforeOutOfOrder);

    sql(`update public.messages prior set
      sent_at = current_message.sent_at,
      created_at = current_message.created_at
      from public.messages current_message
      where prior.id='00000000-0000-0000-0000-000000000001'
        and current_message.id='${ingested.message_id}'
        and prior.organization_id='${f.organizationId}'
        and current_message.organization_id='${f.organizationId}'`);
    expect(
      JSON.parse(
        applyPageOrigin(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
        ),
      ),
    ).toMatchObject({ status: "not_first_inbound", replayed: false });
    expect(snapshot()).toEqual(beforeOutOfOrder);
    expect(settle(f, f.tokenA)).toBe("1");
  });

  it("claim antigo não move o lead nem grava evento/atividade de etapa", () => {
    const f = fixture({ text: "resposta de estágio" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const lead = createLeadFixture(f, ingested.contact_id);
    const enrollmentId = createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id);
    const targetStageId = randomUUID();
    const idempotencyKey = `reactivity:${f.eventId}:${enrollmentId}:move_to_stage`;
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    sql(`
      insert into public.crm_stages (
        id, organization_id, pipeline_id, name, slug, position
      ) values (
        '${targetStageId}', '${f.organizationId}', '${lead.pipelineId}',
        'Negociação', 'negociacao-${suffix}', 3
      );
      update public.event_log set claim_token='${f.tokenB}'
       where id='${f.eventId}' and organization_id='${f.organizationId}'
         and status='processing' and claim_token='${f.tokenA}';
    `);

    expect(() =>
      moveLeadUnderTelegramClaim(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        lead,
        enrollmentId,
        targetStageId,
        idempotencyKey,
      ),
    ).toThrow(/event_log_claim_lost/);

    expect(
      JSON.parse(
        sql(`select json_build_object(
          'stage_id', (select stage_id from public.crm_leads
            where id='${lead.leadId}' and organization_id='${f.organizationId}'),
          'stage_events', (select count(*) from public.event_log
            where organization_id='${f.organizationId}' and event_type='lead.stage_changed'
              and entity_kind='crm_lead' and entity_id='${lead.leadId}'),
          'activities', (select count(*) from public.crm_lead_activities
            where organization_id='${f.organizationId}' and lead_id='${lead.leadId}'
              and type='stage_changed')
        )::text`),
      ),
    ).toEqual({ stage_id: lead.sourceStageId, stage_events: 0, activities: 0 });
  });

  it("move de etapa sob claim grava trilha e evento atomicamente e replay não duplica", () => {
    const f = fixture({ text: "resposta autorizada de estágio" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const lead = createLeadFixture(f, ingested.contact_id);
    const enrollmentId = createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id);
    const targetStageId = randomUUID();
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    const idempotencyKey = `reactivity:${f.eventId}:${enrollmentId}:move_to_stage`;
    sql(`insert into public.crm_stages (
      id, organization_id, pipeline_id, name, slug, position
    ) values (
      '${targetStageId}', '${f.organizationId}', '${lead.pipelineId}',
      'Negociação', 'negociacao-${suffix}', 3
    )`);

    const apply = () =>
      JSON.parse(
        moveLeadUnderTelegramClaim(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          lead,
          enrollmentId,
          targetStageId,
          idempotencyKey,
        ),
      );
    expect(apply()).toMatchObject({ status: "applied", lead_id: lead.leadId });
    expect(apply()).toMatchObject({ status: "already_applied", lead_id: lead.leadId });
    expect(
      JSON.parse(
        sql(`select json_build_object(
          'stage_id', (select stage_id from public.crm_leads
            where id='${lead.leadId}' and organization_id='${f.organizationId}'),
          'stage_events', (select count(*) from public.event_log
            where organization_id='${f.organizationId}' and event_type='lead.stage_changed'
              and entity_kind='crm_lead' and entity_id='${lead.leadId}'),
          'activities', (select count(*) from public.crm_lead_activities
            where organization_id='${f.organizationId}' and lead_id='${lead.leadId}'
              and type='stage_changed'),
          'followup_receipts', (select count(*) from public.followup_enrollment_events
            where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}'
              and idempotency_key='${idempotencyKey}')
        )::text`),
      ),
    ).toEqual({ stage_id: targetStageId, stage_events: 1, activities: 1, followup_receipts: 1 });
  });

  it("recusa sem negócio na etapa com recibo claim-aware idempotente", () => {
    const f = fixture({ text: "resposta sem negócio na etapa" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const lead = createLeadFixture(f, ingested.contact_id);
    const enrollmentId = createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id);
    const targetStageId = randomUUID();
    const missingSourceStageId = randomUUID();
    const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
    const idempotencyKey = `reactivity:${f.eventId}:${enrollmentId}:move_to_stage`;
    sql(`insert into public.crm_stages (
      id, organization_id, pipeline_id, name, slug, position
    ) values (
      '${targetStageId}', '${f.organizationId}', '${lead.pipelineId}',
      'Negociação', 'negociacao-${suffix}', 3
    )`);

    const apply = () =>
      JSON.parse(
        moveLeadUnderTelegramClaim(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          lead,
          enrollmentId,
          targetStageId,
          idempotencyKey,
          missingSourceStageId,
        ),
      );
    expect(apply()).toMatchObject({ status: "rejected", reason: "sem_negocio_na_etapa" });
    expect(apply()).toMatchObject({ status: "rejected", reason: "sem_negocio_na_etapa" });
    expect(
      sql(`select count(*) from public.followup_enrollment_events
        where organization_id='${f.organizationId}'
          and enrollment_id='${enrollmentId}'
          and event_type='move_to_stage_on_reply_failed'`),
    ).toBe("1");
  });

  it("registra como recusa terminal a etapa de perda sem motivo, sem retry do evento", () => {
    const f = fixture({ text: "resposta para etapa de perda sem motivo" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const lead = createLeadFixture(f, ingested.contact_id);
    const enrollmentId = createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id);
    const idempotencyKey = `reactivity:${f.eventId}:${enrollmentId}:move_to_stage`;

    const apply = () =>
      JSON.parse(
        moveLeadUnderTelegramClaim(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          lead,
          enrollmentId,
          lead.lostStageId,
          idempotencyKey,
        ),
      );

    expect(apply()).toMatchObject({ status: "rejected", reason: "lost_reason_required" });
    expect(apply()).toMatchObject({ status: "rejected", reason: "lost_reason_required" });
    expect(
      JSON.parse(
        sql(`select json_build_object(
          'stage_id', (select stage_id from public.crm_leads
            where id='${lead.leadId}' and organization_id='${f.organizationId}'),
          'lead_status', (select status from public.crm_leads
            where id='${lead.leadId}' and organization_id='${f.organizationId}'),
          'success_receipts', (select count(*) from public.followup_enrollment_events
            where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}'
              and event_type='move_to_stage_on_reply'),
          'failure_receipts', (select count(*) from public.followup_enrollment_events
            where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}'
              and event_type='move_to_stage_on_reply_failed'
              and payload ->> 'motivo' = 'lost_reason_required')
        )::text`),
      ),
    ).toEqual({
      stage_id: lead.sourceStageId,
      lead_status: "open",
      success_receipts: 0,
      failure_receipts: 1,
    });
  });

  it("não grava a recusa de perda com claim antigo após reclaim", () => {
    const f = fixture({ text: "resposta para perda após reclaim" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const lead = createLeadFixture(f, ingested.contact_id);
    const enrollmentId = createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id);
    const idempotencyKey = `reactivity:${f.eventId}:${enrollmentId}:move_to_stage`;
    sql(`update public.event_log set claim_token='${f.tokenB}', updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}'
        and status='processing' and claim_token='${f.tokenA}'`);

    expect(() =>
      moveLeadUnderTelegramClaim(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        lead,
        enrollmentId,
        lead.lostStageId,
        idempotencyKey,
      ),
    ).toThrow(/event_log_claim_lost/);
    expect(
      JSON.parse(
        sql(`select json_build_object(
          'stage_id', (select stage_id from public.crm_leads
            where id='${lead.leadId}' and organization_id='${f.organizationId}'),
          'failure_receipts', (select count(*) from public.followup_enrollment_events
            where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}'
              and event_type='move_to_stage_on_reply_failed')
        )::text`),
      ),
    ).toEqual({ stage_id: lead.sourceStageId, failure_receipts: 0 });

    expect(
      JSON.parse(
        moveLeadUnderTelegramClaim(
          f,
          f.tokenB,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          lead,
          enrollmentId,
          lead.lostStageId,
          idempotencyKey,
        ),
      ),
    ).toMatchObject({ status: "rejected", reason: "lost_reason_required" });
  });

  it("preserva um motivo válido existente ao entrar na etapa de perda", () => {
    const f = fixture({ text: "resposta para etapa de perda com motivo anterior" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const lead = createLeadFixture(f, ingested.contact_id);
    const enrollmentId = createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id);
    const idempotencyKey = `reactivity:${f.eventId}:${enrollmentId}:move_to_stage`;
    sql(`update public.crm_leads set lost_reason='other'
      where id='${lead.leadId}' and organization_id='${f.organizationId}'`);

    const result = JSON.parse(
      moveLeadUnderTelegramClaim(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        lead,
        enrollmentId,
        lead.lostStageId,
        idempotencyKey,
      ),
    );
    expect(result).toMatchObject({ status: "applied", lead_id: lead.leadId });
    expect(
      JSON.parse(
        sql(`select json_build_object(
          'stage_id', stage_id,
          'status', status,
          'lost_reason', lost_reason
        )::text from public.crm_leads
          where id='${lead.leadId}' and organization_id='${f.organizationId}'`),
      ),
    ).toEqual({ stage_id: lead.lostStageId, status: "lost", lost_reason: "other" });
  });
});

describe("Telegram follow-up batch delivery settlement — PostgreSQL", () => {
  const graph = {
    nodes: [
      { id: "match_reply", type: "match_reply", label: "Resposta", config: {} },
      {
        id: "reply_action",
        type: "action",
        label: "Enviar resposta",
        config: { mode: "text", body: "Recebi sua resposta." },
      },
    ],
    edges: [
      {
        id: "match-to-action",
        source: "match_reply",
        target: "reply_action",
        priority: 0,
        condition: { type: "always" },
      },
    ],
  };

  it("enfileira um único job durável só depois de o owner pai terminar", () => {
    const f = fixture({ text: "sim" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: new Date(1_767_000_000 * 1000).toISOString(),
        graph,
      },
    );
    const applied = JSON.parse(
      applyClaimedMatchReplySequence(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentId,
      ),
    );
    const eventClaimToken = randomUUID();
    const intentEventId = prepararClaimDaIntentBatch(f, applied.receipt_id, eventClaimToken, false);

    expect(enqueueTelegramBatchJob(f, intentEventId, eventClaimToken)).toMatchObject({
      status: "parent_waiting",
      receipt_id: applied.receipt_id,
    });
    expect(
      sql(`select count(*)::text from public.job_queue
        where organization_id='${f.organizationId}' and source_event_id='${intentEventId}'`),
    ).toBe("0");

    sql(`update public.event_log
      set status='done', claim_token=null, consumed_by=array['telegram-claimed-ingest']::text[], updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}' and status='processing'`);
    const queued = enqueueTelegramBatchJob(f, intentEventId, eventClaimToken);
    expect(queued).toMatchObject({
      status: "enqueued",
      receipt_id: applied.receipt_id,
      replayed: false,
    });
    expect(enqueueTelegramBatchJob(f, intentEventId, eventClaimToken)).toMatchObject({
      status: "enqueued",
      job_id: queued.job_id,
      replayed: true,
    });
    expect(
      sql(`select count(*)::text from public.job_queue
        where organization_id='${f.organizationId}' and source_event_id='${intentEventId}'`),
    ).toBe("1");
    expect(
      JSON.parse(
        sql(`select payload::text from public.job_queue
          where organization_id='${f.organizationId}' and id='${queued.job_id}'`),
      ),
    ).toMatchObject({
      telegram_batch_receipt_id: applied.receipt_id,
      telegram_intent_event_id: intentEventId,
      inbound_message_id: ingested.message_id,
      contact_id: ingested.contact_id,
      conversation_id: ingested.conversation_id,
      channel_session_id: f.sessionId,
    });
  });

  it("recusa enfileirar quando a conversa avançou desde a mensagem de entrada", () => {
    const f = fixture({ text: "sim" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: new Date(1_767_000_000 * 1000).toISOString(),
        graph,
      },
    );
    const applied = JSON.parse(
      applyClaimedMatchReplySequence(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentId,
      ),
    );
    const eventClaimToken = randomUUID();
    const intentEventId = prepararClaimDaIntentBatch(f, applied.receipt_id, eventClaimToken, true);

    sql(`update public.conversations
      set service_revision=service_revision+1
      where id='${ingested.conversation_id}' and organization_id='${f.organizationId}'`);
    expect(() => enqueueTelegramBatchJob(f, intentEventId, eventClaimToken)).toThrow(
      /telegram_followup_batch_job_inbound_boundary_stale/,
    );
    expect(
      sql(`select count(*)::text from public.job_queue
        where organization_id='${f.organizationId}' and source_event_id='${intentEventId}'`),
    ).toBe("0");
    expect(
      sql(`select status from public.telegram_followup_batch_receipts
        where organization_id='${f.organizationId}' and id='${applied.receipt_id}'`),
    ).toBe("pending");
  });

  it("espera o owner pai e assenta action_sent + reservas atomicamente após envio confirmado", () => {
    const f = fixture({ text: "sim" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: new Date(1_767_000_000 * 1000).toISOString(),
        graph,
      },
    );
    const applied = JSON.parse(
      applyClaimedMatchReplySequence(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentId,
      ),
    );
    const eventClaimToken = randomUUID();
    const intentEventId = prepararClaimDaIntentBatch(f, applied.receipt_id, eventClaimToken, false);

    expect(claimTelegramBatchDelivery(f, intentEventId, eventClaimToken)).toMatchObject({
      status: "parent_waiting",
    });
    sql(`update public.event_log
      set status='done', claim_token=null, consumed_by=array['telegram-claimed-ingest']::text[], updated_at=now()
      where id='${f.eventId}' and organization_id='${f.organizationId}' and status='processing'`);
    const claimed = claimTelegramBatchDelivery(f, intentEventId, eventClaimToken);
    expect(claimed).toMatchObject({ status: "claimed", receipt_id: applied.receipt_id });
    expect(claimTelegramBatchDelivery(f, intentEventId, eventClaimToken)).toMatchObject({
      status: "busy",
    });

    const settle = (deliveryToken: string) =>
      sql(`select public.fn_telegram_settle_followup_batch_delivery(
      '${intentEventId}', '${eventClaimToken}', '${f.organizationId}', '${applied.receipt_id}',
      '${deliveryToken}', 'telegram-message-901'
    )::text`);
    expect(() => settle(randomUUID())).toThrow(/telegram_followup_batch_delivery_claim_lost/);
    expect(JSON.parse(settle(String(claimed.delivery_claim_token)))).toMatchObject({
      status: "settled",
      replayed: false,
    });
    expect(JSON.parse(settle(String(claimed.delivery_claim_token)))).toMatchObject({
      status: "settled",
      replayed: true,
    });
    expect(
      sql(`select r.status || ':' || (select count(*)::text from public.telegram_followup_batch_items
      where receipt_id='${applied.receipt_id}' and released_at is null) || ':' ||
      (select count(*)::text from public.followup_enrollment_events
        where organization_id='${f.organizationId}' and enrollment_id='${enrollmentId}'
          and event_type='action_sent' and payload->>'telegram_batch_receipt_id'='${applied.receipt_id}')
      from public.telegram_followup_batch_receipts r where r.id='${applied.receipt_id}'`),
    ).toBe("settled:0:1");
  });

  it("não reenvia envio ambíguo e só aceita confirmação tardia do mesmo attempt", () => {
    const f = fixture({ text: "sim" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: new Date(1_767_000_000 * 1000).toISOString(),
        graph,
      },
    );
    const applied = JSON.parse(
      applyClaimedMatchReplySequence(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentId,
      ),
    );
    const eventClaimToken = randomUUID();
    const intentEventId = prepararClaimDaIntentBatch(f, applied.receipt_id, eventClaimToken, true);
    const claimed = claimTelegramBatchDelivery(f, intentEventId, eventClaimToken);
    expect(claimed.status).toBe("claimed");

    expect(
      JSON.parse(
        sql(`select public.fn_telegram_mark_followup_batch_delivery_ambiguous(
      '${intentEventId}', '${eventClaimToken}', '${f.organizationId}', '${applied.receipt_id}',
      '${claimed.delivery_claim_token}', 'telegram_transport_uncertain'
    )::text`),
      ),
    ).toMatchObject({ status: "ambiguous", replayed: false });
    expect(claimTelegramBatchDelivery(f, intentEventId, eventClaimToken)).toMatchObject({
      status: "ambiguous",
      receipt_id: applied.receipt_id,
    });
    const settle = (deliveryToken: string) =>
      sql(`select public.fn_telegram_settle_followup_batch_delivery(
      '${intentEventId}', '${eventClaimToken}', '${f.organizationId}', '${applied.receipt_id}',
      '${deliveryToken}', 'telegram-message-902'
    )::text`);
    expect(() => settle(randomUUID())).toThrow(/telegram_followup_batch_delivery_claim_lost/);
    expect(JSON.parse(settle(String(claimed.delivery_claim_token)))).toMatchObject({
      status: "settled",
      replayed: false,
    });
    expect(JSON.parse(settle(String(claimed.delivery_claim_token)))).toMatchObject({
      status: "settled",
      replayed: true,
    });
    expect(
      sql(`select r.status || ':' || (select count(*)::text from public.telegram_followup_batch_items
      where receipt_id='${applied.receipt_id}' and released_at is null) || ':' || r.attempts::text || ':' ||
      count(*) filter (where e.event_type='action_sent')::text
      from public.telegram_followup_batch_receipts r
      join public.telegram_followup_batch_items i on i.receipt_id=r.id
      join public.followup_enrollment_events e on e.enrollment_id=i.enrollment_id and e.organization_id=i.organization_id
      where r.id='${applied.receipt_id}' group by r.status, r.attempts`),
    ).toBe("settled:0:1:1");
  });
});

describe("Telegram P05.1: fencing da claim atual do job de lote", () => {
  it("reagenda ausência de saída conhecida sem decrementar orçamento nem liberar reservas", () => {
    const scenario = setupClaimedTelegramBatchJob();
    const claim = claimTelegramBatchJob(scenario.f, scenario.jobId);
    const delivery = claimTelegramBatchDeliveryForJob(scenario.f, scenario.jobId, claim);
    sql(`update public.job_queue set attempts=2, max_attempts=5
      where id='${scenario.jobId}' and organization_id='${scenario.f.organizationId}'
        and status='running' and locked_by='${claim.workerId}' and locked_at='${claim.acquiredAt}'`);
    expect(
      retryTelegramBatchNoOutputForJob(
        scenario.f,
        scenario.jobId,
        claim,
        String(delivery.delivery_claim_token),
      ),
    ).toMatchObject({ status: "requeued", attempts: 2, reservations_preserved: true });
    expect(
      sql(`select r.status || ':' || r.attempts::text || ':' || j.status || ':' || j.attempts::text || ':' ||
        (select count(*)::text from public.telegram_followup_batch_items
          where receipt_id=r.id and released_at is null)
        from public.telegram_followup_batch_receipts r
        join public.job_queue j on j.id='${scenario.jobId}' and j.organization_id=r.organization_id
        where r.id='${scenario.applied.receipt_id}'`),
    ).toBe("pending:1:pending:2:1");
  });

  it("pausa sem envio conhecido após esgotar tentativas e preserva reservas", () => {
    const scenario = setupClaimedTelegramBatchJob();
    const claim = claimTelegramBatchJob(scenario.f, scenario.jobId);
    const delivery = claimTelegramBatchDeliveryForJob(scenario.f, scenario.jobId, claim);
    expect(() =>
      pauseTelegramBatchNoSendForJob(
        scenario.f,
        scenario.jobId,
        claim,
        String(delivery.delivery_claim_token),
        "telegram_batch_ai_no_output",
      ),
    ).toThrow(/telegram_followup_batch_pause_attempts_not_exhausted/);
    sql(`update public.job_queue set attempts=max_attempts
      where id='${scenario.jobId}' and organization_id='${scenario.f.organizationId}'
        and status='running' and locked_by='${claim.workerId}' and locked_at='${claim.acquiredAt}'`);
    expect(
      retryTelegramBatchNoOutputForJob(
        scenario.f,
        scenario.jobId,
        claim,
        String(delivery.delivery_claim_token),
      ),
    ).toMatchObject({
      status: "paused_for_team",
      receipt_status: "failed",
      reservations_preserved: true,
    });
    expect(
      sql(`select r.status || ':' || j.status || ':' ||
        (select count(*)::text from public.telegram_followup_batch_items
          where receipt_id=r.id and released_at is null) || ':' ||
        (select count(*)::text from public.agent_inbox_items
          where organization_id=r.organization_id and ref_kind='job_queue' and ref_id=j.id and kind='job_dead')
        from public.telegram_followup_batch_receipts r
        join public.job_queue j on j.id='${scenario.jobId}' and j.organization_id=r.organization_id
        where r.id='${scenario.applied.receipt_id}'`),
    ).toBe("failed:dead:1:1");
    expect(() =>
      pauseTelegramBatchNoSendForJob(
        scenario.f,
        scenario.jobId,
        claim,
        String(delivery.delivery_claim_token),
        "telegram_batch_ai_no_output",
      ),
    ).toThrow(/telegram_followup_batch_job_claim_lost/);
  });

  it("cancela apenas veto pré-envio sob token de entrega e mantém reservas", () => {
    const scenario = setupClaimedTelegramBatchJob();
    const claim = claimTelegramBatchJob(scenario.f, scenario.jobId);
    const delivery = claimTelegramBatchDeliveryForJob(scenario.f, scenario.jobId, claim);
    expect(
      pauseTelegramBatchNoSendForJob(
        scenario.f,
        scenario.jobId,
        claim,
        String(delivery.delivery_claim_token),
        "telegram_batch_before_send_veto",
      ),
    ).toMatchObject({
      status: "paused_for_team",
      receipt_status: "cancelled",
      reservations_preserved: true,
    });
    expect(
      sql(`select r.status || ':' || j.status || ':' ||
        (select count(*)::text from public.telegram_followup_batch_items
          where receipt_id=r.id and released_at is null)
        from public.telegram_followup_batch_receipts r
        join public.job_queue j on j.id='${scenario.jobId}' and j.organization_id=r.organization_id
        where r.id='${scenario.applied.receipt_id}'`),
    ).toBe("cancelled:dead:1");
  });

  it("reprograma enquanto o evento pai ainda aguarda e depois reclama sem duplicar receipt", () => {
    const scenario = setupClaimedTelegramBatchJob();
    sql(`update public.event_log set status='processing', claim_token='${randomUUID()}'
      where id='${scenario.f.eventId}' and organization_id='${scenario.f.organizationId}'`);
    const firstClaim = claimTelegramBatchJob(scenario.f, scenario.jobId);
    expect(
      deferTelegramBatchDeliveryForJob(
        scenario.f,
        scenario.jobId,
        firstClaim,
        null,
        "telegram_parent_waiting",
      ),
    ).toMatchObject({ status: "requeued", receipt_id: scenario.applied.receipt_id });
    expect(
      sql(`select status || ':' || attempts::text from public.telegram_followup_batch_receipts
        where id='${scenario.applied.receipt_id}' and organization_id='${scenario.f.organizationId}'`),
    ).toBe("pending:0");
    expect(
      sql(`select status || ':' || (locked_by is null)::text from public.job_queue
        where id='${scenario.jobId}' and organization_id='${scenario.f.organizationId}'`),
    ).toBe("pending:true");

    sql(`update public.event_log set status='done', claim_token=null,
        consumed_by=array['telegram-claimed-ingest']::text[]
      where id='${scenario.f.eventId}' and organization_id='${scenario.f.organizationId}'`);
    const nextClaim = claimTelegramBatchJob(scenario.f, scenario.jobId);
    expect(claimTelegramBatchDeliveryForJob(scenario.f, scenario.jobId, nextClaim)).toMatchObject({
      status: "claimed",
      receipt_id: scenario.applied.receipt_id,
    });
  });

  it("devolve token só para adiamento pré-envio e rejeita a claim anterior", () => {
    const scenario = setupClaimedTelegramBatchJob();
    const firstClaim = claimTelegramBatchJob(scenario.f, scenario.jobId);
    const delivery = claimTelegramBatchDeliveryForJob(scenario.f, scenario.jobId, firstClaim);
    expect(
      deferTelegramBatchDeliveryForJob(
        scenario.f,
        scenario.jobId,
        firstClaim,
        String(delivery.delivery_claim_token),
        "telegram_before_send_deferred",
      ),
    ).toMatchObject({ status: "requeued", receipt_id: scenario.applied.receipt_id });
    expect(
      sql(`select status || ':' || attempts::text from public.telegram_followup_batch_receipts
        where id='${scenario.applied.receipt_id}' and organization_id='${scenario.f.organizationId}'`),
    ).toBe("pending:0");
    expect(
      sql(`select status || ':' || attempts::text || ':' || (locked_by is null)::text
        from public.job_queue where id='${scenario.jobId}' and organization_id='${scenario.f.organizationId}'`),
    ).toBe("pending:0:true");
    const nextClaim = claimTelegramBatchJob(scenario.f, scenario.jobId);
    expect(() =>
      deferTelegramBatchDeliveryForJob(
        scenario.f,
        scenario.jobId,
        firstClaim,
        String(delivery.delivery_claim_token),
        "telegram_before_send_deferred",
      ),
    ).toThrow(/telegram_followup_batch_job_claim_lost/);
    expect(claimTelegramBatchDeliveryForJob(scenario.f, scenario.jobId, nextClaim)).toMatchObject({
      status: "claimed",
      receipt_id: scenario.applied.receipt_id,
    });
  });

  it("exige worker e locked_at atuais antes de claim, settle ou replay", () => {
    const scenario = setupClaimedTelegramBatchJob();
    const claim = claimTelegramBatchJob(scenario.f, scenario.jobId);
    const delivery = claimTelegramBatchDeliveryForJob(scenario.f, scenario.jobId, claim);
    expect(delivery).toMatchObject({
      status: "claimed",
      receipt_id: scenario.applied.receipt_id,
    });

    const stale = {
      ...claim,
      acquiredAt: new Date(Date.parse(claim.acquiredAt) - 1000).toISOString(),
    };
    expect(() => claimTelegramBatchDeliveryForJob(scenario.f, scenario.jobId, stale)).toThrow(
      /telegram_followup_batch_job_claim_lost/,
    );
    expect(() =>
      sql(`select public.fn_telegram_settle_followup_batch_delivery_for_job(
        '${scenario.jobId}', '${claim.workerId}-old', '${claim.acquiredAt}',
        '${scenario.f.organizationId}', '${delivery.delivery_claim_token}', 'telegram-message-903'
      )::text`),
    ).toThrow(/telegram_followup_batch_job_claim_lost/);
    expect(
      sql(`select status || ':' || attempts::text from public.telegram_followup_batch_receipts
        where id='${scenario.applied.receipt_id}' and organization_id='${scenario.f.organizationId}'`),
    ).toBe("sending:1");

    const settle = () =>
      sql(`select public.fn_telegram_settle_followup_batch_delivery_for_job(
        '${scenario.jobId}', '${claim.workerId}', '${claim.acquiredAt}',
        '${scenario.f.organizationId}', '${delivery.delivery_claim_token}', 'telegram-message-903'
      )::text`);
    expect(JSON.parse(settle())).toMatchObject({ status: "settled", replayed: false });
    expect(JSON.parse(settle())).toMatchObject({ status: "settled", replayed: true });
    expect(
      sql(`select count(*)::text from public.followup_enrollment_events
        where organization_id='${scenario.f.organizationId}'
          and enrollment_id='${scenario.enrollmentId}' and event_type='action_sent'
          and payload->>'telegram_batch_receipt_id'='${scenario.applied.receipt_id}'`),
    ).toBe("1");
  });

  it("não reenvia receipt ambíguo e rejeita callback da claim anterior após reclaim", () => {
    const scenario = setupClaimedTelegramBatchJob();
    const firstClaim = claimTelegramBatchJob(scenario.f, scenario.jobId);
    const delivery = claimTelegramBatchDeliveryForJob(scenario.f, scenario.jobId, firstClaim);
    const markAmbiguous = (claim: { workerId: string; acquiredAt: string }) =>
      sql(`select public.fn_telegram_mark_followup_batch_delivery_ambiguous_for_job(
        '${scenario.jobId}', '${claim.workerId}', '${claim.acquiredAt}',
        '${scenario.f.organizationId}', '${delivery.delivery_claim_token}', 'telegram_timeout'
      )::text`);
    expect(JSON.parse(markAmbiguous(firstClaim))).toMatchObject({
      status: "ambiguous",
      replayed: false,
    });

    sql(`update public.job_queue
      set status='pending', locked_by=null, locked_at=null
      where id='${scenario.jobId}' and organization_id='${scenario.f.organizationId}'
        and status='running' and locked_by='${firstClaim.workerId}'
        and locked_at='${firstClaim.acquiredAt}'`);
    const nextClaim = claimTelegramBatchJob(scenario.f, scenario.jobId);
    expect(nextClaim.workerId).not.toBe(firstClaim.workerId);
    expect(() => markAmbiguous(firstClaim)).toThrow(/telegram_followup_batch_job_claim_lost/);
    expect(() =>
      sql(`select public.fn_telegram_settle_followup_batch_delivery_for_job(
        '${scenario.jobId}', '${firstClaim.workerId}', '${firstClaim.acquiredAt}',
        '${scenario.f.organizationId}', '${delivery.delivery_claim_token}', 'telegram-message-904'
      )::text`),
    ).toThrow(/telegram_followup_batch_job_claim_lost/);
    expect(claimTelegramBatchDeliveryForJob(scenario.f, scenario.jobId, nextClaim)).toMatchObject({
      status: "ambiguous",
      receipt_id: scenario.applied.receipt_id,
    });
    expect(
      sql(`select status || ':' || attempts::text || ':' ||
        (select count(*)::text from public.telegram_followup_batch_items
          where receipt_id='${scenario.applied.receipt_id}' and released_at is null)
        from public.telegram_followup_batch_receipts
        where id='${scenario.applied.receipt_id}' and organization_id='${scenario.f.organizationId}'`),
    ).toBe("ambiguous:1:1");
  });
});

describe("Telegram P05.1: precedência de owner na decisão sob claim", () => {
  it("mantém follow-up antes dos gates de humano e menu, como no pipeline compartilhado", () => {
    const f = fixture({ text: "resposta reconhecida pelo follow-up" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    const context = {
      version: 1,
      match_reply: "turn",
      menu_gate: "handled",
      human_gate: "owns",
      response_eligible: "yes",
    };
    const intent = {
      kind: "followup_turn",
      idempotency_key: `telegram-response:${ingested.message_id}`,
      payload: {
        followup_enrollment_id: randomUUID(),
        inbound_message_id: ingested.message_id,
      },
    };
    const result = JSON.parse(
      sql(`select public.fn_telegram_decide_inbound_claimed(
        '${f.eventId}', '${f.tokenA}', '${f.organizationId}', '${f.archiveId}', '${f.sessionId}',
        '${ingested.message_id}', '${ingested.contact_id}', '${ingested.conversation_id}',
        'followup', '${JSON.stringify(context)}'::jsonb, '${JSON.stringify(intent)}'::jsonb
      )::text`),
    );

    expect(result).toMatchObject({ status: "decided", owner: "followup", replayed: false });
  });

  it("aplica o lote de follow-ups mesmo quando humano e menu têm gates ativos", () => {
    const f = fixture({ text: "resposta do lote reconhecido" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const enrollmentIds = [
      createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: new Date(1_767_000_000 * 1000).toISOString(),
      }),
    ];
    const context = {
      version: 1,
      match_reply: "turn",
      menu_gate: "handled",
      human_gate: "owns",
      response_eligible: "yes",
    };

    const result = JSON.parse(
      applyClaimedMatchReplyBatch(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentIds,
        { decisionContext: context },
      ),
    );
    expect(result).toMatchObject({ status: "applied", owner: "followup", replayed: false });
    expect(
      JSON.parse(
        sql(`select json_build_object('owner', owner, 'context', decision_context)::text
          from public.telegram_inbound_response_decisions
          where organization_id='${f.organizationId}' and message_id='${ingested.message_id}'`),
      ),
    ).toEqual({ owner: "followup", context });
  });
});

describe("Telegram P05.1: sequência de follow-up e recibo de batch", () => {
  const graph = {
    nodes: [
      { id: "match_reply", type: "match_reply", label: "Resposta", config: {} },
      {
        id: "reply_action",
        type: "action",
        label: "Enviar resposta",
        config: { mode: "text", body: "Recebi sua resposta." },
      },
    ],
    edges: [
      {
        id: "match-to-action",
        source: "match_reply",
        target: "reply_action",
        priority: 0,
        condition: { type: "always" },
      },
    ],
  };

  it("aplica a sequência em ordem, reserva contra cron e devolve replay estável", () => {
    const f = fixture({ text: "sim" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const twin = createTelegramContactTwin(f, ingested.contact_id);
    const enrollmentIds = [
      createFollowupEnrollment(f, ingested.contact_id, ingested.conversation_id, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: new Date(1_767_000_000 * 1000).toISOString(),
        graph,
      }),
      createFollowupEnrollment(f, twin.contactId, twin.conversationId, {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: new Date(1_767_000_000 * 1000).toISOString(),
        graph,
      }),
    ].sort();
    const decide = () =>
      JSON.parse(
        applyClaimedMatchReplySequence(
          f,
          f.tokenA,
          ingested.message_id,
          ingested.contact_id,
          ingested.conversation_id,
          enrollmentIds,
        ),
      );

    const created = decide();
    expect(created).toMatchObject({
      status: "applied",
      replayed: false,
      delivery_status: "pending",
    });
    expect(decide()).toMatchObject({
      status: "applied",
      replayed: true,
      receipt_id: created.receipt_id,
    });
    expect(() =>
      applyClaimedMatchReplySequence(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentIds,
        "reply_action",
        "Texto divergente.",
      ),
    ).toThrow(
      /telegram_inbound_decision_conflict|telegram_followup_batch_sequence_replay_conflict/,
    );
    expect(
      sql(`select r.status || ':' || count(i.receipt_id)::text || ':' || count(*) filter (where i.released_at is null)::text
      from public.telegram_followup_batch_receipts r
      join public.telegram_followup_batch_items i on i.receipt_id=r.id
      where r.id='${created.receipt_id}' group by r.status`),
    ).toBe("pending:2:2");
    expect(
      sql(`select count(*) from public.followup_enrollment_events
      where organization_id='${f.organizationId}' and enrollment_id in ('${enrollmentIds.join("','")}')`),
    ).toBe("4");
    expect(
      sql(`select count(*) from public.fn_claim_due_followup_enrollments(10, 30)
      where organization_id='${f.organizationId}' and id in ('${enrollmentIds.join("','")}')`),
    ).toBe("0");
  });

  it("rejeita passo que não pertence a uma aresta do grafo e desfaz a decisão inteira", () => {
    const f = fixture({ text: "sim" });
    const ingested = JSON.parse(ingest(f, f.tokenA));
    applyPageOrigin(
      f,
      f.tokenA,
      ingested.message_id,
      ingested.contact_id,
      ingested.conversation_id,
    );
    const enrollmentId = createFollowupEnrollment(
      f,
      ingested.contact_id,
      ingested.conversation_id,
      {
        status: "waiting_reply",
        nodeId: "match_reply",
        nodeType: "match_reply",
        updatedAt: new Date(1_767_000_000 * 1000).toISOString(),
        graph,
      },
    );

    expect(() =>
      applyClaimedMatchReplySequence(
        f,
        f.tokenA,
        ingested.message_id,
        ingested.contact_id,
        ingested.conversation_id,
        enrollmentId,
        "orphan_action",
      ),
    ).toThrow(/telegram_followup_batch_sequence_edge_invalid/);
    expect(
      sql(`select
      (select count(*) from public.telegram_inbound_response_decisions where organization_id='${f.organizationId}' and message_id='${ingested.message_id}') || ':' ||
      (select count(*) from public.telegram_followup_batch_receipts where organization_id='${f.organizationId}' and source_event_id='${f.eventId}') || ':' ||
      (select current_node_id from public.followup_enrollments where organization_id='${f.organizationId}' and id='${enrollmentId}')`),
    ).toBe(`0:0:match_reply`);
  });

  it("nega acesso direto ao recibo e ao executor SQL para roles de cliente", () => {
    expect(
      sql(`select
      has_table_privilege('anon','public.telegram_followup_batch_receipts','select')::text || ':' ||
      has_table_privilege('authenticated','public.telegram_followup_batch_items','select')::text || ':' ||
      has_function_privilege('anon','public.fn_telegram_match_reply_batch_sequence_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,jsonb,jsonb,jsonb)','execute')::text || ':' ||
      has_function_privilege('service_role','public.fn_telegram_match_reply_batch_sequence_claimed(uuid,uuid,uuid,uuid,uuid,uuid,uuid,uuid,jsonb,jsonb,jsonb)','execute')::text`),
    ).toBe("false:false:false:true");
    expect(
      sql(`select public.fn_telegram_followup_payload_contract_ok(
        jsonb_build_object(
          'followup_enrollment_ids', jsonb_build_array('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
          'inbound_message_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          'response_policy', 'all_recognized', 'response_resolution', 'all_explicit',
          'policy_version', 1,
          'followup_batch_response', jsonb_build_object(
            'kind', 'single_response',
            'enrollment_ids', jsonb_build_array('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
            'response', jsonb_build_object('kind', 'fixed_text', 'text', 'ok'),
            'source_actions', jsonb_build_array(
              jsonb_build_object('enrollment_id','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','step_index',1,'label','A','kind','fixed_text','content','ok'),
              jsonb_build_object('enrollment_id','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','step_index',1,'label','A','kind','fixed_text','content','ok')
            )
          )
        )
      )::text`),
    ).toBe("false");
  });
});
