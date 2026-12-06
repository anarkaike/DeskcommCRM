import { describe, expect, it, vi } from "vitest";

import { restrictAgentTurnTools } from "@/lib/agent-engine/agent/inbound-turn";

describe("allowlist de tools do turno", () => {
  it("expõe somente as ferramentas autorizadas e preserva as referências", () => {
    const sendMessage = { execute: vi.fn() };
    const updateLead = { execute: vi.fn() };
    const tools = { send_message: sendMessage, update_lead_state: updateLead };

    const selected = restrictAgentTurnTools(tools, ["send_message"]);

    expect(selected).toEqual({ send_message: sendMessage });
    expect(selected.send_message).toBe(sendMessage);
  });

  it("recusa allowlist vazia, duplicada ou com nome inexistente", () => {
    const tools = { send_message: { execute: vi.fn() } };

    expect(() => restrictAgentTurnTools(tools, [])).toThrow("agent_turn_tool_allowlist_invalid");
    expect(() => restrictAgentTurnTools(tools, ["send_message", "send_message"])).toThrow(
      "agent_turn_tool_allowlist_invalid",
    );
    expect(() => restrictAgentTurnTools(tools, ["request_human_handoff"])).toThrow(
      "agent_turn_tool_allowlist_name_missing:request_human_handoff",
    );
  });
});
