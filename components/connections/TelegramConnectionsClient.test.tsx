import { beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { ApiError } from "@/lib/api/types";
import { traduzir } from "@/lib/i18n/dicionario";

import { TelegramConnectionsClient } from "./TelegramConnectionsClient";

const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  pacingItems: [] as Array<{ channel_session: { id: string } }>,
  t: (value: string) => value,
}));
vi.mock("@/lib/api/client", () => ({ apiClient: h }));
vi.mock("@/hooks/i18n/useT", () => ({ useT: () => h.t }));
vi.mock("@/hooks/channels/usePacingKnobs", () => ({
  usePacingKnobs: () => ({ data: { items: h.pacingItems } }),
}));
vi.mock("@/components/connections/TelegramOperatorLinks", () => ({
  TelegramOperatorLinks: ({ botName }: { botName: string }) => <div>Operadores · {botName}</div>,
}));
vi.mock("@/components/connections/TelegramGroupsSheet", () => ({
  TelegramGroupsSheet: () => null,
}));
vi.mock("@/components/connections/ChannelAiAccess", () => ({
  ChannelAiAccess: ({ channelId, phoneTesting }: { channelId: string; phoneTesting: boolean }) => (
    <div>
      Acesso IA · {channelId} · phoneTesting={String(phoneTesting)}
    </div>
  ),
}));
vi.mock("@/components/connections/AntiBanSheet", () => ({
  AntiBanSheet: ({ item }: { item: { channel_session: { id: string } } | null }) =>
    item ? <div role="dialog">Proteção da sessão {item.channel_session.id}</div> : null,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: h.toastWarning, error: h.toastError },
}));

const bot = (
  id: string,
  display_name: string,
  status: "draft" | "configured" | "active" | "paused" | "disconnected" | "error",
) => ({
  id,
  channel_session_id: null,
  telegram_bot_id: `telegram-${id}`,
  bot_username: `${id}_bot`,
  display_name,
  token_last4: "1234",
  status,
  created_at: "2026-11-29T12:00:00.000Z",
  bindings: [],
});

beforeEach(() => {
  cleanup();
  h.get.mockReset();
  h.post.mockReset();
  h.patch.mockReset();
  h.toastError.mockReset();
  h.toastWarning.mockReset();
  h.pacingItems = [];
  h.t = (value: string) => value;
});

it("anuncia o carregamento da lista e encerra o estado ocupado", async () => {
  let resolveLoad!: (value: { data: { bots: ReturnType<typeof bot>[] } }) => void;
  h.get.mockReturnValue(
    new Promise((resolve) => {
      resolveLoad = resolve;
    }),
  );

  render(<TelegramConnectionsClient />);

  expect(screen.getByRole("status")).toHaveTextContent("Carregando conexões…");
  expect(screen.getByRole("status").closest("[aria-busy]")).toHaveAttribute("aria-busy", "true");

  await act(async () => resolveLoad({ data: { bots: [] } }));

  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.getByText("Nenhum bot cadastrado")).toBeInTheDocument();
  expect(screen.getByText("Nenhum bot cadastrado").closest("[aria-busy]")).toHaveAttribute(
    "aria-busy",
    "false",
  );
});

