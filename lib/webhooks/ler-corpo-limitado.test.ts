import { describe, expect, it } from "vitest";
import { lerCorpoLimitado } from "./ler-corpo-limitado";

function request(chunks: string[], headers?: HeadersInit): Request {
  return new Request("https://crm.example/webhook", {
    method: "POST",
    headers,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
}

describe("lerCorpoLimitado", () => {
  it("lê o corpo abaixo do limite, inclusive em chunks", async () => {
    await expect(lerCorpoLimitado(request(['{"update_', 'id":1}']), 32)).resolves.toBe(
      '{"update_id":1}',
    );
  });

  it("recusa Content-Length acima do limite sem consumir o corpo", async () => {
    await expect(
      lerCorpoLimitado(request(["1234"], { "content-length": "4" }), 3),
    ).resolves.toBeNull();
  });

  it("recusa corpos chunked que ultrapassam o limite", async () => {
    await expect(lerCorpoLimitado(request(["12", "34"]), 3)).resolves.toBeNull();
  });
});
