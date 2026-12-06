import { describe, expect, it, vi } from "vitest";

import type { DecisaoDaConversa } from "@/lib/ai/elegibilidade/gate";
import type { PreparacaoDoMenu } from "@/lib/atendimento/menu/atender";
import type { MatchReplyTelegramEvaluatedBatch } from "@/lib/followup/telegram-match-reply-loader";
import { DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY } from "@/lib/followup/telegram-response-policy";
import {
  prepararOwnerDaEntradaTelegram,
  type TelegramResponseOwnerPreparationPorts,
} from "@/lib/channels/bot/telegram-response-owner-preparation";

const scope = {
  event_id: "c096aee3-fd3b-42f8-9899-5dd0e12630df",
  claim_token: "1f6b54fd-9d50-49db-89c6-1377b797a317",
  organization_id: "22222222-2222-4222-8222-222222222222",
  archive_id: "92dded33-8518-447a-8d59-2c0a8881bbd7",
  channel_session_id: "4c6fc9a0-5081-4a86-a420-00ca6cae23f9",
  message_id: "50e4220e-7c68-4270-a780-80b4e7222486",
  contact_id: "99999999-9999-4999-8999-999999999999",
  conversation_id: "88888888-8888-4888-8888-888888888888",
};

const aiPermitida: DecisaoDaConversa = {
  permite: true,
  motivo: "gate_aberto",
  bloqueioPorAllowlist: false,
  contatoDaEquipe: false,
};

function followups(): MatchReplyTelegramEvaluatedBatch {
  return {
    allowed_contact_ids: [scope.contact_id],
    enrollments: [],
    candidates: [],
    non_match_reply_enrollment_ids: [],
    inbound: {
      organization_id: scope.organization_id,
      contact_id: scope.contact_id,
      conversation_id: scope.conversation_id,
      channel_session_id: scope.channel_session_id,
      message_id: scope.message_id,
      sent_at: "2026-12-06T12:00:00.000Z",
      text: "Oi",
    },
    evaluations: [],
  } as MatchReplyTelegramEvaluatedBatch;
}

function ports(overrides: Partial<TelegramResponseOwnerPreparationPorts> = {}) {
  return {
    carregarFollowups: vi.fn(async () => followups()),
    prepararMenu: vi.fn(async () => null),
    lerElegibilidade: vi.fn(async () => aiPermitida),
    lerPolitica: vi.fn(async () => DEFAULT_TELEGRAM_FOLLOWUP_RESPONSE_POLICY),
    ...overrides,
  } satisfies TelegramResponseOwnerPreparationPorts;
}

describe("prepararOwnerDaEntradaTelegram", () => {
  it("compõe o owner com snapshots e gates reais já lidos, sem executar efeitos", async () => {
    const dependencies = ports();
    const plan = await prepararOwnerDaEntradaTelegram(
      { scope, terminal_gate: null, now: new Date("2026-12-06T12:00:01.000Z") },
      dependencies,
    );

    expect(plan.owner).toEqual({ kind: "agent_engine" });
    expect(dependencies.carregarFollowups).toHaveBeenCalledWith(
      expect.objectContaining({
        organization_id: scope.organization_id,
        contact_id: scope.contact_id,
      }),
      expect.any(Function),
    );
    expect(dependencies.prepararMenu).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: scope.organization_id,
        messageId: scope.message_id,
        texto: "Oi",
      }),
      expect.any(Date),
    );
  });

  it("falha fechado se a conversa não puder ser encontrada para obter a elegibilidade", async () => {
    const dependencies = ports({ lerElegibilidade: vi.fn(async () => null) });

    await expect(
      prepararOwnerDaEntradaTelegram({ scope, terminal_gate: null, now: new Date() }, dependencies),
    ).rejects.toThrow("telegram_response_owner_eligibility_unavailable");
  });

  it("não transforma falha de leitura do menu em permissão para outro produtor", async () => {
    const dependencies = ports({
      prepararMenu: vi.fn(
        async () =>
          ({
            ok: false,
            resultado: { tratado: false, motivo: "erro_de_leitura" },
          }) as PreparacaoDoMenu,
      ),
    });

    await expect(
      prepararOwnerDaEntradaTelegram({ scope, terminal_gate: null, now: new Date() }, dependencies),
    ).rejects.toThrow("telegram_response_owner_menu_gate_unavailable");
  });

  it("deixa o gate canônico escolher o owner humano quando o menu não é aplicável", async () => {
    const dependencies = ports({
      prepararMenu: vi.fn(
        async () =>
          ({
            ok: false,
            resultado: { tratado: false, motivo: "conversa_com_dono" },
          }) as PreparacaoDoMenu,
      ),
      lerElegibilidade: vi.fn(async () => ({
        permite: false,
        motivo: "conversa_de_humano",
        bloqueioPorAllowlist: false,
        contatoDaEquipe: false,
      })),
    });

    const plan = await prepararOwnerDaEntradaTelegram(
      { scope, terminal_gate: null, now: new Date("2026-12-06T12:00:01.000Z") },
      dependencies,
    );

    expect(plan.owner).toEqual({ kind: "human", reason: "conversation_has_human_owner" });
  });

  it("recusa snapshots de inbound fora do envelope e não lê os outros gates", async () => {
    const mismatched = followups();
    mismatched.inbound = {
      ...mismatched.inbound,
      contact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    };
    const dependencies = ports({ carregarFollowups: vi.fn(async () => mismatched) });

    await expect(
      prepararOwnerDaEntradaTelegram({ scope, terminal_gate: null, now: new Date() }, dependencies),
    ).rejects.toThrow("telegram_response_owner_inbound_scope_invalid");
    expect(dependencies.prepararMenu).not.toHaveBeenCalled();
    expect(dependencies.lerElegibilidade).not.toHaveBeenCalled();
  });
});
