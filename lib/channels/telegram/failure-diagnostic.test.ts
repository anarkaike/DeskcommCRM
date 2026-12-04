import { describe, expect, it } from "vitest";
import { telegramFailureDiagnostic } from "./failure-diagnostic";

describe("telegramFailureDiagnostic", () => {
  it("keeps a safe machine code while omitting the database message", () => {
    expect(
      telegramFailureDiagnostic(
        Object.assign(new Error("duplicate key contains customer data"), { code: "23505" }),
        "telegram_group_save_failed",
      ),
    ).toEqual({ code: "telegram_group_save_failed", cause_code: "23505" });
  });

  it("rejects arbitrary driver text as a diagnostic code", () => {
    expect(
      telegramFailureDiagnostic({ code: "failed with token=secret" }, "telegram_request_failed"),
    ).toEqual({ code: "telegram_request_failed", cause_code: "unknown" });
  });
});
