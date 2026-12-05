import { describe, expect, it, vi } from "vitest";

import type { EnrollmentRow } from "@/lib/followup/node-handlers";
import {
  carregarSnapshotsMatchReplyTelegram,
  createSupabaseMatchReplyTelegramSnapshotSource,
  type MatchReplyTelegramSnapshotSource,
} from "@/lib/followup/telegram-match-reply-loader";
import type { AdminClient } from "@/lib/followup/engine";
import type { SupabaseClient } from "@supabase/supabase-js";

const ORG = "org-1";
const CONTACT = "contact-1";

function enrollment(id: string, contactId = CONTACT): EnrollmentRow {
  return {
    id,
    organization_id: ORG,
    pointer_id: "pointer-1",
    version_id: "version-1",
    contact_id: contactId,
    conversation_id: null,
    current_node_id: "node-1",
    status: "waiting_reply",
    next_eval_at: null,
    claimed_until: null,
    attempts: 0,
    max_attempts: 3,
    last_error: null,
    steps_taken: 1,
    outcome: null,
    cancel_reason: null,
    started_at: "2026-12-01T00:00:00Z",
    completed_at: null,
    updated_at: "2026-12-01T00:00:00Z",
  };
}

function fonte(rows: EnrollmentRow[], pageSize: number): MatchReplyTelegramSnapshotSource {
  return {
    async resolveContactIds() {
      return [CONTACT, "contact-twin"];
    },
    async listWaitingReplyPage(_org, contactIds, afterId, limit) {
      expect(contactIds).toEqual([CONTACT, "contact-twin"]);
      expect(limit).toBe(pageSize);
      return rows.filter((row) => !afterId || row.id > afterId).slice(0, limit);
    },
    async loadSnapshot(row) {
      return { enrollment: row, node: {} as never, edges: [], lead: {} } as never;
    },
  };
}

describe("carregarSnapshotsMatchReplyTelegram", () => {
  it("percorre todas as páginas e mantém ordem determinística sem truncar", async () => {
    const rows = [enrollment("a"), enrollment("b", "contact-twin"), enrollment("c")];
    const source = fonte(rows, 2);
    const list = vi.spyOn(source, "listWaitingReplyPage");

    const resultado = await carregarSnapshotsMatchReplyTelegram(source, {
      organization_id: ORG,
      contact_id: CONTACT,
      page_size: 2,
    });

    expect(resultado.allowed_contact_ids).toEqual([CONTACT, "contact-twin"]);
    expect(resultado.enrollments.map((row) => row.id)).toEqual(["a", "b", "c"]);
    expect(resultado.candidates.map((candidate) => candidate.enrollment.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls.map((call) => call[2])).toEqual([null, "b"]);
  });

  it("falha fechado se a paginação devolver linha fora do tenant ou dos contatos gêmeos", async () => {
    const source = fonte([], 2);
    vi.spyOn(source, "listWaitingReplyPage").mockResolvedValueOnce([
      { ...enrollment("a"), organization_id: "other-org" },
    ]);

    await expect(
      carregarSnapshotsMatchReplyTelegram(source, {
        organization_id: ORG,
        contact_id: CONTACT,
        page_size: 2,
      }),
    ).rejects.toThrow("telegram_followup_candidate_scope_invalid");
  });

  it("falha fechado diante de página fora de ordem em vez de avançar cursor e omitir linhas", async () => {
    const source = fonte([], 2);
    vi.spyOn(source, "listWaitingReplyPage").mockResolvedValueOnce([
      enrollment("b"),
      enrollment("a"),
    ]);

    await expect(
      carregarSnapshotsMatchReplyTelegram(source, {
        organization_id: ORG,
        contact_id: CONTACT,
        page_size: 2,
      }),
    ).rejects.toThrow("telegram_followup_candidate_page_invalid");
  });

  it("propaga falha de leitura de qualquer página", async () => {
    const source = fonte([enrollment("a")], 1);
    vi.spyOn(source, "listWaitingReplyPage").mockRejectedValueOnce(
      new Error("database unavailable"),
    );

    await expect(
      carregarSnapshotsMatchReplyTelegram(source, {
        organization_id: ORG,
        contact_id: CONTACT,
        page_size: 1,
      }),
    ).rejects.toThrow("database unavailable");
  });

  it("adapter Supabase aplica tenant, status, contatos, cursor e limite por página", async () => {
    const trace: Array<[string, ...unknown[]]> = [];
    const builder = {
      select: (...args: unknown[]) => (trace.push(["select", ...args]), builder),
      eq: (...args: unknown[]) => (trace.push(["eq", ...args]), builder),
      in: (...args: unknown[]) => (trace.push(["in", ...args]), builder),
      order: (...args: unknown[]) => (trace.push(["order", ...args]), builder),
      limit: (...args: unknown[]) => (trace.push(["limit", ...args]), builder),
      gt: (...args: unknown[]) => (trace.push(["gt", ...args]), builder),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve({ data: [], error: null }).then(resolve, reject),
    };
    const admin = {
      from: (table: string) => (trace.push(["from", table]), builder),
    } as unknown as SupabaseClient;
    const source = createSupabaseMatchReplyTelegramSnapshotSource(admin, {} as AdminClient);

    await source.listWaitingReplyPage(ORG, [CONTACT, "contact-twin"], "cursor-id", 37);

    expect(trace).toEqual([
      ["from", "followup_enrollments"],
      ["select", "*"],
      ["eq", "organization_id", ORG],
      ["eq", "status", "waiting_reply"],
      ["in", "contact_id", [CONTACT, "contact-twin"]],
      ["order", "id", { ascending: true }],
      ["limit", 37],
      ["gt", "id", "cursor-id"],
    ]);
  });
});
