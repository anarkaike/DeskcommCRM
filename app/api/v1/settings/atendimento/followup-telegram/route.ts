import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";
import { z } from "zod";

import { audit } from "@/lib/audit";
import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import {
  lerPoliticaDeRespostaDosFollowupsTelegram,
  TELEGRAM_FOLLOWUP_RESPONSE_POLICIES,
} from "@/lib/followup/telegram-response-policy";
import { createAdminClient } from "@/lib/supabase/admin";
import { traduzir } from "@/lib/i18n/dicionario";

export const dynamic = "force-dynamic";

const patchSchema = z.object({
  policy: z.enum(TELEGRAM_FOLLOWUP_RESPONSE_POLICIES),
});

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "settings" });
  if (!authz.ok) return authz.response;

  const admin = createAdminClient();
  const { data, error } = await admin
    .from("organizations")
    .select("settings")
    .eq("id", authz.org.orgId)
    .maybeSingle();
  if (error) return fail("internal_error", error.message, 500, { requestId });
  return ok(
    { followup_reply: lerPoliticaDeRespostaDosFollowupsTelegram(data?.settings) },
    { requestId },
  );
}

export async function PATCH(request: NextRequest): Promise<Response> {
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;

  const requestId = randomUUID();
  const authz = await requireRole("admin", {
    requestId,
    resource: "settings",
    allowPlatformAdmin: true,
  });
  if (!authz.ok) return authz.response;
  const t = (text: string) => traduzir(text, authz.user.idioma);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return fail("validation_failed", t("Corpo inválido."), 422, { requestId });
  }
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    return fail("validation_failed", t("Política de resposta inválida."), 422, {
      details: parsed.error.flatten().fieldErrors as Record<string, unknown>,
      requestId,
    });
  }

  const admin = createAdminClient();
  const { data, error } = await admin.rpc(
    "fn_definir_politica_followup_telegram" as never,
    {
      p_org: authz.org.orgId,
      p_policy: parsed.data.policy,
    } as never,
  );
  if (error) return fail("internal_error", error.message, 500, { requestId });

  const policy = lerPoliticaDeRespostaDosFollowupsTelegram({
    telegram: { followup_reply: data },
  });
  if (policy.policy !== parsed.data.policy) {
    return fail("internal_error", t("Não foi possível confirmar a configuração salva."), 500, {
      requestId,
    });
  }

  await audit({
    action: "settings.telegram_followup_response_policy_changed",
    actorUserId: authz.user.id,
    organizationId: authz.org.orgId,
    resourceType: "organization",
    resourceId: authz.org.orgId,
    requestId,
    metadata: { policy: policy.policy, version: policy.version },
  });

  return ok({ followup_reply: policy }, { requestId });
}
