import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { audit } from "@/lib/audit";
import { createAdminClient } from "@/lib/supabase/admin";
import { telegramModuleDisabledResponse } from "@/lib/channels/telegram/module-guard";
import { legacyTelegramStatusFromSession } from "@/lib/channels/telegram/connection-admin";
import {
  isManagedTelegramSession,
  resolverSessaoTelegram,
  telegramSessionReferenceKeys,
} from "@/lib/channels/telegram/session";

export const dynamic = "force-dynamic";

export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const requestId = randomUUID();
  const { id: rawId } = await context.params;
  const parsedId = z.string().uuid().safeParse(rawId);
  if (!parsedId.success)
    return fail("validation_error", "Identificador de bot inválido.", 422, { requestId });
  const id = parsedId.data;
  const authz = await requireRole("agent", { requestId, resource: "telegram_case_operator" });
  if (!authz.ok) return authz.response;
  const moduleDisabled = await telegramModuleDisabledResponse(requestId);
  if (moduleDisabled) return moduleDisabled;
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;

  const admin = createAdminClient();
  const { session: resolvedSession, error: resolveError } = await resolverSessaoTelegram(admin, {
    organizationId: authz.org.orgId,
    referenceId: id,
  });
  if (resolveError) {
    const ambiguous = resolveError.code === "ambiguous_telegram_session_reference";
    return fail(
      ambiguous ? "state_conflict" : "internal_error",
      ambiguous
        ? "A referência do bot corresponde a mais de uma sessão. Atualize e tente novamente."
        : "Não foi possível resolver a sessão do bot Telegram.",
      ambiguous ? 409 : 500,
      { requestId, details: { code: resolveError.code ?? "telegram_session_lookup_failed" } },
    );
  }
  if (!resolvedSession) return fail("not_found", "Bot não encontrado.", 404, { requestId });
  if (!isManagedTelegramSession(resolvedSession))
    return fail("not_found", "Bot não encontrado.", 404, { requestId });
  const { data: connection, error } = await admin
    .from("channel_sessions")
    .select("id, telegram_bot_connection_id, status, status_reason, archived_at, metadata")
    .eq("organization_id", authz.org.orgId)
    .eq("id", resolvedSession.id)
    .eq("provider", "telegram")
    .is("archived_at", null)
    .maybeSingle();
  if (error)
    return fail("internal_error", "Não foi possível verificar o bot Telegram.", 500, { requestId });
  if (!connection || legacyTelegramStatusFromSession(connection) !== "active")
    return fail("state_conflict", "Ative o bot antes de parear um operador.", 409, { requestId });
  const { data: capabilities, error: capabilityError } = await admin
    .from("telegram_bot_surface_capabilities")
    .select("capability")
    .eq("organization_id", authz.org.orgId)
    .in("connection_id", telegramSessionReferenceKeys(resolvedSession))
    .eq("surface", "human_cases");
  if (capabilityError)
    return fail("internal_error", "Não foi possível verificar a superfície de casos.", 500, {
      requestId,
    });
  const grants = new Set((capabilities ?? []).map((row: { capability: string }) => row.capability));
  if (!grants.has("read_cases")) {
    return fail(
      "forbidden",
      "Habilite leitura de casos nas configurações do bot para parear um operador.",
      403,
      { requestId },
    );
  }

  const challengeId = randomUUID();
  const code = randomBytes(18).toString("base64url");
  const codeHash = createHash("sha256").update(code).digest("hex");
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const { error: clearError } = await admin
    .from("telegram_case_pairing_challenges")
    .delete()
    .eq("organization_id", authz.org.orgId)
    .in("connection_id", telegramSessionReferenceKeys(resolvedSession))
    .eq("user_id", authz.user.id);
  if (clearError)
    return fail("internal_error", "Não foi possível substituir um código anterior.", 500, {
      requestId,
    });
  const { error: insertError } = await admin.from("telegram_case_pairing_challenges").insert({
    organization_id: authz.org.orgId,
    connection_id: resolvedSession.id,
    user_id: authz.user.id,
    code_hash: codeHash,
    id: challengeId,
    expires_at: expiresAt,
  });
  if (insertError)
    return fail("internal_error", "Não foi possível gerar o código de pareamento.", 500, {
      requestId,
    });
  await audit({
    action: "telegram.case_operator_pairing_requested",
    actorUserId: authz.user.id,
    organizationId: authz.org.orgId,
    resourceType: "telegram_bot_connection",
    resourceId: id,
    requestId,
  });
  return ok(
    {
      code,
      challenge_id: challengeId,
      expires_at: expiresAt,
      command: `/parear ${code}`,
      bot_username:
        typeof (connection.metadata as { telegram?: { bot_username?: unknown } } | null)?.telegram
          ?.bot_username === "string"
          ? (connection.metadata as { telegram: { bot_username: string } }).telegram.bot_username
          : null,
    },
    { requestId },
  );
}

export async function DELETE(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const requestId = randomUUID();
  const { id: rawId } = await context.params;
  const parsedId = z.string().uuid().safeParse(rawId);
  if (!parsedId.success)
    return fail("validation_error", "Identificador de bot inválido.", 422, { requestId });
  const connectionId = parsedId.data;
  const authz = await requireRole("agent", { requestId, resource: "telegram_case_operator" });
  if (!authz.ok) return authz.response;
  const moduleDisabled = await telegramModuleDisabledResponse(requestId);
  if (moduleDisabled) return moduleDisabled;
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;

  const admin = createAdminClient();
  const { session: resolvedSession, error: resolveError } = await resolverSessaoTelegram(admin, {
    organizationId: authz.org.orgId,
    referenceId: connectionId,
  });
  if (resolveError) {
    const ambiguous = resolveError.code === "ambiguous_telegram_session_reference";
    return fail(
      ambiguous ? "state_conflict" : "internal_error",
      ambiguous
        ? "A referência do bot corresponde a mais de uma sessão. Atualize e tente novamente."
        : "Não foi possível resolver a sessão do Telegram para remover o pareamento.",
      ambiguous ? 409 : 500,
      { requestId, details: { code: resolveError.code ?? "telegram_session_lookup_failed" } },
    );
  }
  if (!resolvedSession) return fail("not_found", "Bot não encontrado.", 404, { requestId });
  if (!isManagedTelegramSession(resolvedSession))
    return fail("not_found", "Bot não encontrado.", 404, { requestId });
  const { data: removed, error } = await admin
    .from("telegram_case_operators")
    .update({ revoked_at: new Date().toISOString() })
    .eq("organization_id", authz.org.orgId)
    .in("connection_id", telegramSessionReferenceKeys(resolvedSession))
    .eq("user_id", authz.user.id)
    .is("revoked_at", null)
    .select("id");
  if (error)
    return fail("internal_error", "Não foi possível remover o pareamento Telegram.", 500, {
      requestId,
    });
  if (removed?.length) {
    await audit({
      action: "telegram.case_operator_unpaired",
      actorUserId: authz.user.id,
      organizationId: authz.org.orgId,
      resourceType: "telegram_bot_connection",
      resourceId: connectionId,
      requestId,
    });
  }
  return ok({ unpaired: Boolean(removed?.length) }, { requestId });
}
