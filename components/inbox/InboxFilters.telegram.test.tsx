import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ChannelSessions from "@/hooks/channels/useChannelSessions";

import { InboxFilters, type InboxFiltersValue } from "./InboxFilters";

vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (text: string) => text }));
vi.mock("@/hooks/channels/useChannelSessions", async () => {
  const actual = await vi.importActual<typeof ChannelSessions>(
    "@/hooks/channels/useChannelSessions",
  );
  return {
    ...actual,
    useChannelSessions: () => ({
      data: [
        {
          id: "telegram-session",
          provider: "telegram",
          display_name: "Telegram · Bot vendas",
          phone_number: null,
        },
        {
          id: "telegram-session-2",
          provider: "telegram",
          display_name: "Telegram · Bot suporte",
          phone_number: null,
        },
      ],
    }),
  };
});
vi.mock("@/hooks/auth/AuthProvider", () => ({
  useAuth: () => ({
    activeOrg: { orgId: "org-test", role: "agent", visibility_mode: "all" },
  }),
}));
vi.mock("@/hooks/contacts/useContactTagVocabulary", () => ({
  useContactTagVocabulary: () => ({ data: [] }),
}));
vi.mock("@/hooks/inbox/useConversationTags", () => ({
  useConversationTagVocabulary: () => ({ data: [] }),
}));
vi.mock("@/hooks/inbox/useConversationCounts", () => ({
  useConversationCounts: () => ({ data: {} }),
}));
vi.mock("@/hooks/ui/useDepoisDeMontar", () => ({ useDepoisDeMontar: () => true }));

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
});

describe("InboxFilters Telegram channel option", () => {
  it("shows the Telegram session and writes its session ID to the inbox filter", async () => {
    const onChange = vi.fn<(value: InboxFiltersValue) => void>();
    render(
      <InboxFilters
        value={{ tab: "unassigned", search: "", onlyUnread: false }}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Filtrar por canal de atendimento" }));
    const telegramOption = await screen.findByRole("option", { name: "Telegram · Bot vendas" });
    fireEvent.click(telegramOption);

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({ channel_session_id: "telegram-session" }),
      );
    });
  });
});
