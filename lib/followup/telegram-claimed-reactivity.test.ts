import { describe, expect, it, vi } from "vitest";

import type { EventRow } from "@/lib/event-log/dispatcher";
import {
  applyReactivityEvent,
  type ReactivityAdminClient,
  type TelegramFollowupClaim,
} from "./reactivity";

const IDS = {
  event: "11111111-1111-4111-8111-111111111111",
  token: "22222222-2222-4222-8222-222222222222",
  organization: "33333333-3333-4333-8333-333333333333",
  archive: "44444444-4444-4444-8444-444444444444",
  session: "55555555-5555-4555-8555-555555555555",
  message: "66666666-6666-4666-8666-666666666666",
  contact: "77777777-7777-4777-8777-777777777777",
  conversation: "88888888-8888-4888-8888-888888888888",
  enrollment: "99999999-9999-4999-8999-999999999999",
  node: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};

function claimedInbound(): EventRow {
  return {
    id: IDS.event,
    organization_id: IDS.organization,
    event_type: "message.received",
    entity_kind: "message",
    entity_id: IDS.message,
    payload: {
      telegram_claimed_ingress_event_id: IDS.event,
      webhook_event_id: IDS.archive,
      channel_session_id: IDS.session,
      message_id: IDS.message,
      contact_id: IDS.contact,
      conversation_id: IDS.conversation,
    },
    metadata: {},
    consumed_by: [],
    attempts: 0,
    claim_token: IDS.token,
  };
}

function enrollment() {
  return {
    id: IDS.enrollment,
    status: "active" as const,
    current_node_id: IDS.node,
    revision: 7,
    steps_taken: 2,
    pointer_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    handoff_policy: "pause" as const,
    trigger_config: null,
  };
}

function client(
  apply: (input: {
    claim: TelegramFollowupClaim;
    patch: Record<string, unknown> | null;
  }) => Promise<boolean>,
) {
  const db: Partial<ReactivityAdminClient> = {
    loadContactBlocked: vi.fn(async () => false),
    loadContactPersonal: vi.fn(async () => false),
    loadLiveEnrollmentsForContact: vi.fn(async () => [enrollment()]),
    agoraNoBanco: vi.fn(async () => "2026-12-04T20:00:00.000Z"),
    applyClaimedTelegramStep: vi.fn(async (input) => ({
      applied: await apply({ claim: input.claim, patch: input.patch }),
    })),
    insertEnrollmentEvent: vi.fn(async () => ({ inserted: true })),
    updateEnrollment: vi.fn(async () => undefined),
  };
  return db as ReactivityAdminClient;
}

