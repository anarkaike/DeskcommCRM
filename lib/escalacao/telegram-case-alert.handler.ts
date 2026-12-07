import { randomBytes, randomUUID, createHash } from "node:crypto";
import type { EventHandler, EventRow, HandlerResult } from "@/lib/event-log/dispatcher";
import type { PoolClient } from "pg";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { telegramAdapter } from "@/lib/channels/adapters/telegram";
import { FalhaDeEnvioDoCanal } from "@/lib/channels/falha-de-envio";
import { formatTelegramCaseAlertCard } from "./telegram-case-alert-card";

const KEY = "escalacao-aviso-de-caso-telegram.v1";
const PRE_SEND_DENIED = "telegram_case_alert_pre_send_denied";
const PRE_SEND_INELIGIBLE = "telegram_case_alert_pre_send_not_eligible";
const retry = (detail: string): HandlerResult => ({
  consumer_key: KEY,
  status: "retry",
  retry_at: new Date(Date.now() + 5 * 60_000).toISOString(),
  detail,
  safe_diagnostic: detail,
});
const result = (status: HandlerResult["status"], detail: string): HandlerResult => ({
  consumer_key: KEY,
  status,
  detail,
});
const digest = (s: string) => createHash("sha256").update(s).digest("hex");

function fragmentoSeguroDeDiagnostico(value: string | undefined): string {
  return (value ?? "")
    .replace(/\b\d{5,15}:[A-Za-z0-9_-]{20,}\b/g, "[token omitido]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[e-mail omitido]")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, (match) =>
      match.replace(/\D/g, "").length >= 8 ? "[telefone omitido]" : match,
    )
    .replace(/https?:\/\/\S+/gi, "[URL omitida]")
    .replace(/[\r\n\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/** Persist diagnostic codes/statuses, never arbitrary provider or database text. */
function diagnosticoSeguroDaFalha(error: unknown, eventId: string): string {
  const message = error instanceof Error ? error.message : "";
  if (/^telegram_[a-z0-9_]+$/i.test(message)) return message;

  const apiFailure = message.match(
    /^(telegram_api_http_\d{3})(?: \(Telegram (\d{3})\))?(?::\s*(.*))?$/i,
  );
  if (apiFailure) {
    const status = apiFailure[2] ? ` telegram_status=${apiFailure[2]}` : "";
    const detail = fragmentoSeguroDeDiagnostico(apiFailure[3]);
    return `${apiFailure[1]}${status}${detail ? `: ${detail}` : ""}`;
  }

  const operationFailure = message.match(/^(telegram_[a-z0-9_]+_failed):\s*(\d{3})(?:\s+(.*))?$/i);
  if (operationFailure) {
    const detail = fragmentoSeguroDeDiagnostico(operationFailure[3]);
    return `${operationFailure[1]} status=${operationFailure[2]}${detail ? `: ${detail}` : ""}`;
  }

  const name =
    error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(error.name)
      ? error.name
      : "UnknownError";
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z0-9_]{1,32}$/.test(error.code)
      ? ` code=${error.code}`
      : "";
  return `telegram_case_alert_internal_failure:${name}${code}:event=${eventId}`;
}

async function opened(row: EventRow, caseId: string): Promise<HandlerResult> {
  const pool = getRequestPool();
  const configuredResult = await pool.query<{
    group_setting_id: string;
    connection_id: string;
    telegram_bot_id: string;
    group_chat_id: string;
    display_name: string;
  }>(
    "select t.id::text group_setting_id,t.connection_id::text,s.telegram_bot_id,t.group_chat_id,s.display_name from config_aviso_de_caso a join telegram_team_group_settings t on t.organization_id=a.organization_id and t.id=a.telegram_group_setting_id join channel_sessions s on s.organization_id=t.organization_id and (s.id=t.connection_id or s.telegram_bot_connection_id=t.connection_id) and s.provider='telegram' where a.organization_id=$1 and a.destino_tipo='telegram' and a.ligado=true and t.case_alerts_enabled=true and t.membership_state='healthy' and t.membership_attested_at is not null and s.status='WORKING' and s.archived_at is null and exists(select 1 from telegram_bot_surface_capabilities x where x.organization_id=t.organization_id and x.connection_id in (t.connection_id,s.id,s.telegram_bot_connection_id) and x.surface='team_alerts' and x.capability='send_alerts')",
    [row.organization_id],
  );
  const configured = configuredResult.rows[0] ?? null;
  const current = await pool.query<{ status: string }>(
    "select status from agent_cases where organization_id=$1 and id=$2",
    [row.organization_id, caseId],
  );
  if (current.rows[0]?.status !== "awaiting_human")
    return result("skipped", "case_no_longer_awaiting_human");
  const caseInfoResult = await pool.query<{
    canal: string | null;
    titulo: string | null;
    contexto: string | null;
    bloqueio: string | null;
  }>(
    "select conv.channel canal,ac.title titulo,ac.summary contexto,ac.blocker bloqueio from agent_cases ac join conversations conv on conv.organization_id=ac.organization_id and conv.id=ac.conversation_id where ac.organization_id=$1 and ac.id=$2 limit 1",
    [row.organization_id, caseId],
  );
  const caseInfo = caseInfoResult.rows[0];
  if (!caseInfo) return result("skipped", "telegram_case_alert_case_missing");
  const client = await pool.connect();
  let deliveryId: string | null = null;
  let destination: typeof configured = null;
  try {
    await client.query("begin");
    // Serialize retries for a case so a changed destination cannot create a second alert.
    await client.query(
      "select pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text,0))",
      [row.organization_id, caseId],
    );
    const prior = await client.query<{
      id: string;
      status: string;
      error_code: string | null;
      updated_at: string;
      group_setting_id: string;
      connection_id: string;
      telegram_bot_id: string;
      group_chat_id: string;
      display_name: string;
    }>(
      "select d.id::text,d.status,d.error_code,d.updated_at::text,d.group_setting_id::text,d.connection_id::text,s.telegram_bot_id,t.group_chat_id,s.display_name from telegram_case_alert_deliveries d join telegram_team_group_settings t on t.organization_id=d.organization_id and t.id=d.group_setting_id join channel_sessions s on s.organization_id=d.organization_id and (s.id=d.connection_id or s.telegram_bot_connection_id=d.connection_id) and s.provider='telegram' where d.organization_id=$1 and d.case_id=$2 order by d.created_at asc limit 1 for update of d",
      [row.organization_id, caseId],
    );
    const previous = prior.rows[0];
    if (previous) {
      destination = {
        group_setting_id: previous.group_setting_id,
        connection_id: previous.connection_id,
        telegram_bot_id: previous.telegram_bot_id,
        group_chat_id: previous.group_chat_id,
        display_name: previous.display_name,
      };
      deliveryId = previous.id;
      if (previous.status === "sent" || previous.status === "cancelled") {
        await client.query("commit");
        return result("skipped", "telegram_case_alert_already_delivered");
      }
      if (previous.error_code === "telegram_send_ambiguous") {
        await client.query("commit");
        return result("skipped", "telegram_case_alert_delivery_ambiguous");
      }
      if (
        previous.status === "sending" &&
        Date.now() - Date.parse(previous.updated_at) < 5 * 60_000
      ) {
        await client.query("commit");
        return result("skipped", "telegram_case_alert_in_progress");
      }
    } else {
      if (!configured) {
        await client.query("commit");
        return result("skipped", "telegram_case_alert_not_configured");
      }
      destination = configured;
      const inserted = await client.query<{ id: string }>(
        "insert into telegram_case_alert_deliveries(organization_id,case_id,group_setting_id,connection_id,status) values($1,$2,$3,$4,'pending') returning id::text",
        [row.organization_id, caseId, destination.group_setting_id, destination.connection_id],
      );
      deliveryId = inserted.rows[0]?.id ?? null;
    }
    if (!deliveryId || !destination) {
      await client.query("rollback");
      return retry("telegram_delivery_row_missing");
    }
    const eligibility = await client.query<{ ok: boolean }>(
      "select (t.case_alerts_enabled=true and s.status='WORKING' and s.archived_at is null and exists(select 1 from telegram_bot_surface_capabilities x where x.organization_id=t.organization_id and x.connection_id in (t.connection_id,s.id,s.telegram_bot_connection_id) and x.surface='team_alerts' and x.capability='send_alerts')) as ok from telegram_team_group_settings t join channel_sessions s on s.organization_id=t.organization_id and (s.id=t.connection_id or s.telegram_bot_connection_id=t.connection_id) and s.provider='telegram' where t.organization_id=$1 and t.id=$2 and t.membership_state='healthy' and t.membership_attested_at is not null and exists(select 1 from config_aviso_de_caso a where a.organization_id=t.organization_id and a.destino_tipo='telegram' and a.telegram_group_setting_id=t.id and a.ligado=true)",
      [row.organization_id, destination.group_setting_id],
    );
    if (!eligibility.rows[0]?.ok) {
      await client.query(
        "update telegram_case_alert_deliveries set status='cancelled',error_code='destination_unavailable',updated_at=now() where id=$1",
        [deliveryId],
      );
      await client.query("commit");
      return result("skipped", "telegram_case_alert_destination_unavailable");
    }
    const claimed = await client.query(
      "update telegram_case_alert_deliveries set status='sending',attempts=least(attempts+1,10),error_code=null,updated_at=now() where id=$1 and organization_id=$2 and status in ('pending','failed','sending') and attempts<10 returning id",
      [deliveryId, row.organization_id],
    );
    if (!claimed.rowCount) {
      await client.query("commit");
      return result("skipped", "telegram_case_alert_retry_limit");
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  if (!deliveryId || !destination) return retry("telegram_delivery_claim_failed");
  const callbacks = [
    {
      id: randomUUID(),
      token: randomBytes(24).toString("base64url"),
      action: "guide_reply",
      label: "Orientar resposta ao cliente",
      caseId,
    },
    {
      id: randomUUID(),
      token: randomBytes(24).toString("base64url"),
      action: "guide_question",
      label: "Orientar pergunta ao cliente",
      caseId,
    },
    {
      id: randomUUID(),
      token: randomBytes(24).toString("base64url"),
      action: "list_open",
      label: "Ver casos abertos",
      caseId: null,
    },
    {
      id: randomUUID(),
      token: randomBytes(24).toString("base64url"),
      action: "list_closed",
      label: "Ver casos fechados",
      caseId: null,
    },
  ];
  try {
    for (const c of callbacks)
      await pool.query(
        "insert into telegram_case_interactions(id,organization_id,connection_id,group_setting_id,update_id,telegram_user_id,case_id,action,status,callback_token_hash,expires_at) values($1,$2,$3,$4,null,'0',$5,$6,'received',$7,now()+interval '7 days')",
        [
          c.id,
          row.organization_id,
          destination.connection_id,
          destination.group_setting_id,
          c.caseId,
          c.action,
          digest(c.token),
        ],
      );
    const sent = await telegramAdapter.sendSystemInteractiveMessage({
      organizationId: row.organization_id,
      sessionRef: destination.telegram_bot_id,
      chatId: destination.group_chat_id,
      beforeSend: async () => {
        const eligibilityNow = await pool.query<{
          case_status: string;
          eligible: boolean;
        }>(
          "select ac.status as case_status,exists(select 1 from telegram_team_group_settings t join channel_sessions s on s.organization_id=t.organization_id and (s.id=t.connection_id or s.telegram_bot_connection_id=t.connection_id) and s.provider='telegram' where t.organization_id=ac.organization_id and t.id=$3 and t.connection_id=$4 and t.group_chat_id=$6 and t.case_alerts_enabled=true and t.membership_state='healthy' and t.membership_attested_at is not null and s.telegram_bot_id=$5 and s.status='WORKING' and s.archived_at is null and exists(select 1 from telegram_bot_surface_capabilities x where x.organization_id=t.organization_id and x.connection_id in (t.connection_id,s.id,s.telegram_bot_connection_id) and x.surface='team_alerts' and x.capability='send_alerts') and exists(select 1 from config_aviso_de_caso a where a.organization_id=t.organization_id and a.destino_tipo='telegram' and a.telegram_group_setting_id=t.id and a.ligado=true)) as eligible from agent_cases ac where ac.organization_id=$1 and ac.id=$2",
          [
            row.organization_id,
            caseId,
            destination.group_setting_id,
            destination.connection_id,
            destination.telegram_bot_id,
            destination.group_chat_id,
          ],
        );
        const latest = eligibilityNow.rows[0];
        if (!latest || latest.case_status !== "awaiting_human") throw new Error(PRE_SEND_DENIED);
        if (!latest.eligible) throw new Error(PRE_SEND_INELIGIBLE);
      },
      text: formatTelegramCaseAlertCard({
        ...caseInfo,
        caseId,
      }),
      inlineKeyboard: [
        callbacks.slice(0, 2).map((c) => ({ text: c.label, callbackData: c.token })),
        callbacks.slice(2).map((c) => ({ text: c.label, callbackData: c.token })),
      ],
    });
    await pool.query(
      "update telegram_case_alert_deliveries set status='sent',message_id=$2,sent_at=now(),updated_at=now() where id=$1",
      [deliveryId, sent.messageId],
    );
    await pool.query(
      "update telegram_case_interactions set group_message_id=$2 where id=any($1::uuid[])",
      [callbacks.map((c) => c.id), sent.messageId],
    );
    return result("ok", "telegram_case_alert_sent");
  } catch (error) {
    const detail = error instanceof Error ? error.message : "telegram_send_failed";
    if (detail === PRE_SEND_DENIED) {
      // The guard prevented the external effect, so cancellation and callback
      // expiry must commit together before the event can be consumed as skipped.
      let cleanup: PoolClient;
      try {
        cleanup = await pool.connect();
      } catch {
        return retry("telegram_case_alert_pre_send_cleanup_connection_failed");
      }
      try {
        await cleanup.query("begin");
        await cleanup.query(
          "update telegram_case_interactions set status='expired',consumed_at=now() where id=any($1::uuid[]) and status='received'",
          [callbacks.map((c) => c.id)],
        );
        const cancelled = await cleanup.query(
          "update telegram_case_alert_deliveries set status='cancelled',error_code='pre_send_eligibility_lost',updated_at=now() where id=$1 and organization_id=$2 and status='sending' returning id",
          [deliveryId, row.organization_id],
        );
        if (cancelled.rowCount !== 1)
          throw new Error("telegram_case_alert_pre_send_cancel_row_missing");
        await cleanup.query("commit");
        return result("skipped", PRE_SEND_DENIED);
      } catch {
        await cleanup.query("rollback").catch(() => undefined);
        return retry("telegram_case_alert_pre_send_cleanup_persist_failed");
      } finally {
        cleanup.release();
      }
    }

    await pool
      .query(
        "update telegram_case_interactions set status='expired',consumed_at=now() where id=any($1::uuid[]) and status='received'",
        [callbacks.map((c) => c.id)],
      )
      .catch(() => undefined);
    const errorCode =
      detail === PRE_SEND_INELIGIBLE
        ? "pre_send_eligibility_temporarily_lost"
        : "telegram_send_failed";
    await pool
      .query(
        "update telegram_case_alert_deliveries set status='failed',error_code=$2,updated_at=now() where id=$1",
        [
          deliveryId,
          error instanceof FalhaDeEnvioDoCanal && error.resultadoExterno === "ambiguo"
            ? "telegram_send_ambiguous"
            : errorCode,
        ],
      )
      .catch(() => undefined);
    if (error instanceof FalhaDeEnvioDoCanal && error.resultadoExterno === "ambiguo") {
      return result("skipped", "telegram_case_alert_delivery_ambiguous");
    }
    return retry(diagnosticoSeguroDaFalha(error, row.id));
  }
}
async function handle(row: EventRow): Promise<HandlerResult> {
  const id = typeof row.payload?.case_id === "string" ? row.payload.case_id : row.entity_id;
  if (!id) return result("skipped", "case_id_missing");
  if (row.event_type === "ai.case_closed") {
    await getRequestPool().query(
      "update telegram_case_alert_deliveries set status='cancelled',updated_at=now() where organization_id=$1 and case_id=$2 and status='pending'",
      [row.organization_id, id],
    );
    return result("skipped", "telegram_case_alert_closed");
  }
  try {
    return await opened(row, id);
  } catch (error) {
    return retry(diagnosticoSeguroDaFalha(error, row.id));
  }
}

export const telegramCaseAlertHandler: EventHandler = {
  key: KEY,
  naOrgParada: "pula",
  events: ["ai.case_opened", "ai.case_closed"],
  handle,
};
