import { describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const receive = vi.hoisted(() => vi.fn());
vi.mock("../../channel/[token]/route", () => ({ POST: receive }));

import { POST, dynamic, runtime } from "./route";

describe("legacy Telegram webhook URL", () => {
  it("delegates the same request and token context to the canonical channel ingress", async () => {
    const request = { marker: "request" } as unknown as NextRequest;
    const context = { params: Promise.resolve({ token: "legacy-path-token" }) };
    const response = new Response("accepted", { status: 200 });
    receive.mockResolvedValueOnce(response);

    await expect(POST(request, context)).resolves.toBe(response);

    expect(receive).toHaveBeenCalledOnce();
    expect(receive).toHaveBeenCalledWith(request, { ...context, expectedProvider: "telegram" });
    expect(dynamic).toBe("force-dynamic");
    expect(runtime).toBe("nodejs");
  });
});
