import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  from: vi.fn(),
  decrypt: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: h.from }) }));
vi.mock("@/lib/webhooks/secrets", () => ({ decryptWebhookSecret: h.decrypt }));
vi.mock("@/lib/webhooks/url-publica", () => ({
  basePublicaDoWebhookTelegram: () => "https://crm.example.invalid",
}));

import { telegramConnectionDriver } from "./connection-driver";

const session = {
  telegram_bot_id: "777000",
  telegram_token_encrypted: "local-bot-token-ciphertext",
  webhook_path_token: "local-path-token",
  webhook_secret_encrypted: "local-webhook-secret-ciphertext",
  status: "WORKING",
};

function sessionQuery() {
  const query: Record<string, unknown> = {};
  for (const method of ["select", "eq", "is"]) query[method] = vi.fn(() => query);
  query.maybeSingle = vi.fn(async () => ({ data: session, error: null }));
  return query;
}

describe("Telegram core connection driver against a local Bot API", () => {
  let server: Server | undefined;
  let oldBase: string | undefined;
  let oldNodeEnv: string | undefined;
  let requests: Array<{ path: string; body: Record<string, unknown> }>;

  beforeEach(() => {
    oldBase = process.env.TELEGRAM_API_BASE_URL;
    oldNodeEnv = process.env.NODE_ENV;
    requests = [];
    h.from.mockReturnValue(sessionQuery());
    h.decrypt.mockImplementation(async (_admin: unknown, value: string) =>
      value === session.telegram_token_encrypted
        ? "123:synthetic-local-token"
        : "synthetic-webhook-secret-123456",
    );
  });

  afterEach(async () => {
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    if (oldBase === undefined) delete process.env.TELEGRAM_API_BASE_URL;
    else process.env.TELEGRAM_API_BASE_URL = oldBase;
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldNodeEnv;
    vi.clearAllMocks();
  });

  it("validates, activates, checks health and deactivates only through loopback", async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        requests.push({
          path: request.url ?? "",
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
        });
        const result = request.url?.endsWith("/getMe")
          ? { id: 777000, is_bot: true, first_name: "Local test bot", username: "local_test_bot" }
          : request.url?.endsWith("/getWebhookInfo")
            ? {
                url: "https://crm.example.invalid/api/v1/webhooks/channel/local-path-token",
                allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"],
                pending_update_count: 0,
              }
            : true;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, result }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("loopback_server_not_bound");
    process.env.NODE_ENV = "test";
    process.env.TELEGRAM_API_BASE_URL = `http://127.0.0.1:${address.port}/bot-api`;

    await telegramConnectionDriver.activate({
      organizationId: "org-local-test",
      connectionId: "session-local-test",
      actorUserId: "actor-local-test",
      expectedAccountId: "777000",
      request: { headers: new Headers(), nextUrl: new URL("https://crm.example.invalid") },
      grants: [{ surface: "inbox", capabilities: ["receive_messages"] }],
    });
    const health = await telegramConnectionDriver.health({
      organizationId: "org-local-test",
      connectionId: "session-local-test",
      expectedAccountId: "777000",
      request: { headers: new Headers(), nextUrl: new URL("https://crm.example.invalid") },
      grants: [{ surface: "inbox", capabilities: ["receive_messages"] }],
    });
    expect(health).toMatchObject({ healthy: true, state: "connected", webhookMatches: true });
    await telegramConnectionDriver.deactivate({
      organizationId: "org-local-test",
      connectionId: "session-local-test",
      expectedAccountId: "777000",
      action: "pause",
      currentStatus: "active",
    });

    expect(requests.map(({ path }) => path)).toEqual([
      "/bot-api/bot123:synthetic-local-token/getMe",
      "/bot-api/bot123:synthetic-local-token/setWebhook",
      "/bot-api/bot123:synthetic-local-token/getMe",
      "/bot-api/bot123:synthetic-local-token/getWebhookInfo",
      "/bot-api/bot123:synthetic-local-token/getMe",
      "/bot-api/bot123:synthetic-local-token/deleteWebhook",
    ]);
    expect(requests[1]?.body).toMatchObject({
      url: "https://crm.example.invalid/api/v1/webhooks/channel/local-path-token",
      secret_token: "synthetic-webhook-secret-123456",
      allowed_updates: ["message"],
      drop_pending_updates: false,
    });
    expect(requests[5]?.body).toEqual({ drop_pending_updates: false });
    expect(requests.every(({ path }) => path.startsWith("/bot-api/"))).toBe(true);
  });
});
