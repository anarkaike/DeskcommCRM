const SAFE_DIAGNOSTIC_CODE = /^[A-Za-z0-9_:-]{1,80}$/;

/** Keep driver messages and query values out of API errors and structured logs. */
export function telegramFailureDiagnostic(error: unknown, operationCode: string) {
  const causeCode =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;

  return {
    code: operationCode,
    cause_code:
      typeof causeCode === "string" && SAFE_DIAGNOSTIC_CODE.test(causeCode) ? causeCode : "unknown",
  };
}
