import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

import { CONSUMIDORES_DOS_CANAIS } from "@/lib/channels/consumidores";
import {
  createTelegramCampaignReplyClaimedAdapter,
  createTelegramClaimHandler,
  loadAcceptedTelegramArchive,
} from "@/lib/channels/bot/telegram-claim-handler";
import type { EventRow } from "@/lib/event-log/dispatcher";

const EVENT_ID = "b8c3e2b1-f2b7-4b38-9093-a7ea426597b1";
const ORG_ID = "d04d60e1-0f4b-4a42-8e7c-86ca011d0bb8";
const ARCHIVE_ID = "8e02923c-bd45-4fcb-b697-af19ccdfab37";
const SESSION_ID = "497db4e3-45f6-49f6-a5dd-c2e8a1a4704c";
const CLAIM = "c096aee3-fd3b-42f8-9899-5dd0e12630df";
const MESSAGE_ROW_ID = "8d806d3e-2b5e-4741-b4a0-b934e84d505d";
const CONTACT_ID = "adf5a099-6a22-4bb3-ae8f-5eb4f4f2bc39";
const CONVERSATION_ID = "459011a6-f27a-4d78-b831-e8d4e959a41f";

const body = JSON.stringify({
  update_id: 100,
  message: {
    message_id: 15,
    date: 1_767_000_000,
    chat: { id: 5551, type: "private" },
    from: { id: 42, is_bot: false, first_name: "Ana" },
    text: "oi",
  },
});

function event(overrides: Partial<EventRow> = {}): EventRow {
  return {
    id: EVENT_ID,
    organization_id: ORG_ID,
    event_type: "channel.update_received",
    entity_kind: "webhook_event",
    entity_id: ARCHIVE_ID,
    payload: {
      provider: "telegram",
      webhook_event_id: ARCHIVE_ID,
      channel_session_id: SESSION_ID,
    },
    metadata: {},
    consumed_by: [],
    attempts: 1,
    claim_token: CLAIM,
    ...overrides,
  };
}

function acceptedArchive(overrides: Record<string, unknown> = {}) {
  return {
    archiveId: ARCHIVE_ID,
    organizationId: ORG_ID,
    channelSessionId: SESSION_ID,
    provider: "telegram" as const,
    status: "received" as const,
    validSignature: true as const,
    rawBody: body,
    ...overrides,
  };
}

function dependencies() {
  return {
    loadAcceptedArchive: vi.fn().mockResolvedValue(acceptedArchive()),
    isPersonalContact: vi.fn().mockResolvedValue(false),
    applyFollowupClaimed: vi.fn().mockResolvedValue(undefined),
    applyCampaignReplyClaimed: vi.fn().mockResolvedValue(undefined),
    ensureLeadClaimed: vi.fn().mockResolvedValue({ criado: false, motivo: "ja_existe" as const }),
    rpc: vi.fn().mockResolvedValue({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    }),
    closeOptOutLeads: vi.fn().mockResolvedValue(undefined),
    deferProspecting: vi.fn().mockResolvedValue(undefined),
    refuseProspecting: vi.fn().mockResolvedValue("fora_do_escopo" as const),
  };
}

