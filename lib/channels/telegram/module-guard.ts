import type { NextResponse } from "next/server";

import { fail } from "@/lib/api/wrappers";
import { moduloLigado } from "@/lib/instalacao/modulos";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Keep every Telegram management surface behind the official installation flag.
 * Inbound delivery is intentionally independent so disabling the UI module does
 * not silently stop bots that were already connected.
 */
export async function telegramModuleDisabledResponse(
  requestId: string,
): Promise<NextResponse | null> {
  if (await moduloLigado(createAdminClient(), "canal_bot")) return null;
  return fail("not_found", "Not found", 404, { requestId });
}
