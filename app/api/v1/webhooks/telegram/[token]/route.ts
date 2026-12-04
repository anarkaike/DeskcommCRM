/**
 * Compatibility URL for Telegram webhooks registered before the neutral
 * `/api/v1/webhooks/channel/[token]` endpoint became canonical.
 *
 * Keep this path live so existing Telegram `setWebhook` registrations do not
 * break during rollout. The shared route owns token/session lookup, body bounds,
 * signature verification, durable archival, idempotency, and immediate core
 * event processing; do not add another Telegram-specific ingest path here.
 */
import type { NextRequest } from "next/server";

import { POST as receiveChannelWebhook } from "../../channel/[token]/route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(
  request: NextRequest,
  context: { params: Promise<{ token: string }> },
): Promise<Response> {
  return receiveChannelWebhook(request, { ...context, expectedProvider: "telegram" });
}
