import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  items: [] as Array<Record<string, unknown>>,
  update: vi.fn(),
  resolveAll: vi.fn(),
  dispatch: vi.fn(),
}));

vi.mock("@/hooks/ai/useAgentInbox", () => ({
  useAgentInbox: () => ({
    data: { items: mocks.items, open_count: mocks.items.length },
    error: null,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
    isFetching: false,
    podeConsultar: true,
  }),
  useUpdateInboxItem: () => ({ mutate: mocks.update, isPending: false, isError: false }),
  useResolveAllInboxItems: () => ({ mutate: mocks.resolveAll, isPending: false, isError: false }),
  useDispararAcoesParadas: () => ({ mutate: mocks.dispatch, isPending: false, isError: false }),
}));

import { IdiomaProvider } from "@/lib/i18n/IdiomaProvider";
import { AgentInboxList } from "./AgentInboxList";

function item(overrides: Record<string, unknown>) {
  return {
    id: "inbox-1",
    kind: "esperando_resposta",
    severity: "warn",
    title: "Aviso de atendimento",
    body: null,
    ref_kind: "lead",
    ref_id: "lead-1",
    status: "open",
    created_at: "2026-11-30T12:00:00.000Z",
    destination: { estado: "indisponivel", href: "", rotulo: "", orientacao: "" },
    ...overrides,
  };
}

function renderizar() {
  render(
    <IdiomaProvider locale="pt-BR">
      <AgentInboxList canResolve />
    </IdiomaProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.items = [
    item({ id: "lead-1-a", title: "Primeiro aviso" }),
    item({ id: "lead-1-b", title: "Segundo aviso", severity: "critical" }),
    item({ id: "case-1", title: "Caso Telegram", ref_kind: "case", ref_id: "case-1" }),
    item({ id: "case-2", title: "Outro caso Telegram", ref_kind: "case", ref_id: "case-2" }),
  ];
});
afterEach(cleanup);

describe("AgentInboxList: agrupamento de avisos oficial", () => {
  it("agrupa só avisos do mesmo negócio e mantém alertas Telegram de caso separados", () => {
    renderizar();

    expect(screen.getAllByTestId("inbox-grupo")).toHaveLength(1);
    expect(screen.getByText(/2 avisos deste negócio/)).toBeTruthy();
    expect(screen.getByText("Caso Telegram")).toBeTruthy();
    expect(screen.getByText("Outro caso Telegram")).toBeTruthy();
  });

  it("expande as origens e resolve somente a linha clicada", async () => {
    const user = userEvent.setup();
    renderizar();

    const grupo = screen.getByTestId("inbox-grupo");
    await user.click(within(grupo).getByRole("button", { name: "Ver os avisos" }));
    expect(within(grupo).getByText("Primeiro aviso")).toBeTruthy();
    expect(within(grupo).getAllByText("Segundo aviso")).toHaveLength(2);

    await user.click(within(grupo).getAllByRole("button", { name: "Marcar resolvido" })[0]!);
    expect(mocks.update).toHaveBeenCalledWith({ id: "lead-1-a", status: "resolved" });
  });
});
