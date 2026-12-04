import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("@/lib/auth/require-role", () => ({
  requireRole: async () => ({
    ok: true,
    user: { id: "actor-test" },
    org: { orgId: "org-test" },
  }),
}));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: async () => null }));
vi.mock("@/lib/channels/telegram/module-guard", () => ({
  telegramModuleDisabledResponse: async () => null,
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: "test-auth-db" }) }));
vi.mock("@/lib/channels/telegram/connection-admin", () => ({
  createTelegramBotConnection: h.create,
  legacyTelegramStatusFromSession: () => "draft",
  saveTelegramBotBindings: vi.fn(),
}));

import { POST } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  h.create.mockResolvedValue({
    ok: false,
    reason: "credential_validation_unavailable",
    detail: "telegram_network_error_TIMEOUT",
  });
});

it("retorna indisponibilidade temporária e diagnóstico seguro sem persistir um bot", async () => {
  const response = await POST(
    new NextRequest("http://localhost/api/v1/channels/telegram", {
      method: "POST",
      body: JSON.stringify({
        display_name: "Teste local",
        token: "123456789:synthetic-token-for-unit-test",
      }),
    }),
  );
  const body = (await response.json()) as {
    error: { code: string; details: { code: string } };
  };

  expect(response.status).toBe(503);
  expect(body.error.code).toBe("telegram_validation_unavailable");
  expect(body.error.details.code).toBe("telegram_network_error_TIMEOUT");
  expect(JSON.stringify(body)).not.toContain("synthetic-token-for-unit-test");
  expect(h.create).toHaveBeenCalledWith(
    {},
    expect.objectContaining({ organizationId: "org-test", actorUserId: "actor-test" }),
  );
});

it("mantém 401 do Telegram como credencial rejeitada, sem confundir com indisponibilidade", async () => {
  h.create.mockResolvedValue({
    ok: false,
    reason: "invalid_credentials",
    detail: "telegram_token_rejected",
  });

  const response = await POST(
    new NextRequest("http://localhost/api/v1/channels/telegram", {
      method: "POST",
      body: JSON.stringify({
        display_name: "Teste local",
        token: "123456789:synthetic-token-for-unit-test",
      }),
    }),
  );
  const body = (await response.json()) as { error: { code: string } };

  expect(response.status).toBe(422);
  expect(body.error.code).toBe("invalid_credentials");
});

it("retorna restauração sem expor credenciais nem auditar como nova conexão", async () => {
  h.create.mockResolvedValue({
    ok: true,
    bot: {
      id: "session-restored",
      telegram_bot_id: "123456789",
      bot_username: "bot_teste",
      display_name: "Bot existente",
      token_encrypted: "ciphertext-secret-must-not-leak",
      token_last4: "test",
      status: "configured",
      created_at: "2026-11-30T12:00:00.000Z",
      restored: true,
    },
  });

  const response = await POST(
    new NextRequest("http://localhost/api/v1/channels/telegram", {
      method: "POST",
      body: JSON.stringify({
        display_name: "Bot existente",
        token: "123456789:synthetic-token-for-unit-test",
      }),
    }),
  );
  const body = (await response.json()) as { data: { bot: Record<string, unknown> } };

  expect(response.status).toBe(201);
  expect(body.data.bot).toMatchObject({
    id: "session-restored",
    restored: true,
    status: "configured",
  });
  expect(body.data.bot).not.toHaveProperty("token_encrypted");
  // The last four characters are the intentionally exposed credential hint;
  // the encrypted token itself must never cross this route.
  expect(body.data.bot).toHaveProperty("token_last4", "test");
  expect(JSON.stringify(body)).not.toContain("ciphertext-secret-must-not-leak");
});
