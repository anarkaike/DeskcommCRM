import { describe, expect, it } from "vitest";

import { telegramSessionsWithAiReplyEnabled } from "./selectable-grants";

describe("telegramSessionsWithAiReplyEnabled", () => {
  it("usa estado WORKING do core e exige os dois grants de Inbox", () => {
    const result = telegramSessionsWithAiReplyEnabled(
      [
        { provider: "telegram", status: "WORKING", telegram_bot_connection_id: "managed-1" },
        { provider: "telegram", status: "STOPPED", telegram_bot_connection_id: "paused" },
        { provider: "telegram", status: "WORKING", telegram_bot_connection_id: "no-ai" },
        { provider: "telegram", status: "WORKING" },
      ],
      [
        { connection_id: "managed-1", capability: "receive_messages" },
        { connection_id: "managed-1", capability: "ai_replies" },
        { connection_id: "paused", capability: "receive_messages" },
        { connection_id: "paused", capability: "ai_replies" },
        { connection_id: "no-ai", capability: "receive_messages" },
      ],
    );

    expect([...result]).toEqual(["managed-1"]);
  });

  it("emite o ID canônico e reconhece grants pelo alias legado durante o cutover", () => {
    const result = telegramSessionsWithAiReplyEnabled(
      [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          provider: "telegram",
          status: "WORKING",
          telegram_bot_connection_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        },
      ],
      [
        { connection_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", capability: "receive_messages" },
        { connection_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", capability: "ai_replies" },
      ],
    );

    expect([...result]).toEqual(["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);
  });
});
