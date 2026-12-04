import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TelegramOperatorLinks } from "./TelegramOperatorLinks";

const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
  copy: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock("@/lib/api/client", () => ({ apiClient: { get: h.get, post: h.post, delete: h.del } }));
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: h.copy }));
vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (value: string) => value }));
vi.mock("sonner", () => ({ toast: { error: h.toastError, success: h.toastSuccess } }));

const botId = "11111111-1111-4111-8111-111111111111";
const emptyLinks = {
  operators: [],
  pending: [],
  current_user_id: "user-1",
  truncated: false,
  pairing_status: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  h.get.mockResolvedValue({ data: emptyLinks });
});

describe("TelegramOperatorLinks", () => {
  it("exibe e mantém o comando de pareamento pendente ligado ao bot correto", async () => {
    const challengeId = "22222222-2222-4222-8222-222222222222";
    h.post.mockResolvedValue({
      data: {
        command: "/parear segredo-de-teste",
        challenge_id: challengeId,
        expires_at: new Date(Date.now() + 240_000).toISOString(),
      },
    });
    h.get
      .mockResolvedValueOnce({ data: emptyLinks }) // initial count
      .mockResolvedValueOnce({ data: emptyLinks }) // open modal refresh
      .mockResolvedValueOnce({ data: { ...emptyLinks, pairing_status: "pending" } }); // challenge status

    render(<TelegramOperatorLinks botId={botId} botName="Bot de teste" active />);
    fireEvent.click(await screen.findByRole("button", { name: "Vínculos" }));
    expect(
      await screen.findByRole("heading", { name: "Vínculos de operadores · Bot de teste" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Vincular meu Telegram" }));

    expect(await screen.findByText("/parear segredo-de-teste")).toBeInTheDocument();
    expect(h.post).toHaveBeenCalledWith(`/api/v1/channels/telegram/${botId}/pairing`, {});
    expect(h.get).toHaveBeenLastCalledWith(
      `/api/v1/channels/telegram/${botId}/operators?challenge_id=${challengeId}`,
    );
  });

  it("não oferece pareamento enquanto o bot está inativo", async () => {
    render(<TelegramOperatorLinks botId={botId} botName="Bot pausado" active={false} />);
    fireEvent.click(await screen.findByRole("button", { name: "Vínculos" }));
    expect(
      await screen.findByText(
        "Para vincular, ative o bot e habilite consulta e resposta de casos nas configurações.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Vincular meu Telegram" })).not.toBeInTheDocument();
    expect(h.post).not.toHaveBeenCalled();
  });

  it("lista operadores vinculados, uso recente e códigos pendentes", async () => {
    const expiresAt = new Date(Date.now() + 240_000).toISOString();
    h.get.mockResolvedValue({
      data: {
        ...emptyLinks,
        operators: [
          {
            id: "operator-1",
            user_id: "user-2",
            name: "Operador sintético",
            email: "operador@example.test",
            phone: "+55 34 90000-0000",
            telegram_user_id: "98765432101234567890",
            telegram_name: "Synthetic Operator",
            telegram_username: "synthetic_operator",
            paired_at: "2026-11-30T12:00:00.000Z",
            authorized: true,
            commands_30d: 7,
            last_used_at: "2026-11-30T12:30:00.000Z",
          },
        ],
        pending: [
          {
            id: "challenge-1",
            user_id: "user-3",
            name: "Convite pendente",
            email: "pendente@example.test",
            created_at: new Date().toISOString(),
            expires_at: expiresAt,
          },
        ],
      },
    });

    render(<TelegramOperatorLinks botId={botId} botName="Bot de teste" active />);
    fireEvent.click(await screen.findByRole("button", { name: "Vínculos" }));

    expect(await screen.findByText("Operadores vinculados · 1")).toBeInTheDocument();
    expect(screen.getByText("Operador sintético")).toBeInTheDocument();
    expect(screen.getByText(/Comandos registrados nos últimos 30 dias/)).toBeInTheDocument();
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.getByText(/Aguardando confirmação/)).toBeInTheDocument();
    expect(screen.getByText("Convite pendente")).toBeInTheDocument();
    expect(screen.getByText("pendente@example.test")).toBeInTheDocument();
  });

  it("confirma a revogação de um operador pelo bot selecionado", async () => {
    h.get.mockResolvedValue({
      data: {
        ...emptyLinks,
        operators: [
          {
            id: "operator-1",
            user_id: "user-2",
            name: "Operador sintético",
            email: "op@example.test",
            phone: null,
            telegram_user_id: "123456789",
            telegram_name: null,
            telegram_username: null,
            paired_at: new Date().toISOString(),
            authorized: true,
            commands_30d: 0,
            last_used_at: null,
          },
        ],
      },
    });
    h.del.mockResolvedValue({ data: { revoked: 1, cancelled: 0 } });

    render(<TelegramOperatorLinks botId={botId} botName="Bot de teste" active />);
    fireEvent.click(await screen.findByRole("button", { name: "Vínculos" }));
    fireEvent.click(await screen.findByRole("button", { name: "Desvincular", exact: true }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar" }));

    await waitFor(() =>
      expect(h.del).toHaveBeenCalledWith(`/api/v1/channels/telegram/${botId}/operators`, {
        target: "operator",
        id: "operator-1",
      }),
    );
  });

  it("confirma o cancelamento somente do código pendente selecionado", async () => {
    const expiresAt = new Date(Date.now() + 240_000).toISOString();
    h.get.mockResolvedValue({
      data: {
        ...emptyLinks,
        pending: [
          {
            id: "challenge-1",
            user_id: "user-2",
            name: "Convite sintético",
            email: "convite@example.test",
            created_at: new Date().toISOString(),
            expires_at: expiresAt,
          },
        ],
      },
    });
    h.del.mockResolvedValue({ data: { revoked: 0, cancelled: 1 } });

    render(<TelegramOperatorLinks botId={botId} botName="Bot de teste" active />);
    fireEvent.click(await screen.findByRole("button", { name: "Vínculos" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancelar vínculo pendente" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirmar" }));

    await waitFor(() =>
      expect(h.del).toHaveBeenCalledWith(`/api/v1/channels/telegram/${botId}/operators`, {
        target: "challenge",
        id: "challenge-1",
      }),
    );
  });

  it("confirma a revogação em lote de operadores e códigos apenas do bot selecionado", async () => {
    h.get.mockResolvedValue({
      data: {
        ...emptyLinks,
        operators: [
          {
            id: "operator-1",
            user_id: "user-2",
            name: "Operador sintético",
            email: "op@example.test",
            phone: null,
            telegram_user_id: "123456789",
            telegram_name: null,
            telegram_username: null,
            paired_at: new Date().toISOString(),
            authorized: true,
            commands_30d: 0,
            last_used_at: null,
          },
        ],
        pending: [
          {
            id: "challenge-1",
            user_id: "user-3",
            name: "Convite sintético",
            email: "convite@example.test",
            created_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 240_000).toISOString(),
          },
        ],
      },
    });
    h.del.mockResolvedValue({ data: { revoked: 1, cancelled: 1 } });

    render(<TelegramOperatorLinks botId={botId} botName="Bot de teste" active />);
    fireEvent.click(await screen.findByRole("button", { name: "Vínculos" }));
    fireEvent.click(await screen.findByRole("button", { name: "Desvincular todos" }));
    expect(await screen.findByText(/Todos os operadores deste bot perderão/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirmar" }));

    await waitFor(() =>
      expect(h.del).toHaveBeenCalledWith(`/api/v1/channels/telegram/${botId}/operators`, {
        target: "all",
      }),
    );
  });
});
