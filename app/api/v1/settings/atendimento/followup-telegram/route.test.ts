import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { audit } from "@/lib/audit";
import { createAdminClient } from "@/lib/supabase/admin";

vi.mock("@/lib/auth/require-role", () => ({ requireRole: vi.fn() }));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));

const ORG_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "11111111-1111-4111-8111-111111111111";

function autenticar(role: "admin" | "manager" | "negado" = "admin") {
  vi.mocked(requireRole).mockResolvedValue(
    role === "negado"
      ? ({ ok: false, response: new Response(null, { status: 403 }) } as never)
      : ({
          ok: true,
          user: { id: USER_ID, idioma: "pt-BR" },
          org: { orgId: ORG_ID },
        } as never),
  );
}

function banco(settings: unknown = {}) {
  const rpc = vi.fn(async () => ({
    data: { policy: "one_at_a_time", version: 2 },
    error: null,
  }));
  const client = {
    from: () => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: { settings }, error: null }) }),
      }),
    }),
    rpc,
  };
  vi.mocked(createAdminClient).mockReturnValue(client as never);
  return { rpc };
}

async function get() {
  const { GET } = await import("./route");
  const response = await GET();
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function patch(body: unknown) {
  const { PATCH } = await import("./route");
  const response = await PATCH(
    new NextRequest("http://localhost/api/v1/settings/atendimento/followup-telegram", {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

beforeEach(() => vi.clearAllMocks());

describe("GET /api/v1/settings/atendimento/followup-telegram", () => {
  it("devolve esclarecer ambiguidades como padrão", async () => {
    autenticar("manager");
    banco({ routing: { mode: "manual" } });
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.body.data.followup_reply).toEqual({
      policy: "clarify_ambiguous",
      version: 1,
    });
  });
});

describe("PATCH /api/v1/settings/atendimento/followup-telegram", () => {
  it("salva somente por RPC atômica e audita a versão resultante", async () => {
    autenticar("admin");
    const db = banco();
    const response = await patch({ policy: "one_at_a_time" });
    expect(response.status).toBe(200);
    expect(response.body.data.followup_reply).toEqual({ policy: "one_at_a_time", version: 2 });
    expect(db.rpc).toHaveBeenCalledWith("fn_definir_politica_followup_telegram", {
      p_org: ORG_ID,
      p_policy: "one_at_a_time",
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "settings.telegram_followup_response_policy_changed",
        metadata: { policy: "one_at_a_time", version: 2 },
      }),
    );
  });

  it("rejeita política inválida antes de chamar o banco", async () => {
    autenticar("admin");
    const db = banco();
    expect((await patch({ policy: "skip_everything" })).status).toBe(422);
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("respeita o gate administrativo e a proteção de impersonação", async () => {
    autenticar("negado");
    const db = banco();
    expect((await patch({ policy: "all_recognized" })).status).toBe(403);
    expect(db.rpc).not.toHaveBeenCalled();
    vi.mocked(requireSupportWrite).mockResolvedValueOnce(new Response(null, { status: 403 }));
    autenticar("admin");
    expect((await patch({ policy: "all_recognized" })).status).toBe(403);
    expect(db.rpc).not.toHaveBeenCalled();
  });
});
