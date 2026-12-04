import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  moduloLigado: vi.fn(),
}));

vi.mock("@/lib/instalacao/modulos", () => ({ moduloLigado: mocks.moduloLigado }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ admin: true }) }));

import { telegramModuleDisabledResponse } from "./module-guard";

beforeEach(() => vi.clearAllMocks());

it("permite o gerenciamento quando o módulo oficial está ligado", async () => {
  mocks.moduloLigado.mockResolvedValue(true);

  await expect(telegramModuleDisabledResponse("req-on")).resolves.toBeNull();
  expect(mocks.moduloLigado).toHaveBeenCalledWith({ admin: true }, "canal_bot");
});

it("oculta o gerenciamento com 404 quando o módulo está desligado", async () => {
  mocks.moduloLigado.mockResolvedValue(false);

  const response = await telegramModuleDisabledResponse("req-off");

  expect(response?.status).toBe(404);
  await expect(response?.json()).resolves.toMatchObject({ error: { code: "not_found" } });
  expect(response?.headers.get("X-Request-Id")).toBe("req-off");
});