it("renderiza rótulos Telegram em espanhol pelo dicionário", async () => {
  h.t = (texto) => traduzir(texto, "es");
  h.get.mockResolvedValue({ data: { bots: [] } });

  render(<TelegramConnectionsClient />);

  expect(await screen.findByText("No hay bots registrados")).toBeInTheDocument();
  expect(screen.getByText("Bots de Telegram de esta organización")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Actualizar" })).toBeInTheDocument();
});

it("mostra o diagnóstico da falha da lista e permite tentar novamente", async () => {
  let resolveRetry!: (value: { data: { bots: ReturnType<typeof bot>[] } }) => void;
  const retryResponse = new Promise<{ data: { bots: ReturnType<typeof bot>[] } }>((resolve) => {
    resolveRetry = resolve;
  });
  h.get
    .mockRejectedValueOnce(
      new ApiError(
        503,
        "telegram_service_unavailable",
        undefined,
        "req-telegram-503",
        "Serviço indisponível",
      ),
    )
    .mockReturnValueOnce(retryResponse);

  render(<TelegramConnectionsClient />);

  const alerta = await screen.findByRole("alert");
  expect(alerta).toHaveTextContent("Serviço indisponível");
  expect(alerta).toHaveTextContent("HTTP 503; telegram_service_unavailable; ID: req-telegram-503");
  expect(screen.queryByText("Nenhum bot cadastrado")).not.toBeInTheDocument();
  expect(alerta.closest("[aria-busy]")).toHaveAttribute("aria-busy", "false");

  fireEvent.click(screen.getByRole("button", { name: "Tentar novamente" }));

  const retry = within(screen.getByRole("alert")).getByRole("button", { name: "Atualizando…" });
  expect(retry).toBeDisabled();
  expect(screen.getByRole("alert").closest("[aria-busy]")).toHaveAttribute("aria-busy", "true");

  await act(async () => resolveRetry({ data: { bots: [] } }));

  await waitFor(() => expect(screen.getByText("Nenhum bot cadastrado")).toBeInTheDocument());
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(h.get).toHaveBeenCalledTimes(2);
});

it("mantém dois bots independentes e direciona a ação ao bot selecionado", async () => {
  h.get.mockResolvedValue({
    data: { bots: [bot("bot-a", "Atendimento", "active"), bot("bot-b", "Vendas", "configured")] },
  });
  h.patch.mockResolvedValue({ data: {} });

  render(<TelegramConnectionsClient />);

  expect(await screen.findByText("Atendimento")).toBeInTheDocument();
  expect(screen.getByText("Vendas")).toBeInTheDocument();
  expect(document.body.textContent).toContain("@bot-a_bot");
  expect(document.body.textContent).toContain("@bot-b_bot");

  fireEvent.click(screen.getAllByRole("button", { name: "Ativar" })[0]!);
  await waitFor(() =>
    expect(h.patch).toHaveBeenCalledWith("/api/v1/channels/telegram", {
      action: "activate",
      connection_id: "bot-b",
    }),
  );
});

it("expõe ações de pausa, reativação, desconexão e exclusão para o bot correto", async () => {
  h.get.mockResolvedValue({
    data: {
      bots: [
        bot("bot-active", "Atendimento", "active"),
        bot("bot-paused", "Vendas", "paused"),
        bot("bot-disconnected", "Suporte", "disconnected"),
      ],
    },
  });
  h.patch.mockImplementation(async (_path: string, body: { action: string }) => ({
    data:
      body.action === "delete"
        ? { webhook_removed: false, warning_code: "telegram_delete_webhook_failed" }
        : {},
  }));
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );

  render(<TelegramConnectionsClient />);
  await screen.findByText("Atendimento");

  fireEvent.click(screen.getByRole("button", { name: "Pausar" }));
  await waitFor(() =>
    expect(h.patch).toHaveBeenNthCalledWith(1, "/api/v1/channels/telegram", {
      action: "pause",
      connection_id: "bot-active",
    }),
  );
  fireEvent.click(screen.getAllByRole("button", { name: "Reativar" })[0]!);
  await waitFor(() =>
    expect(h.patch).toHaveBeenNthCalledWith(2, "/api/v1/channels/telegram", {
      action: "reactivate",
      connection_id: "bot-paused",
    }),
  );
  fireEvent.click(screen.getAllByRole("button", { name: "Desconectar" })[0]!);
  await waitFor(() =>
    expect(h.patch).toHaveBeenNthCalledWith(3, "/api/v1/channels/telegram", {
      action: "disconnect",
      connection_id: "bot-active",
    }),
  );
  fireEvent.click(screen.getAllByRole("button", { name: "Excluir" })[0]!);
  await waitFor(() =>
    expect(h.patch).toHaveBeenNthCalledWith(4, "/api/v1/channels/telegram", {
      action: "delete",
      connection_id: "bot-active",
    }),
  );
  await waitFor(() =>
    expect(h.toastWarning).toHaveBeenCalledWith(
      "Bot arquivado, mas o Telegram pode ainda apontar para o webhook.",
      { description: "telegram_delete_webhook_failed" },
    ),
  );

  vi.unstubAllGlobals();
});

