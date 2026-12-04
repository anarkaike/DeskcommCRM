import { describe, expect, it } from "vitest";

import type { Db } from "@/lib/db";
import { prepararTarefaDeRetomada } from "@/lib/prospecting/resposta-da-prospeccao";

const ORG = "11111111-1111-4111-8111-111111111111";
const CONTACT = "22222222-2222-4222-8222-222222222222";
const LEAD = "33333333-3333-4333-8333-333333333333";
const OWNER = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-03T12:00:00.000Z");

function db(): Db {
  return {
    query: async () => [],
    queryOne: async <T>(sql: string) => {
      if (sql.includes("with candidatos")) return { user_id: OWNER } as T;
      if (sql.includes("from organizations")) return { locale: "pt-BR" } as T;
      if (sql.includes("from contacts"))
        return { id: CONTACT, name: "Ana Ribeiro", display_name: null } as T;
      return null;
    },
  };
}

describe("prepararTarefaDeRetomada", () => {
  it("reutiliza responsável, título e prazo relativos definidos pelo domínio", async () => {
    const preparada = await prepararTarefaDeRetomada(
      db(),
      {
        organizationId: ORG,
        contactId: CONTACT,
        texto: "Semana que vem, por favor",
        negocio: { id: LEAD, ownerUserId: OWNER },
        atendenteDaConversa: null,
        requestId: "telegram:event",
      },
      NOW,
    );

    expect(preparada).toEqual({
      responsavelId: OWNER,
      leadId: LEAD,
      titulo: expect.stringContaining("Ana Ribeiro"),
      venceEm: "2026-12-10T12:00:00.000Z",
    });
  });

  it("mantém a regra de 30 dias quando o texto não determina uma semana", async () => {
    const preparada = await prepararTarefaDeRetomada(
      db(),
      {
        organizationId: ORG,
        contactId: CONTACT,
        texto: "Me chama mais adiante",
        negocio: null,
        atendenteDaConversa: null,
        requestId: "telegram:event",
      },
      NOW,
    );

    expect(preparada.venceEm).toBe("2027-01-02T12:00:00.000Z");
    expect(preparada.leadId).toBeNull();
  });
});