describe("handler claim-aware Telegram (inativo até fechar P05.1)", () => {
  it("adapta a RPC claim-fenced de resposta de campanha e falha fechado em erro ou status inesperado", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { status: "applied" }, error: null });
    const adapter = createTelegramCampaignReplyClaimedAdapter({ rpc } as never);
    const input = {
      event_id: EVENT_ID,
      claim_token: CLAIM,
      organization_id: ORG_ID,
      archive_id: ARCHIVE_ID,
      channel_session_id: SESSION_ID,
      message_id: MESSAGE_ROW_ID,
      contact_id: CONTACT_ID,
      conversation_id: CONVERSATION_ID,
    };

    await expect(adapter(input)).resolves.toBeUndefined();
    expect(rpc).toHaveBeenCalledWith("fn_telegram_campaign_reply_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
      p_message_id: MESSAGE_ROW_ID,
      p_contact_id: CONTACT_ID,
      p_conversation_id: CONVERSATION_ID,
    });

    rpc.mockResolvedValueOnce({ data: { status: "unexpected" }, error: null });
    await expect(adapter(input)).rejects.toThrow("telegram_campaign_reply_rpc_failed");
    rpc.mockResolvedValueOnce({ data: null, error: { code: "40001" } });
    await expect(adapter(input)).rejects.toThrow("telegram_campaign_reply_rpc_failed");
  });

  it("não conclui mensagem comum enquanto o pós-entrada claim-aware está incompleto", async () => {
    const deps = dependencies();
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.rpc.mockResolvedValueOnce({ data: { status: "not_applicable" }, error: null });
    deps.rpc.mockResolvedValueOnce({ data: { status: "no_match" }, error: null });
    const handler = createTelegramClaimHandler(deps);

    const result = await handler.handle(event());

    expect(result).toMatchObject({
      consumer_key: "telegram-claimed-ingest",
      status: "error",
      detail: "telegram_post_entry_pipeline_incomplete",
    });
    expect(deps.rpc).toHaveBeenCalledWith("fn_telegram_ingest_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
      p_user_id: "42",
      p_chat_id: "5551",
      p_message_id: "15",
      p_text: "oi",
      p_sent_at: new Date(1_767_000_000 * 1000).toISOString(),
      p_display_name: "Ana",
    });
    expect(deps.rpc).toHaveBeenCalledTimes(3);
    expect(deps.applyCampaignReplyClaimed).toHaveBeenCalledWith({
      event_id: EVENT_ID,
      claim_token: CLAIM,
      organization_id: ORG_ID,
      archive_id: ARCHIVE_ID,
      channel_session_id: SESSION_ID,
      message_id: MESSAGE_ROW_ID,
      contact_id: CONTACT_ID,
      conversation_id: CONVERSATION_ID,
    });
    expect(deps.applyCampaignReplyClaimed.mock.invocationCallOrder[0]).toBeLessThan(
      deps.applyFollowupClaimed.mock.invocationCallOrder[0],
    );
    expect(deps.applyFollowupClaimed).toHaveBeenCalledWith({
      event_id: EVENT_ID,
      claim_token: CLAIM,
      organization_id: ORG_ID,
      archive_id: ARCHIVE_ID,
      channel_session_id: SESSION_ID,
      message_id: MESSAGE_ROW_ID,
      contact_id: CONTACT_ID,
      conversation_id: CONVERSATION_ID,
      text: "oi",
      sent_at: new Date(1_767_000_000 * 1000).toISOString(),
    });
    expect(deps.rpc).toHaveBeenNthCalledWith(2, "fn_telegram_origin_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
      p_contact_id: CONTACT_ID,
      p_conversation_id: CONVERSATION_ID,
      p_message_id: MESSAGE_ROW_ID,
    });
    expect(deps.ensureLeadClaimed).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      contactId: CONTACT_ID,
      conversationId: CONVERSATION_ID,
      messageId: MESSAGE_ROW_ID,
      displayName: "Ana",
      eventId: EVENT_ID,
      claimToken: CLAIM,
      archiveId: ARCHIVE_ID,
      channelSessionId: SESSION_ID,
    });
    expect(deps.rpc.mock.invocationCallOrder[1]).toBeLessThan(
      deps.ensureLeadClaimed.mock.invocationCallOrder[0],
    );
    expect(deps.ensureLeadClaimed.mock.invocationCallOrder[0]).toBeLessThan(
      deps.rpc.mock.invocationCallOrder[2],
    );
    expect(deps.rpc.mock.invocationCallOrder[2]).toBeLessThan(
      deps.applyFollowupClaimed.mock.invocationCallOrder[0],
    );
    expect(deps.rpc).toHaveBeenNthCalledWith(3, "fn_telegram_entry_campaign_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
      p_message_id: MESSAGE_ROW_ID,
      p_contact_id: CONTACT_ID,
      p_conversation_id: CONVERSATION_ID,
    });
  });

  it("não confirma nem absorve o efeito quando a atribuição claim-aware falha", async () => {
    const deps = dependencies();
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.rpc.mockResolvedValueOnce({ data: { status: "not_applicable" }, error: null });
    deps.rpc.mockResolvedValueOnce({ data: { status: "no_match" }, error: null });
    deps.applyCampaignReplyClaimed.mockRejectedValueOnce(new Error("database unavailable"));

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_campaign_reply_rpc_failed",
    });
  });

  it("não chama o lead se a origem perder o claim", async () => {
    const deps = dependencies();
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.rpc.mockResolvedValueOnce({ data: null, error: { code: "40001" } });

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_origin_claimed_rpc_failed",
    });
    expect(deps.ensureLeadClaimed).not.toHaveBeenCalled();
  });

  it("não chama campanha se o RPC de lead reclamar perda de claim", async () => {
    const deps = dependencies();
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.rpc.mockResolvedValueOnce({ data: { status: "not_applicable" }, error: null });
    deps.ensureLeadClaimed.mockResolvedValueOnce({ criado: false, motivo: "erro" });

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_lead_entry_claimed_failed",
    });
    expect(deps.rpc).toHaveBeenCalledTimes(2);
  });

  it("não confirma a entrada se a campanha perder o claim após a origem e o lead", async () => {
    const deps = dependencies();
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.rpc.mockResolvedValueOnce({ data: { status: "not_applicable" }, error: null });
    deps.rpc.mockResolvedValueOnce({ data: null, error: { code: "40001" } });

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_entry_campaign_rpc_failed",
    });
    expect(deps.ensureLeadClaimed).toHaveBeenCalledTimes(1);
  });

  it("encerra no lock de origem se o contato foi marcado pessoal após a leitura inicial", async () => {
    const deps = dependencies();
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.rpc.mockResolvedValueOnce({ data: { status: "personal_contact" }, error: null });

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({ status: "ok" });
    expect(deps.ensureLeadClaimed).not.toHaveBeenCalled();
  });

  it("encerra no early-exit quando o contato está marcado como pessoal", async () => {
    const deps = dependencies();
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.isPersonalContact.mockResolvedValueOnce(true);

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({ status: "ok" });
    expect(deps.isPersonalContact).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      contactId: CONTACT_ID,
    });
    expect(deps.rpc).toHaveBeenCalledTimes(1);
    expect(deps.closeOptOutLeads).not.toHaveBeenCalled();
    expect(deps.deferProspecting).not.toHaveBeenCalled();
  });

  it("não avança quando a leitura da marca pessoal falha", async () => {
    const deps = dependencies();
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.isPersonalContact.mockRejectedValueOnce(new Error("db unavailable"));

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_personal_contact_lookup_failed",
    });
  });

  it("encerra a recusa elegível antes do corte pessoal", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(
      acceptedArchive({ rawBody: body.replace('"text":"oi"', '"text":"não tenho interesse"') }),
    );
    deps.refuseProspecting.mockResolvedValueOnce("aplicada");
    deps.isPersonalContact.mockResolvedValueOnce(true);

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "ok",
    });
    expect(deps.refuseProspecting).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      eventId: EVENT_ID,
      claimToken: CLAIM,
      archiveId: ARCHIVE_ID,
      channelSessionId: SESSION_ID,
      messageId: MESSAGE_ROW_ID,
      contactId: CONTACT_ID,
      conversationId: CONVERSATION_ID,
    });
    expect(deps.isPersonalContact).not.toHaveBeenCalled();
  });

  it("continua pelo pipeline comum quando a recusa está fora da campanha/janela", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(
      acceptedArchive({ rawBody: body.replace('"text":"oi"', '"text":"não tenho interesse"') }),
    );
    deps.isPersonalContact.mockResolvedValueOnce(true);

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({ status: "ok" });
    expect(deps.refuseProspecting).toHaveBeenCalledTimes(1);
    expect(deps.isPersonalContact).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      contactId: CONTACT_ID,
    });
  });

  it("não avança para contato pessoal se a recusa claim-aware falha", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(
      acceptedArchive({ rawBody: body.replace('"text":"oi"', '"text":"não tenho interesse"') }),
    );
    deps.refuseProspecting.mockRejectedValueOnce(new Error("claim_lost"));

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_prospecting_refusal_rpc_failed",
    });
    expect(deps.isPersonalContact).not.toHaveBeenCalled();
  });

  it("fecha updates fora do parser v1 pela RPC fenced de ignore", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(
      acceptedArchive({
        rawBody: JSON.stringify({ update_id: 101, callback_query: { id: "x" } }),
      }),
    );
    deps.rpc.mockResolvedValueOnce({ data: { status: "ignored" }, error: null });
    const handler = createTelegramClaimHandler(deps);

    expect(await handler.handle(event())).toMatchObject({ status: "ok" });
    expect(deps.rpc).toHaveBeenCalledWith("fn_telegram_ignore_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
    });
  });

  it("não reenvia arquivo ignored com payload suportado ao RPC de ingest", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(acceptedArchive({ status: "ignored" }));

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_ignored_archive_update_mismatch",
    });
    expect(deps.rpc).not.toHaveBeenCalled();
  });

  it("bloqueia STOP pela RPC fenced depois de persistir a mensagem", async () => {
    const deps = dependencies();
    const stopBody = body.replace('"text":"oi"', '"text":"quero parar de receber"');
    deps.loadAcceptedArchive.mockResolvedValueOnce(acceptedArchive({ rawBody: stopBody }));
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.rpc.mockResolvedValueOnce({ data: { status: "blocked" }, error: null });
    deps.rpc.mockResolvedValueOnce({ data: { status: "closed", closed_count: 2 }, error: null });

    const result = await createTelegramClaimHandler(deps).handle(event());

    expect(result).toMatchObject({ status: "ok" });
    expect(deps.rpc).toHaveBeenNthCalledWith(2, "fn_telegram_opt_out_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
      p_message_id: MESSAGE_ROW_ID,
      p_contact_id: CONTACT_ID,
    });
    expect(deps.rpc).toHaveBeenNthCalledWith(3, "fn_telegram_opt_out_demands_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
      p_message_id: MESSAGE_ROW_ID,
      p_contact_id: CONTACT_ID,
    });
    expect(deps.closeOptOutLeads).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      eventId: EVENT_ID,
      claimToken: CLAIM,
      archiveId: ARCHIVE_ID,
      channelSessionId: SESSION_ID,
      messageId: MESSAGE_ROW_ID,
      contactId: CONTACT_ID,
      conversationId: CONVERSATION_ID,
    });
  });

  it("encaminha adiamento classificado ao adapter fenced usando o claim atual", async () => {
    const deps = dependencies();
    const deferBody = body.replace(
      '"text":"oi"',
      '"text":"não tenho interesse agora, me chama mês que vem"',
    );
    deps.loadAcceptedArchive.mockResolvedValueOnce(acceptedArchive({ rawBody: deferBody }));
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({ status: "ok" });
    expect(deps.deferProspecting).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      eventId: EVENT_ID,
      claimToken: CLAIM,
      archiveId: ARCHIVE_ID,
      channelSessionId: SESSION_ID,
      messageId: MESSAGE_ROW_ID,
      contactId: CONTACT_ID,
      conversationId: CONVERSATION_ID,
      text: "não tenho interesse agora, me chama mês que vem",
    });
  });

  it("encaminha uma nota possível à RPC fenced de satisfação e termina se capturada", async () => {
    const deps = dependencies();
    const ratingBody = body.replace('"text":"oi"', '"text":"nota: 5"');
    deps.loadAcceptedArchive.mockResolvedValueOnce(acceptedArchive({ rawBody: ratingBody }));
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.rpc.mockResolvedValueOnce({ data: { status: "captured", note: 5 }, error: null });

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({ status: "ok" });
    expect(deps.rpc).toHaveBeenNthCalledWith(2, "fn_telegram_satisfaction_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
      p_message_id: MESSAGE_ROW_ID,
      p_contact_id: CONTACT_ID,
      p_conversation_id: CONVERSATION_ID,
      p_note: 5,
    });
  });

  it("não confirma o evento se a RPC fenced de satisfação falha", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(
      acceptedArchive({ rawBody: body.replace('"text":"oi"', '"text":"4"') }),
    );
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.rpc.mockResolvedValueOnce({ data: null, error: { code: "40001" } });

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_satisfaction_rpc_failed",
    });
  });

  it("não declara sucesso se o claim for perdido antes de fencear o STOP", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(
      acceptedArchive({ rawBody: body.replace('"text":"oi"', '"text":"STOP"') }),
    );
    deps.rpc.mockResolvedValueOnce({
      data: {
        status: "ingested",
        message_id: MESSAGE_ROW_ID,
        contact_id: CONTACT_ID,
        conversation_id: CONVERSATION_ID,
      },
      error: null,
    });
    deps.rpc.mockResolvedValueOnce({ data: null, error: { code: "40001" } });

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_opt_out_rpc_failed",
    });
  });

  it("não declara STOP concluído se a retomada dos negócios falhar", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(
      acceptedArchive({ rawBody: body.replace('"text":"oi"', '"text":"STOP"') }),
    );
    deps.rpc
      .mockResolvedValueOnce({
        data: {
          status: "ingested",
          message_id: MESSAGE_ROW_ID,
          contact_id: CONTACT_ID,
          conversation_id: CONVERSATION_ID,
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: { status: "blocked" }, error: null })
      .mockResolvedValueOnce({ data: { status: "closed" }, error: null });
    deps.closeOptOutLeads.mockRejectedValueOnce(new Error("claim_lost"));

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
    });
  });

  it("retoma o STOP quando o arquivo já foi processado pela claim anterior", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(
      acceptedArchive({
        status: "processed",
        rawBody: body.replace('"text":"oi"', '"text":"STOP"'),
      }),
    );
    deps.rpc
      .mockResolvedValueOnce({
        data: {
          status: "duplicate",
          message_id: MESSAGE_ROW_ID,
          contact_id: CONTACT_ID,
          conversation_id: CONVERSATION_ID,
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: { status: "blocked" }, error: null })
      .mockResolvedValueOnce({ data: { status: "closed", closed_count: 1 }, error: null });
    const handler = createTelegramClaimHandler(deps);

    await expect(handler.handle(event())).resolves.toMatchObject({ status: "ok" });
    expect(deps.rpc).toHaveBeenNthCalledWith(2, "fn_telegram_opt_out_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
      p_message_id: MESSAGE_ROW_ID,
      p_contact_id: CONTACT_ID,
    });
    expect(deps.rpc).toHaveBeenNthCalledWith(3, "fn_telegram_opt_out_demands_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
      p_message_id: MESSAGE_ROW_ID,
      p_contact_id: CONTACT_ID,
    });
  });

  it("não finaliza STOP se o fechamento claim-aware das demandas precisa de retry", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(
      acceptedArchive({ rawBody: body.replace('"text":"oi"', '"text":"STOP"') }),
    );
    deps.rpc
      .mockResolvedValueOnce({
        data: {
          status: "ingested",
          message_id: MESSAGE_ROW_ID,
          contact_id: CONTACT_ID,
          conversation_id: CONVERSATION_ID,
        },
        error: null,
      })
      .mockResolvedValueOnce({ data: { status: "blocked" }, error: null })
      .mockResolvedValueOnce({
        data: { status: "retry", closed_count: 1, stale_count: 1 },
        error: null,
      });

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_opt_out_demands_rpc_failed",
    });
  });

  it("reconhece arquivo ignorado e confirma o mesmo motivo sob a nova claim", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(
      acceptedArchive({
        status: "ignored",
        rawBody: JSON.stringify({ update_id: 102, callback_query: { id: "callback-1" } }),
      }),
    );
    deps.rpc.mockResolvedValueOnce({ data: { status: "ignored" }, error: null });
    const handler = createTelegramClaimHandler(deps);

    await expect(handler.handle(event())).resolves.toMatchObject({ status: "ok" });
    expect(deps.rpc).toHaveBeenCalledWith("fn_telegram_ignore_claimed", {
      p_event_id: EVENT_ID,
      p_claim_token: CLAIM,
      p_organization_id: ORG_ID,
      p_archive_id: ARCHIVE_ID,
      p_channel_session_id: SESSION_ID,
    });
  });

  it("não chama RPC sem claim ou com vínculo inconsistente", async () => {
    for (const input of [event({ claim_token: undefined }), event({ entity_id: SESSION_ID })]) {
      const deps = dependencies();
      const handler = createTelegramClaimHandler(deps);
      expect(await handler.handle(input)).toMatchObject({ status: "error" });
      expect(deps.loadAcceptedArchive).not.toHaveBeenCalled();
      expect(deps.rpc).not.toHaveBeenCalled();
    }
  });

  it("não fecha evento se o arquivo não estiver aceito no escopo esperado", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(null);

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
    });
    expect(deps.rpc).not.toHaveBeenCalled();
  });

  it("não mascara corpo inválido como update ignorado", async () => {
    const deps = dependencies();
    deps.loadAcceptedArchive.mockResolvedValueOnce(acceptedArchive({ rawBody: "{invalid" }));

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_archive_invalid_json",
    });
    expect(deps.rpc).not.toHaveBeenCalled();
  });

  it("não declara sucesso quando a RPC fenced falha", async () => {
    const deps = dependencies();
    deps.rpc.mockResolvedValueOnce({ data: null, error: { code: "40001" } });

    expect(await createTelegramClaimHandler(deps).handle(event())).toMatchObject({
      status: "error",
      detail: "telegram_ingest_rpc_failed",
    });
  });

  it("não está registrado entre os consumidores ativos", () => {
    const handler = createTelegramClaimHandler(dependencies());

    expect(CONSUMIDORES_DOS_CANAIS).not.toContain(handler);
    expect(CONSUMIDORES_DOS_CANAIS.some((consumer) => consumer.key === handler.key)).toBe(false);
  });
});