it("abre a proteção de envio da sessão vinculada ao bot", async () => {
  h.pacingItems = [{ channel_session: { id: "session-a" } }];
  h.get.mockResolvedValue({
    data: { bots: [{ ...bot("bot-a", "Atendimento", "active"), channel_session_id: "session-a" }] },
  });

  render(<TelegramConnectionsClient />);
  await screen.findByText("Atendimento");
  fireEvent.click(screen.getByRole("button", { name: "Proteção de envio" }));

  expect(await screen.findByRole("dialog")).toHaveTextContent("Proteção da sessão session-a");
});

it("oferece acesso de IA compartilhado na sessão do bot ativo", async () => {
  h.get.mockResolvedValue({
    data: {
      bots: [{ ...bot("bot-a", "Atendimento", "active"), channel_session_id: "session-a" }],
    },
  });

  render(<TelegramConnectionsClient />);

  expect(await screen.findByText("Acesso IA · session-a · phoneTesting=false")).toBeInTheDocument();
});

it("verifica a saúde do webhook pelo bot correto e mostra filas sem expor a URL secreta", async () => {
  h.get
    .mockResolvedValueOnce({ data: { bots: [bot("bot-a", "Atendimento", "active")] } })
    .mockResolvedValueOnce({
      data: {
        health: "healthy",
        pending_update_count: 2,
        app_pending_update_count: 3,
        webhook_target_host: "crm.example.test",
        allowed_updates: ["message", "callback_query"],
        missing_webhook_updates: [],
        webhook_delivery_error_code: null,
        last_error_at: null,
        webhook_url: "https://crm.example.test/api/v1/webhooks/channel/private-secret-path",
      },
    });

  render(<TelegramConnectionsClient />);
  await screen.findByText("Atendimento");
  fireEvent.click(screen.getByRole("button", { name: "Verificar webhook" }));

  const status = await screen.findByRole("status");
  expect(h.get).toHaveBeenLastCalledWith("/api/v1/channels/telegram/bot-a/health");
  expect(status).toHaveTextContent("Webhook confirmado");
  expect(status).toHaveTextContent("Telegram: 2 updates pendentes");
  expect(status).toHaveTextContent("CRM: 3 na fila");
  expect(status).toHaveTextContent("crm.example.test");
  expect(status).toHaveTextContent("message, callback_query");
  expect(status).not.toHaveTextContent("private-secret-path");
});

it("mostra diagnóstico de health degradado sem detalhar a URL secreta", async () => {
  h.get
    .mockResolvedValueOnce({ data: { bots: [bot("bot-a", "Atendimento", "active")] } })
    .mockResolvedValueOnce({
      data: {
        health: "degraded",
        pending_update_count: 7,
        app_pending_update_count: 4,
        webhook_target_host: "crm.example.test",
        allowed_updates: ["message"],
        missing_webhook_updates: ["callback_query", "chat_member"],
        webhook_delivery_error_code: "timeout",
        last_error_at: "2026-11-30T12:00:00.000Z",
        webhook_url: "https://crm.example.test/api/v1/webhooks/channel/private-secret-path",
      },
    });

  render(<TelegramConnectionsClient />);
  await screen.findByText("Atendimento");
  fireEvent.click(screen.getByRole("button", { name: "Verificar webhook" }));

  const status = await screen.findByRole("status");
  expect(status).toHaveTextContent("Webhook com problema");
  expect(status).toHaveTextContent("callback_query, chat_member");
  expect(status).toHaveTextContent("timeout");
  expect(status).not.toHaveTextContent("private-secret-path");
});