describe("Telegram follow-up reactivity claim fence", () => {
  it("routes enrollment writes through one claimed RPC with exact Telegram provenance", async () => {
    const write = vi.fn(async () => true);
    const db = client(write);

    const result = await applyReactivityEvent(
      db,
      () => new Date("2026-12-04T20:00:00.000Z"),
      claimedInbound(),
    );

    expect(result).toEqual({ matched: true, reacted: 1 });
    expect(write).toHaveBeenCalledWith({
      claim: {
        event_id: IDS.event,
        claim_token: IDS.token,
        organization_id: IDS.organization,
        archive_id: IDS.archive,
        channel_session_id: IDS.session,
        message_id: IDS.message,
        contact_id: IDS.contact,
        conversation_id: IDS.conversation,
      },
      patch: { next_eval_at: "2026-12-04T20:00:00.000Z" },
    });
    expect(db.insertEnrollmentEvent).not.toHaveBeenCalled();
    expect(db.updateEnrollment).not.toHaveBeenCalled();
  });

  it("treats an already-applied or stale result as a no-op", async () => {
    const write = vi.fn(async () => false);
    const db = client(write);

    const result = await applyReactivityEvent(db, () => new Date(), claimedInbound());

    expect(result).toEqual({ matched: true, reacted: 0 });
    expect(db.insertEnrollmentEvent).not.toHaveBeenCalled();
    expect(db.updateEnrollment).not.toHaveBeenCalled();
  });

  it("moves a stage-change card through the Telegram claim RPC before applying the reply reaction", async () => {
    const db = client(async () => true);
    const fromStage = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const toStage = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    db.loadLiveEnrollmentsForContact = vi.fn(async () => [
      {
        ...enrollment(),
        status: "waiting_reply" as const,
        trigger_config: {
          kind: "stage_change",
          params: { stage_id: fromStage },
          cancel_on_reply: true,
          move_to_stage_on_reply: toStage,
        },
      },
    ]);
    db.moverCardAoResponder = vi.fn(async () => ({ ok: true as const }));

    const result = await applyReactivityEvent(db, () => new Date(), claimedInbound());

    expect(result).toEqual({ matched: true, reacted: 2 });
    expect(db.moverCardAoResponder).toHaveBeenCalledWith({
      organization_id: IDS.organization,
      enrollment_id: IDS.enrollment,
      revision: 7,
      contact_id: IDS.contact,
      etapa_de_origem: fromStage,
      etapa_de_destino: toStage,
      idempotency_key: `reactivity:${IDS.event}:${IDS.enrollment}:move_to_stage`,
      claim: {
        event_id: IDS.event,
        claim_token: IDS.token,
        organization_id: IDS.organization,
        archive_id: IDS.archive,
        channel_session_id: IDS.session,
        message_id: IDS.message,
        contact_id: IDS.contact,
        conversation_id: IDS.conversation,
      },
    });
    expect(db.insertEnrollmentEvent).not.toHaveBeenCalled();
    expect(db.updateEnrollment).not.toHaveBeenCalled();
  });

  it("fails closed before any effect when a claimed stage move has no writer", async () => {
    const db = client(async () => true);
    db.moverCardAoResponder = undefined;
    db.loadLiveEnrollmentsForContact = vi.fn(async () => [
      {
        ...enrollment(),
        trigger_config: {
          kind: "stage_change",
          params: { stage_id: IDS.node },
          move_to_stage_on_reply: IDS.message,
        },
      },
    ]);

    await expect(applyReactivityEvent(db, () => new Date(), claimedInbound())).rejects.toThrow(
      "telegram_followup_stage_move_writer_unavailable",
    );
    expect(db.applyClaimedTelegramStep).not.toHaveBeenCalled();
    expect(db.insertEnrollmentEvent).not.toHaveBeenCalled();
    expect(db.updateEnrollment).not.toHaveBeenCalled();
  });

  it("fails closed when claim provenance is malformed or the fenced writer is unavailable", async () => {
    const db = client(async () => true);
    const malformed = claimedInbound();
    malformed.payload.telegram_claimed_ingress_event_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    await expect(applyReactivityEvent(db, () => new Date(), malformed)).rejects.toThrow(
      "telegram_followup_claim_scope_invalid",
    );

    const invalidMarker = claimedInbound();
    invalidMarker.payload.telegram_claimed_ingress_event_id = "not-a-uuid";
    await expect(applyReactivityEvent(db, () => new Date(), invalidMarker)).rejects.toThrow(
      "telegram_followup_claim_scope_invalid",
    );

    const missingWriter = client(async () => true);
    missingWriter.applyClaimedTelegramStep = undefined;
    await expect(
      applyReactivityEvent(missingWriter, () => new Date(), claimedInbound()),
    ).rejects.toThrow("telegram_followup_claimed_writer_unavailable");
    expect(missingWriter.insertEnrollmentEvent).not.toHaveBeenCalled();
    expect(missingWriter.updateEnrollment).not.toHaveBeenCalled();
  });

  it("fails closed before recording a stage move when the enrollment revision is missing", async () => {
    const db = client(async () => true);
    const mover = vi.fn(async () => ({ ok: true as const }));
    db.moverCardAoResponder = mover;
    db.loadLiveEnrollmentsForContact = vi.fn(async () => [
      {
        ...enrollment(),
        status: "active" as const,
        revision: undefined,
        trigger_config: {
          kind: "stage_change",
          params: { stage_id: IDS.node },
          move_to_stage_on_reply: IDS.message,
        },
      },
    ]);

    await expect(applyReactivityEvent(db, () => new Date(), claimedInbound())).rejects.toThrow(
      "followup_enrollment_revision_unavailable",
    );
    expect(mover).not.toHaveBeenCalled();
    expect(db.applyClaimedTelegramStep).not.toHaveBeenCalled();
    expect(db.insertEnrollmentEvent).not.toHaveBeenCalled();
  });
});
