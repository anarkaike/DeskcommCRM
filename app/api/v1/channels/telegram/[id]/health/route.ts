import { randomUUID } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { createAdminClient } from "@/lib/supabase/admin";
import { CHANNEL_CONNECTIONS, createConnectionLifecycle } from "@/lib/channels";
import { telegramModuleDisabledResponse } from "@/lib/channels/telegram/module-guard";
import {
  resolverSessaoTelegram,
  telegramSessionReferenceKeys,
} from "@/lib/channels/telegram/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const requestId = randomUUID();
  const authz = await requireRole("admin", { requestId, resource: "channel_sessions" });
  if (!authz.ok) return authz.response;
  const moduleDisabled = await telegramModuleDisabledResponse(requestId);
  if (moduleDisabled) return moduleDisabled;

  const { id } = await ctx.params;
  if (!z.string().uuid().safeParse(id).success)
    return fail("validation_error", "Identificador da sessão Telegram inválido.", 422, {
      requestId,
    });
  const admin = createAdminClient();
  const { session, error: sessionError } = await resolverSessaoTelegram(admin, {
    organizationId: authz.org.orgId,
    referenceId: id,
  });
  if (sessionError?.code === "ambiguous_telegram_session_reference")
    return fail(
      "state_conflict",
      "Este identificador corresponde a mais de uma sessão Telegram; a consulta foi bloqueada.",
      409,
      { requestId, details: { code: sessionError.code } },
    );
  if (sessionError)
    return fail(
      "internal_error",
      "Não foi possível localizar a sessão desta conexão Telegram.",
      500,
      {
        requestId,
        details: { code: sessionError.code ?? "telegram_session_lookup_failed" },
      },
    );
  if (!session)
    return fail("not_found", "Essa conexão Telegram não existe nesta organização.", 404, {
      requestId,
    });
  if (session.status !== "WORKING" || !session.webhook_path_token) {
    return ok(
      {
        health: "not_active",
        pending_update_count: null,
        last_error_at: null,
        webhook_matches: false,
        webhook_target_host: null,
        allowed_updates: [],
        checked_at: new Date().toISOString(),
      },
      { requestId },
    );
  }

  const { count: appPendingCount, error: appQueueError } = await admin
    .from("webhook_events_log")
    .select("id", { count: "exact", head: true })
    .eq("organization_id", authz.org.orgId)
    .eq("channel_session_id", session.id)
    .eq("provider", "telegram")
    .eq("status", "received")
    .eq("valid_signature", true);
  if (appQueueError)
    return fail(
      "internal_error",
      "Não foi possível consultar o arquivo de atualizações Telegram pendentes.",
      500,
      { requestId },
    );

  const { data: capabilityRows, error: capabilityError } = await admin
    .from("telegram_bot_surface_capabilities")
    .select("surface, capability")
    .eq("organization_id", authz.org.orgId)
    .in("connection_id", telegramSessionReferenceKeys(session));
  if (capabilityError)
    return fail(
      "internal_error",
      "Não foi possível carregar as permissões do bot para avaliar o webhook.",
      500,
      {
        requestId,
        details: { code: "telegram_capability_lookup_failed" },
      },
    );
  const grantsBySurface = new Map<string, Set<string>>();
  for (const row of capabilityRows ?? []) {
    const capabilities = grantsBySurface.get(row.surface) ?? new Set<string>();
    capabilities.add(row.capability);
    grantsBySurface.set(row.surface, capabilities);
  }

  const lifecycle = createConnectionLifecycle(CHANNEL_CONNECTIONS.get("telegram"));
  const health = await lifecycle.health({
    organizationId: authz.org.orgId,
    connectionId: session.id,
    actorUserId: authz.user.id,
    request: req,
    grants: [...grantsBySurface].map(([surface, capabilities]) => ({
      surface,
      capabilities: [...capabilities],
    })),
  });
  return ok(
    {
      health: health.healthy
        ? "healthy"
        : health.state === "disconnected"
          ? "not_active"
          : "degraded",
      pending_update_count: health.pendingCount ?? null,
      app_pending_update_count: appPendingCount ?? 0,
      last_error_at: health.lastErrorAt ?? null,
      webhook_matches: health.webhookMatches ?? false,
      webhook_target_host: health.webhookTargetHost ?? null,
      allowed_updates: health.allowedUpdates ?? [],
      webhook_delivery_error_code: health.webhookDeliveryErrorCode ?? null,
      missing_webhook_updates: health.missingWebhookUpdates ?? [],
      checked_at: health.checkedAt,
    },
    { requestId },
  );
}