it("não deixa a lista inicial atrasada apagar o bot recém-cadastrado", async () => {
  let resolveInitialList!: (value: { data: { bots: ReturnType<typeof bot>[] } }) => void;
  const initialList = new Promise<{ data: { bots: ReturnType<typeof bot>[] } }>((resolve) => {
    resolveInitialList = resolve;
  });
  h.get.mockReturnValue(initialList);
  h.post.mockResolvedValue({
    data: {
      bot: {
        ...bot("bot-new", "Operações", "configured"),
        channel_session_id: "session-new",
      },
    },
  });

  render(<TelegramConnectionsClient />);

  const name = await screen.findByLabelText("Nome para identificar o bot");
  const token = screen.getByLabelText("Token do bot");
  expect(token).toHaveAttribute("type", "password");
  fireEvent.change(name, { target: { value: "Operações" } });
  fireEvent.change(token, { target: { value: "123:synthetic-test-token" } });
  fireEvent.click(screen.getByRole("button", { name: "Validar e adicionar bot" }));

  await waitFor(() =>
    expect(h.post).toHaveBeenCalledWith("/api/v1/channels/telegram", {
      display_name: "Operações",
      token: "123:synthetic-test-token",
    }),
  );
  expect(token).toHaveValue("");
  expect(screen.getByRole("dialog")).toHaveTextContent("Configurações do bot · Operações");
  expect(screen.getByRole("checkbox", { name: /Respostas automáticas de IA/ })).not.toBeChecked();

  // Reproduz a ordem em que o POST termina antes do GET iniciado no mount.
  resolveInitialList({ data: { bots: [] } });
  fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
  const card = await screen.findByRole("article");
  expect(card).toHaveTextContent("Operações");
  expect(card).toHaveTextContent("Configurado");
});

