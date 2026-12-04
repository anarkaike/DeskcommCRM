/** A aba Telegram precisa ser alcançável pela URL e visível no frontend autenticado. */
import fs from "node:fs";
import path from "node:path";

import { expect, test } from "./helpers/test";
import { lerCreds, loginComoAdmin } from "./helpers/login-admin";

test.describe.configure({ timeout: 180_000 });

type Binding = { surface: string; capabilities: string[] };
type Bot = {
  id: string;
  channel_session_id: string | null;
  telegram_bot_id: string;
  bot_username: string;
  display_name: string;
  token_last4: string;
  status: "active";
  created_at: string;
  bindings: Binding[];
};

function bot(id: string, displayName: string): Bot {
  return {
    id,
    channel_session_id: null,
    telegram_bot_id: `e2e-${id}`,
    bot_username: `${id}_bot`,
    display_name: displayName,
    token_last4: "1234",
    status: "active",
    created_at: "2026-12-01T12:00:00.000Z",
    bindings: [{ surface: "inbox", capabilities: ["receive_messages", "human_replies"] }],
  };
}

test("Conexões abre a aba Telegram e mostra o cadastro de bots", async ({ page }) => {
  await loginComoAdmin(page, lerCreds(), { permitirReseed: false });
  await page.goto("/app/connections?aba=telegram");

  const aba = page.getByRole("tab", { name: "Telegram" });
  await expect(aba).toHaveAttribute("data-state", "active");
  await expect(page.getByTestId("telegram-connections")).toBeVisible();
  await expect(page.getByLabel("Nome para identificar o bot")).toBeVisible();
  await expect(page.getByLabel("Token do bot")).toBeVisible();

  const evidencia = path.join(process.cwd(), "evidence", "telegram", "conexoes-aba.png");
  fs.mkdirSync(path.dirname(evidencia), { recursive: true });
  await page.screenshot({ path: evidencia, fullPage: true });
});

test("a edição multibot mantém os usos isolados e bloqueia fechamento durante o salvamento", async ({
  page,
}) => {
  // A rota simulada limita este E2E à UI real. Persistência/RLS é coberta pelo
  // invariant PostgreSQL; aqui dois bots provam que a tela não cruza bindings.
  let bots = [bot("telegram-e2e-a", "Bot E2E A"), bot("telegram-e2e-b", "Bot E2E B")];
  const payloads: Array<{ connection_id: string; bindings: Binding[] }> = [];
  let liberarSalvamento!: () => void;
  let iniciadoSalvamento: (() => void) | undefined;
  const salvamentoPendente = new Promise<void>((resolve) => {
    liberarSalvamento = resolve;
  });
  const salvamentoIniciado = new Promise<void>((resolve) => {
    iniciadoSalvamento = resolve;
  });

  await page.route("**/api/v1/channels/telegram", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      await route.fulfill({ json: { data: { bots } } });
      return;
    }
    if (request.method() === "PATCH") {
      const payload = request.postDataJSON() as { connection_id: string; bindings: Binding[] };
      payloads.push(payload);
      iniciadoSalvamento?.();
      await salvamentoPendente;
      bots = bots.map((item) =>
        item.id === payload.connection_id ? { ...item, bindings: payload.bindings } : item,
      );
      await route.fulfill({ json: { data: {} } });
      return;
    }
    await route.fallback();
  });

  try {
    await loginComoAdmin(page, lerCreds(), { permitirReseed: false });
    await page.goto("/app/connections?aba=telegram");
    await expect(page.getByText("Bot E2E A")).toBeVisible();
    await expect(page.getByText("Bot E2E B")).toBeVisible();

    const configurarSegundoBot = () =>
      page.getByRole("button", { name: "Configurações do bot" }).nth(1);
    await configurarSegundoBot().click();
    const dialog = page.getByRole("dialog", { name: "Configurações do bot · Bot E2E B" });
    await expect(dialog).toBeVisible();

    await dialog.getByRole("checkbox", { name: /Avisos de casos/ }).check();
    await dialog.getByRole("checkbox", { name: /Casos humanos/ }).check();
    await dialog.getByRole("checkbox", { name: /Responder casos/ }).check();
    const salvar = dialog.getByRole("button", { name: "Salvar configurações" });
    await salvar.click();
    await salvamentoIniciado;

    await expect(salvar).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Cancelar" })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Fechar" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    expect(payloads).toEqual([
      {
        connection_id: "telegram-e2e-b",
        bindings: [
          { surface: "inbox", capabilities: ["receive_messages", "human_replies"] },
          { surface: "team_alerts", capabilities: ["send_alerts"] },
          { surface: "human_cases", capabilities: ["read_cases", "reply_to_cases"] },
        ],
      },
    ]);

    await liberarSalvamento();
    await expect(dialog).toBeHidden();
    await page.reload();
    await expect(page.getByText("Bot E2E B")).toBeVisible();
    await configurarSegundoBot().click();
    const recarregado = page.getByRole("dialog", { name: "Configurações do bot · Bot E2E B" });
    await expect(recarregado.getByRole("checkbox", { name: /Avisos de casos/ })).toBeChecked();
    await expect(recarregado.getByRole("checkbox", { name: /Casos humanos/ })).toBeChecked();
    await expect(recarregado.getByRole("checkbox", { name: /Responder casos/ })).toBeChecked();
    await expect(recarregado.getByRole("checkbox", { name: /Atendimento na Inbox/ })).toBeChecked();
    await expect(page.getByRole("button", { name: "Configurações do bot" }).nth(0)).toBeVisible();
    await expect(recarregado).toContainText("Bot E2E B");
  } finally {
    liberarSalvamento();
  }
});