describe("loader do arquivo Telegram aceito", () => {
  it("escopa a leitura por arquivo, tenant, sessão e estado de aceite", async () => {
    const row = {
      id: ARCHIVE_ID,
      organization_id: ORG_ID,
      channel_session_id: SESSION_ID,
      provider: "telegram",
      status: "received",
      valid_signature: true,
      raw_body: body,
    };
    const query = {
      select: vi.fn(),
      eq: vi.fn(),
      in: vi.fn(),
      maybeSingle: vi.fn().mockResolvedValue({ data: row, error: null }),
    };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    query.in.mockReturnValue(query);
    const admin = { from: vi.fn().mockReturnValue(query) } as unknown as SupabaseClient;

    await expect(
      loadAcceptedTelegramArchive(admin, {
        organizationId: ORG_ID,
        archiveId: ARCHIVE_ID,
        channelSessionId: SESSION_ID,
      }),
    ).resolves.toMatchObject({ rawBody: body, provider: "telegram", status: "received" });

    expect(admin.from).toHaveBeenCalledWith("webhook_events_log");
    expect(query.select).toHaveBeenCalledWith(
      "id, organization_id, channel_session_id, provider, status, valid_signature, raw_body",
    );
    expect(query.eq.mock.calls).toEqual([
      ["id", ARCHIVE_ID],
      ["organization_id", ORG_ID],
      ["channel_session_id", SESSION_ID],
      ["provider", "telegram"],
      ["valid_signature", true],
    ]);
    expect(query.in).toHaveBeenCalledWith("status", ["received", "processed", "ignored"]);
  });

  it("carrega arquivo processado para retomar efeitos após uma claim anterior parcial", async () => {
    const query = {
      select: vi.fn(),
      eq: vi.fn(),
      in: vi.fn(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          id: ARCHIVE_ID,
          organization_id: ORG_ID,
          channel_session_id: SESSION_ID,
          provider: "telegram",
          status: "processed",
          valid_signature: true,
          raw_body: body,
        },
        error: null,
      }),
    };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    query.in.mockReturnValue(query);
    const admin = { from: vi.fn().mockReturnValue(query) } as unknown as SupabaseClient;

    await expect(
      loadAcceptedTelegramArchive(admin, {
        organizationId: ORG_ID,
        archiveId: ARCHIVE_ID,
        channelSessionId: SESSION_ID,
      }),
    ).resolves.toMatchObject({ status: "processed", rawBody: body });
  });

  it("recusa arquivo fora do escopo mesmo se o mock retornar uma linha", async () => {
    const query = {
      select: vi.fn(),
      eq: vi.fn(),
      in: vi.fn(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: {
          id: ARCHIVE_ID,
          organization_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          channel_session_id: SESSION_ID,
          provider: "telegram",
          status: "received",
          valid_signature: true,
          raw_body: body,
        },
        error: null,
      }),
    };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    query.in.mockReturnValue(query);
    const admin = { from: vi.fn().mockReturnValue(query) } as unknown as SupabaseClient;

    await expect(
      loadAcceptedTelegramArchive(admin, {
        organizationId: ORG_ID,
        archiveId: ARCHIVE_ID,
        channelSessionId: SESSION_ID,
      }),
    ).resolves.toBeNull();
  });
});