it("ignora erro de uma leitura antiga depois do cadastro", async () => {
  let rejectInitialList!: (reason: Error) => void;
  const initialList = new Promise<{ data: { bots: ReturnType<typeof bot>[] } }>((_, reject) => {
    rejectInitialList = reject;
  });
  h.get.mockReturnValue(initialList);
  h.post.mockResolvedValue({
    data: {
      bot: { ...bot("bot-new", "Operações", "configured"), channel_session_id: "session-new" },
    },
  });

  render(<TelegramConnectionsClient />);
  fireEvent.change(screen.getByLabelText("Nome para identificar o bot"), {
    target: { value: "Operações" },
  });
  fireEvent.change(screen.getByLabelText("Token do bot"), {
    target: { value: "123:synthetic-test-token" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Validar e adicionar bot" }));
  expect(await screen.findByRole("dialog")).toHaveTextContent("Configurações do bot · Operações");

  await act(async () => {
    rejectInitialList(new Error("obsolete list failure"));
    await initialList.catch(() => undefined);
  });

  expect(h.toastError).not.toHaveBeenCalled();
});

it("recarrega a sessão restaurada e preserva as permissões no card de configuração", async () => {
  h.get.mockResolvedValueOnce({ data: { bots: [] } }).mockResolvedValueOnce({
    data: {
      bots: [
        {
          ...bot("bot-old", "Atendimento antigo", "configured"),
          channel_session_id: "session-old",
          bindings: [
            { surface: "inbox", capabilities: ["receive_messages", "human_replies"] },
            { surface: "human_cases", capabilities: ["read_cases"] },
          ],
        },
      ],
    },
  });
  h.post.mockResolvedValue({
    data: {
      bot: {
        ...bot("session-old", "Atendimento antigo", "configured"),
        channel_session_id: "session-old",
        restored: true,
      },
    },
  });

  render(<TelegramConnectionsClient />);
  fireEvent.change(await screen.findByLabelText("Nome para identificar o bot"), {
    target: { value: "Atendimento antigo" },
  });
  fireEvent.change(screen.getByLabelText("Token do bot"), {
    target: { value: "123:synthetic-test-token" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Validar e adicionar bot" }));

  const card = await screen.findByRole("article");
  expect(card).toHaveTextContent("Atendimento antigo");
  expect(card).toHaveTextContent("Configurado");
  expect(h.get).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole("button", { name: "Configurações do bot" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent("Configurações do bot · Atendimento antigo");
  const checkedCapability = (name: RegExp) =>
    within(dialog).getByText(name).closest("label")?.querySelector("input[type=checkbox]");
  expect(checkedCapability(/^Receber mensagens$/)).toBeChecked();
  expect(checkedCapability(/^Respostas humanas$/)).toBeChecked();
  expect(checkedCapability(/^Consultar casos$/)).toBeChecked();
  expect(checkedCapability(/^Respostas automáticas de IA$/)).not.toBeChecked();
});

it("salva somente as capacidades escolhidas para o bot aberto", async () => {
  h.get.mockResolvedValue({
    data: {
      bots: [
        {
          ...bot("bot-a", "Atendimento", "active"),
          bindings: [{ surface: "inbox", capabilities: ["receive_messages", "human_replies"] }],
        },
      ],
    },
  });
  h.patch.mockResolvedValue({ data: {} });

  render(<TelegramConnectionsClient />);
  await screen.findByText("Atendimento");
  fireEvent.click(screen.getByRole("button", { name: "Configurações do bot" }));

  await screen.findByRole("dialog");
  fireEvent.click(screen.getByRole("checkbox", { name: /Respostas automáticas de IA/ }));
  fireEvent.click(screen.getByRole("button", { name: "Salvar configurações" }));

  await waitFor(() =>
    expect(h.patch).toHaveBeenCalledWith("/api/v1/channels/telegram", {
      connection_id: "bot-a",
      bindings: [
        {
          surface: "inbox",
          capabilities: ["receive_messages", "human_replies", "ai_replies"],
        },
      ],
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it("configura Inbox, avisos e casos como finalidades independentes do mesmo bot", async () => {
  h.get.mockResolvedValue({
    data: {
      bots: [
        {
          ...bot("bot-finalidades", "Atendimento", "active"),
          bindings: [{ surface: "inbox", capabilities: ["receive_messages", "human_replies"] }],
        },
      ],
    },
  });
  h.patch.mockResolvedValue({ data: {} });

  render(<TelegramConnectionsClient />);
  await screen.findByText("Atendimento");
  fireEvent.click(screen.getByRole("button", { name: "Configurações do bot" }));

  const dialog = await screen.findByRole("dialog", {
    name: "Configurações do bot · Atendimento",
  });
  const label = (name: RegExp) => within(dialog).getByText(name).closest("label");
  const checkbox = (name: RegExp) =>
    label(name)?.querySelector<HTMLInputElement>("input[type=checkbox]");

  expect(
    within(dialog).getByRole("checkbox", {
      name: /Receber mensagensAbrir conversas recebidas no CRM/,
    }),
  ).toBeChecked();
  expect(
    within(dialog).getByRole("checkbox", {
      name: /Respostas humanasPermitir que atendentes respondam/,
    }),
  ).toBeChecked();
  expect(checkbox(/^Receber mensagens$/)).toBeChecked();
  expect(checkbox(/^Respostas humanas$/)).toBeChecked();
  expect(within(dialog).queryByText(/^Enviar avisos de casos$/)).not.toBeInTheDocument();
  expect(within(dialog).queryByText(/^Consultar casos$/)).not.toBeInTheDocument();

  fireEvent.click(label(/^Avisos de casos$/)!);
  fireEvent.click(label(/^Casos humanos$/)!);
  expect(checkbox(/^Enviar avisos de casos$/)).toBeChecked();
  expect(checkbox(/^Consultar casos$/)).toBeChecked();
  expect(checkbox(/^Responder casos$/)).not.toBeChecked();

  fireEvent.click(checkbox(/^Responder casos$/));
  fireEvent.click(screen.getByRole("button", { name: "Salvar configurações" }));

  await waitFor(() =>
    expect(h.patch).toHaveBeenCalledWith("/api/v1/channels/telegram", {
      connection_id: "bot-finalidades",
      bindings: [
        { surface: "inbox", capabilities: ["receive_messages", "human_replies"] },
        { surface: "team_alerts", capabilities: ["send_alerts"] },
        { surface: "human_cases", capabilities: ["read_cases", "reply_to_cases"] },
      ],
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it("bloqueia alterações repetidas enquanto salva as finalidades do bot", async () => {
  let resolveSave!: (value: { data: Record<string, never> }) => void;
  const pendingSave = new Promise<{ data: Record<string, never> }>((resolve) => {
    resolveSave = resolve;
  });
  h.get.mockResolvedValue({ data: { bots: [bot("bot-busy", "Atendimento", "active")] } });
  h.patch.mockReturnValue(pendingSave);

  render(<TelegramConnectionsClient />);
  await screen.findByText("Atendimento");
  fireEvent.click(screen.getByRole("button", { name: "Configurações do bot" }));
  await screen.findByRole("dialog");
  const save = screen.getByRole("button", { name: "Salvar configurações" });

  fireEvent.click(save);

  await waitFor(() => expect(save).toBeDisabled());
  expect(screen.getByRole("button", { name: "Cancelar" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Fechar" })).toBeDisabled();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(h.patch).toHaveBeenCalledTimes(1);

  await act(async () => {
    resolveSave({ data: {} });
    await pendingSave;
  });
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});
