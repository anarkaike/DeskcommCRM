import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("efeito atômico do handler do worker", () => {
  it("encaminha o efeito do handler ao completeJob cercado", () => {
    const worker = readFileSync("workers/agent-worker/main.ts", "utf8");
    const queue = readFileSync("lib/agent-engine/queue/queue.ts", "utf8");

    expect(worker).toMatch(
      /const handlerResult = await withServiceJob\([\s\S]*?handler\(job, pool, \{ workerId \}\)\)/,
    );
    expect(worker).toMatch(
      /completeJob\([\s\S]*?handlerResult\?\.completeInSameCommit[\s\S]*?claimOfJob\(job\)\?\.acquired_at/,
    );
    expect(queue).toMatch(
      /const result = \(inSameCommit \? await inSameCommit\(client\) : undefined\)/,
    );
    expect(queue).toMatch(/await client\.query\('commit'\)/);
  });

  it("não conclui o job quando o handler já o reagendou com fencing", () => {
    const worker = readFileSync("workers/agent-worker/main.ts", "utf8");

    expect(worker).toMatch(
      /handlerResult\?\.queueDisposition === ["']requeued["'][\s\S]*?return;[\s\S]*?await completeJob\(/,
    );
    expect(worker).toMatch(
      /completeInSameCommit[\s\S]*?conflicting completion and requeue dispositions/,
    );
  });

  it("só aceita pausa terminal após o handler provar que o job fenced está morto", () => {
    const worker = readFileSync("workers/agent-worker/main.ts", "utf8");

    expect(worker).toMatch(/queueDisposition\?\: "requeued" \| "parked"/);
    expect(worker).toMatch(
      /queueDisposition === "parked"[\s\S]*?conflicting completion and parked dispositions/,
    );
    expect(worker).toMatch(
      /select status from job_queue where id=\$1 and organization_id=\$2[\s\S]*?parkedRows\[0\]\?\.status !== "dead"/,
    );
    expect(worker).toMatch(/job pausado para revisão humana pelo handler fenced[\s\S]*?return;/);
  });
});
