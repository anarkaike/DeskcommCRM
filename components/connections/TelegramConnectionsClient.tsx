"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/hooks/i18n/useT";
import { usePacingKnobs } from "@/hooks/channels/usePacingKnobs";
import { AntiBanSheet } from "@/components/connections/AntiBanSheet";
import { apiClient } from "@/lib/api/client";
import { ApiError } from "@/lib/api/types";
import {
  ArrowsClockwise,
  ChatCircle,
  Gear,
  PaperPlaneTilt,
  Pause,
  Plugs,
  Play,
  Plus,
  Robot,
  ShieldCheck,
  Trash,
  UsersThree,
} from "@/lib/ui/icons";
import { TelegramOperatorLinks } from "@/components/connections/TelegramOperatorLinks";
import { TelegramGroupsSheet } from "@/components/connections/TelegramGroupsSheet";
import { ChannelAiAccess } from "@/components/connections/ChannelAiAccess";

type Surface = "inbox" | "team_alerts" | "human_cases" | "agent_tools" | "mini_app";
type Binding = { surface: Surface; capabilities: string[] };
type Bot = {
  id: string;
  channel_session_id: string | null;
  telegram_bot_id: string;
  bot_username: string | null;
  display_name: string;
  token_last4: string;
  status: "draft" | "configured" | "active" | "paused" | "disconnected" | "error";
  created_at: string;
  bindings: Binding[];
  restored?: boolean;
};
type Health = {
  health: "healthy" | "degraded" | "not_active";
  pending_update_count: number | null;
  app_pending_update_count: number | null;
  last_error_at: string | null;
  webhook_matches: boolean;
  webhook_target_host: string | null;
  allowed_updates: string[];
  webhook_delivery_error_code: string | null;
  missing_webhook_updates: string[];
  checked_at: string;
};
type ApiEnvelope<T> = { data: T };

function erroTelegramParaExibicao(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const diagnostico = `HTTP ${error.status}; ${error.code}; ID: ${error.requestId}`;
    // Proxies can return arbitrary HTML/text instead of the API envelope; never show that body.
    return error.semEnvelope ? `${fallback} (${diagnostico})` : `${error.message} (${diagnostico})`;
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return `${fallback} A solicitação expirou. Atualize a tela antes de tentar novamente.`;
  }
  if (error instanceof TypeError) {
    return `${fallback} Não foi possível alcançar a API; verifique a conexão.`;
  }
  return fallback;
}

type CapabilityOption = { key: string; title: string; detail: string; defaultOn?: boolean };
type SurfaceOption = {
  key: Surface;
  title: string;
  detail: string;
  icon: typeof ChatCircle;
  capabilities: CapabilityOption[];
};

const SURFACES: SurfaceOption[] = [
  {
    key: "inbox",
    title: "Atendimento na Inbox",
    detail: "Receber mensagens e permitir respostas humanas.",
    icon: ChatCircle,
    capabilities: [
      {
        key: "receive_messages",
        title: "Receber mensagens",
        detail: "Abrir conversas recebidas no CRM.",
        defaultOn: true,
      },
      {
        key: "human_replies",
        title: "Respostas humanas",
        detail: "Permitir que atendentes respondam por este bot.",
        defaultOn: true,
      },
      {
        key: "ai_replies",
        title: "Respostas automáticas de IA",
        detail: "A IA poderá enviar respostas neste canal.",
      },
      {
        key: "group_messages",
        title: "Mensagens de grupos",
        detail:
          "Permite descobrir grupos por updates; cada grupo continua bloqueado até habilitação explícita.",
      },
    ],
  },
  {
    key: "team_alerts",
    title: "Avisos de casos",
    detail: "Permite enviar avisos de casos humanos a grupos configurados.",
    icon: PaperPlaneTilt,
    capabilities: [
      {
        key: "send_alerts",
        title: "Enviar avisos de casos",
        detail: "Os avisos só são enviados para grupos autorizados em Conexões.",
        defaultOn: true,
      },
    ],
  },
  {
    key: "human_cases",
    title: "Casos humanos",
    detail:
      "Operadores pareados podem consultar casos abertos e registrar respostas pelo Telegram.",
    icon: ChatCircle,
    capabilities: [
      {
        key: "read_cases",
        title: "Consultar casos",
        detail: "Listar casos humanos da organização e ver seus detalhes.",
        defaultOn: true,
      },
      {
        key: "reply_to_cases",
        title: "Responder casos",
        detail: "Registrar conclusão ou pedir informação ao cliente; o agente continua o fluxo.",
      },
    ],
  },
];

type Selection = Record<Surface, string[]>;

function padraoInicial(): Selection {
  return {
    inbox: ["receive_messages", "human_replies"],
    team_alerts: [],
    human_cases: [],
    agent_tools: [],
    mini_app: [],
  };
}

function selecaoDe(bindings: Binding[]): Selection {
  const selection = padraoInicial();
  for (const surface of SURFACES) {
    const editableCapabilities = new Set(surface.capabilities.map((capability) => capability.key));
    selection[surface.key] = (
      bindings.find((binding) => binding.surface === surface.key)?.capabilities ?? []
    ).filter((capability) => editableCapabilities.has(capability));
  }
  return selection;
}

export function TelegramConnectionsClient() {
  const t = useT();
  const [bots, setBots] = useState<Bot[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [lifecycleConnectionId, setLifecycleConnectionId] = useState<string | null>(null);
  const [healthConnectionId, setHealthConnectionId] = useState<string | null>(null);
  const [healthByBot, setHealthByBot] = useState<Record<string, Health>>({});
  const [selectedBot, setSelectedBot] = useState<Bot | null>(null);
  const [selection, setSelection] = useState<Selection>(padraoInicial);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [groupsBot, setGroupsBot] = useState<Bot | null>(null);
  const [pacingSessionId, setPacingSessionId] = useState<string | null>(null);
  // Uma leitura anterior não pode sobrescrever a lista após uma mutação mais nova.
  const botListRequestRevision = useRef(0);
  const pacingItems = usePacingKnobs().data?.items ?? [];

  const fetchBots = useCallback(
    () => apiClient.get<ApiEnvelope<{ bots: Bot[] }>>("/api/v1/channels/telegram"),
    [],
  );

  const load = useCallback(
    async (quiet = false) => {
      const revision = ++botListRequestRevision.current;
      if (quiet) setRefreshing(true);
      try {
        const response = await fetchBots();
        if (revision === botListRequestRevision.current) {
          setBots(response.data.bots);
          setLoadError(null);
        }
      } catch (error) {
        if (revision === botListRequestRevision.current) {
          setLoadError(
            erroTelegramParaExibicao(error, t("Não foi possível carregar as conexões Telegram.")),
          );
        }
      } finally {
        if (revision === botListRequestRevision.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [fetchBots, t],
  );

  useEffect(() => {
    let cancelled = false;
    const revision = ++botListRequestRevision.current;
    void fetchBots()
      .then((response) => {
        if (!cancelled && revision === botListRequestRevision.current) {
          setBots(response.data.bots);
          setLoadError(null);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled && revision === botListRequestRevision.current) {
          setLoadError(
            erroTelegramParaExibicao(error, t("Não foi possível carregar as conexões Telegram.")),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fetchBots, t]);

  const activeCount = useMemo(() => bots.filter((bot) => bot.status === "active").length, [bots]);

  function editSettings(bot: Bot) {
    setSelectedBot(bot);
    setSelection(selecaoDe(bot.bindings));
    setSettingsOpen(true);
  }

  async function addBot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setConnecting(true);
    try {
      const response = await apiClient.post<ApiEnvelope<{ bot: Bot }>>(
        "/api/v1/channels/telegram",
        {
          display_name: name,
          token,
        },
      );
      if (response.data.bot.restored) {
        setName("");
        setToken("");
        toast.success(
          t(
            "Sessão restaurada na mesma conexão. Histórico e permissões foram preservados; revise o card e reative o bot.",
          ),
        );
        await load(true);
        return;
      }
      const created = { ...response.data.bot, bindings: [] };
      botListRequestRevision.current += 1;
      setBots((current) => [created, ...current]);
      setName("");
      setToken("");
      setSelectedBot(created);
      setSelection(padraoInicial());
      setSettingsOpen(true);
      toast.success(t("Token validado e conexão registrada. Configure os usos deste bot."));
    } catch (error) {
      toast.error(
        erroTelegramParaExibicao(error, t("Não foi possível validar ou registrar o bot.")),
      );
    } finally {
      setConnecting(false);
    }
  }

  function setSurfaceEnabled(surface: Surface, enabled: boolean) {
    setSelection((current) => ({
      ...current,
      [surface]: enabled
        ? current[surface].length > 0
          ? current[surface]
          : (SURFACES.find((item) => item.key === surface)
              ?.capabilities.filter((capability) => capability.defaultOn)
              .map((capability) => capability.key) ?? [])
        : [],
    }));
  }

  function toggleCapability(surface: Surface, capability: string, enabled: boolean) {
    setSelection((current) => ({
      ...current,
      [surface]: enabled
        ? Array.from(new Set([...current[surface], capability]))
        : current[surface].filter(
            (item) =>
              item !== capability &&
              !(capability === "receive_messages" && item === "group_messages"),
          ),
    }));
  }

  async function saveSettings() {
    if (!selectedBot) return;
    setSavingSettings(true);
    try {
      const bindings = SURFACES.flatMap((surface) => {
        const capabilities = selection[surface.key];
        return capabilities.length ? [{ surface: surface.key, capabilities }] : [];
      });
      await apiClient.patch("/api/v1/channels/telegram", {
        connection_id: selectedBot.id,
        bindings,
      });
      botListRequestRevision.current += 1;
      toast.success(t("Usos e capacidades salvos."));
      setSettingsOpen(false);
      await load(true);
    } catch (error) {
      toast.error(
        erroTelegramParaExibicao(error, t("Não foi possível salvar as configurações do bot.")),
      );
    } finally {
      setSavingSettings(false);
    }
  }

  async function runLifecycle(
    bot: Bot,
    action: "activate" | "pause" | "reactivate" | "disconnect" | "delete",
  ) {
    if (
      action === "delete" &&
      !window.confirm(t("Excluir este bot e remover seu webhook do Telegram?"))
    )
      return;
    setLifecycleConnectionId(bot.id);
    try {
      const result = await apiClient.patch<
        ApiEnvelope<{ webhook_removed?: boolean; warning_code?: string | null }>
      >("/api/v1/channels/telegram", { action, connection_id: bot.id });
      botListRequestRevision.current += 1;
      if (action === "delete" && result.data.warning_code) {
        toast.warning(
          t(
            result.data.webhook_removed === false
              ? "Bot arquivado, mas o Telegram pode ainda apontar para o webhook."
              : "Bot arquivado, mas o CRM não confirmou o fim da operação.",
          ),
          { description: result.data.warning_code },
        );
      } else {
        toast.success(
          t(
            {
              activate: "Bot ativado e webhook registrado.",
              reactivate: "Bot reativado e webhook registrado.",
              pause: "Bot pausado; updates pendentes foram preservados.",
              disconnect: "Bot desconectado do Telegram; o cadastro foi preservado.",
              delete: "Bot excluído e webhook removido.",
            }[action],
          ),
        );
      }
      await load(true);
    } catch (error) {
      toast.error(
        erroTelegramParaExibicao(error, t("Não foi possível alterar o estado do bot Telegram.")),
      );
    } finally {
      setLifecycleConnectionId(null);
    }
  }

  async function checkHealth(bot: Bot) {
    setHealthConnectionId(bot.id);
    try {
      const result = await apiClient.get<ApiEnvelope<Health>>(
        `/api/v1/channels/telegram/${bot.id}/health`,
      );
      setHealthByBot((current) => ({ ...current, [bot.id]: result.data }));
    } catch (error) {
      toast.error(
        erroTelegramParaExibicao(
          error,
          t("Não foi possível consultar a saúde do webhook Telegram."),
        ),
      );
    } finally {
      setHealthConnectionId(null);
    }
  }

  return (
    <div className="flex w-full min-w-0 flex-col gap-4" data-testid="telegram-connections">
      {pacingSessionId !== null && (
        <AntiBanSheet
          item={pacingItems.find((item) => item.channel_session.id === pacingSessionId) ?? null}
          canWrite
          onClose={() => setPacingSessionId(null)}
        />
      )}
      <Card className="min-w-0 overflow-hidden border-accent/20 bg-gradient-to-r from-accent-soft via-surface to-surface p-4 sm:p-5 md:p-7">
        <div className="grid min-w-0 grid-cols-[3.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-3 lg:grid-cols-[3.5rem_minmax(0,1fr)_auto]">
          <div className="flex size-14 items-center justify-center rounded-xl bg-accent text-accent-foreground shadow-sm">
            <PaperPlaneTilt size={27} weight="fill" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-semibold tracking-[0.14em] text-accent uppercase">
              {t("Canais · conexões")}
            </p>
            <h2 className="mt-1 text-xl font-semibold tracking-tight text-text md:text-2xl">
              Telegram
            </h2>
            <p className="mt-1 max-w-2xl text-sm break-words text-text-muted">
              {t("Conecte bots independentes e escolha onde cada um poderá ser usado.")}
            </p>
          </div>
          <Badge className="col-start-2 w-fit self-start lg:col-start-3" variant="outline">
            {t("Bots do Telegram")}
          </Badge>
        </div>
      </Card>

      <div className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
        <Stat
          label={t("Bots cadastrados")}
          value={String(bots.length).padStart(2, "0")}
          detail={t("Tokens validados")}
        />
        <Stat
          label={t("Bots ativos")}
          value={String(activeCount).padStart(2, "0")}
          detail={t("Recebimento ativo")}
        />
      </div>

      <Card className="w-full min-w-0 p-3 sm:p-4 md:p-6">
        <div className="mb-4 flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold tracking-[0.14em] text-accent uppercase">
              {t("Conexões e configurações")}
            </p>
            <h3 className="mt-1 text-lg font-semibold break-words text-text">
              {t("Bots de Telegram desta organização")}
            </h3>
            <p className="mt-1 text-sm break-words text-text-muted">
              {t("Cada bot tem credencial e usos configurados separadamente.")}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            className="shrink-0"
            onClick={() => void load(true)}
            disabled={refreshing}
          >
            <ArrowsClockwise
              size={16}
              aria-hidden="true"
              className={refreshing ? "animate-spin" : undefined}
            />
            {refreshing ? t("Atualizando…") : t("Atualizar")}
          </Button>
        </div>

        <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(16rem,1fr)]">
          <div className="flex min-h-56 min-w-0 flex-col gap-3" aria-busy={loading || refreshing}>
            {loading ? (
              <p role="status" className="py-10 text-center text-sm text-text-muted">
                {t("Carregando conexões…")}
              </p>
            ) : (
              <>
                {loadError ? (
                  <div
                    role="alert"
                    className="flex flex-col items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <p className="text-sm text-destructive">{loadError}</p>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void load(true)}
                      disabled={refreshing}
                    >
                      {refreshing ? t("Atualizando…") : t("Tentar novamente")}
                    </Button>
                  </div>
                ) : null}
                {bots.length === 0 && !loadError ? (
                  <div className="flex min-w-0 flex-1 flex-col items-center justify-center rounded-lg border border-dashed border-border px-4 py-10 text-center sm:px-6">
                    <div className="flex size-12 items-center justify-center rounded-xl bg-accent-soft text-accent">
                      <PaperPlaneTilt size={22} aria-hidden="true" />
                    </div>
                    <h5 className="mt-3 font-semibold text-text">{t("Nenhum bot cadastrado")}</h5>
                    <p className="mt-1 max-w-md text-sm break-words text-text-muted">
                      {t("Valide um token do BotFather para começar a configurar a conexão.")}
                    </p>
                  </div>
                ) : null}
                {bots.map((bot) => (
                  <article
                    key={bot.id}
                    className="w-full min-w-0 rounded-lg border border-border bg-surface p-3 sm:p-4"
                  >
                    <div className="flex items-start gap-3">
                      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
                        <Robot size={19} aria-hidden="true" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <h5 className="min-w-0 font-semibold break-words text-text">
                            {bot.display_name}
                          </h5>
                          <Badge
                            className="shrink-0"
                            variant={bot.status === "active" ? "secondary" : "outline"}
                          >
                            {t(
                              {
                                draft: "Token validado",
                                configured: "Configurado",
                                active: "Ativo",
                                paused: "Pausado",
                                disconnected: "Desconectado",
                                error: "Erro",
                              }[bot.status],
                            )}
                          </Badge>
                        </div>
                      </div>
                    </div>
                    <div className="mt-3 flex min-w-0 flex-col gap-1 pl-[52px]">
                      <p className="text-sm break-words text-text-muted">
                        {bot.bot_username ? `@${bot.bot_username}` : t("Bot Telegram")} ·{" "}
                        {t("token termina em")} {bot.token_last4}
                      </p>
                      <p className="text-xs break-words text-text-muted">
                        {bot.bindings.length
                          ? bot.bindings
                              .map(
                                (binding) =>
                                  SURFACES.find((surface) => surface.key === binding.surface)
                                    ?.title ?? binding.surface,
                              )
                              .join(" · ")
                          : t("Nenhuma superfície selecionada")}
                      </p>
                    </div>
                    <p className="mt-3 min-w-0 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs break-words text-text">
                      {bot.status === "active"
                        ? t(
                            "Webhook conectado; as atualizações são armazenadas para processamento idempotente.",
                          )
                        : t("Bot ainda não está recebendo atualizações Telegram.")}
                    </p>
                    {bot.status === "active" && bot.channel_session_id ? (
                      <div className="mt-3">
                        <ChannelAiAccess channelId={bot.channel_session_id} phoneTesting={false} />
                      </div>
                    ) : null}
                    {bot.status === "active" ? (
                      <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="w-11 px-0 sm:w-auto sm:px-3"
                          aria-label={t("Verificar webhook")}
                          title={t("Verificar webhook")}
                          disabled={healthConnectionId === bot.id}
                          onClick={() => void checkHealth(bot)}
                        >
                          <ArrowsClockwise
                            size={16}
                            aria-hidden="true"
                            className={healthConnectionId === bot.id ? "animate-spin" : undefined}
                          />
                          <span className="hidden sm:inline">
                            {healthConnectionId === bot.id
                              ? t("Verificando…")
                              : t("Verificar webhook")}
                          </span>
                        </Button>
                        {(() => {
                          const health = healthByBot[bot.id];
                          if (!health) return null;
                          return (
                            <span
                              className="min-w-0 text-xs break-words text-text-muted"
                              role="status"
                            >
                              {health.health === "healthy"
                                ? `${t("Webhook confirmado")} · Telegram: ${health.pending_update_count ?? 0} ${t("updates pendentes")} · CRM: ${health.app_pending_update_count ?? 0} ${t("na fila")}`
                                : t("Webhook com problema. Revise a URL e a entrega no Telegram.")}
                              {health.webhook_target_host
                                ? ` · ${t("Destino")}: ${health.webhook_target_host}`
                                : ` · ${t("Destino do webhook desconhecido")}`}
                              {(health.allowed_updates ?? []).length
                                ? ` · ${t("Updates")}: ${(health.allowed_updates ?? []).join(", ")}`
                                : ` · ${t("Sem updates permitidos")}`}
                              {(health.missing_webhook_updates ?? []).length
                                ? ` · ${t("Faltam updates")}: ${(health.missing_webhook_updates ?? []).join(", ")}`
                                : ""}
                              {health.webhook_delivery_error_code
                                ? ` · ${t("Falha de entrega")}: ${t(health.webhook_delivery_error_code)}`
                                : ""}
                              {health.last_error_at
                                ? ` · ${t("Último erro")}: ${new Date(health.last_error_at).toLocaleString()}`
                                : ""}
                            </span>
                          );
                        })()}
                      </div>
                    ) : null}
                    <div className="mt-4 grid min-w-0 grid-cols-[repeat(auto-fit,minmax(2.75rem,1fr))] items-center gap-2 border-t border-border pt-3 sm:flex sm:flex-wrap">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="w-full min-w-0 px-0 sm:w-auto sm:px-3"
                        onClick={() => editSettings(bot)}
                        disabled={lifecycleConnectionId === bot.id}
                        aria-label={t("Configurações do bot")}
                        title={t("Configurar")}
                      >
                        <Gear size={16} aria-hidden="true" />
                        <span className="hidden sm:inline">{t("Configurar")}</span>
                      </Button>
                      {bot.channel_session_id ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setPacingSessionId(bot.channel_session_id)}
                          disabled={
                            !pacingItems.some(
                              (item) => item.channel_session.id === bot.channel_session_id,
                            )
                          }
                        >
                          <ShieldCheck size={16} aria-hidden="true" />
                          {t("Proteção de envio")}
                        </Button>
                      ) : null}
                      <TelegramOperatorLinks
                        botId={bot.id}
                        botName={bot.display_name}
                        active={
                          bot.status === "active" &&
                          bot.bindings.some(
                            (binding) =>
                              binding.surface === "human_cases" &&
                              binding.capabilities.includes("read_cases") &&
                              binding.capabilities.includes("reply_to_cases"),
                          )
                        }
                      />
                      {bot.status === "active" &&
                      bot.channel_session_id &&
                      bot.bindings.some((binding) =>
                        binding.capabilities.includes("group_messages"),
                      ) ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="w-full min-w-0 px-0 sm:w-auto sm:px-3"
                          onClick={() => setGroupsBot(bot)}
                          aria-label={t("Grupos e comunidades")}
                          title={t("Grupos e comunidades")}
                        >
                          <UsersThree size={16} aria-hidden="true" />
                          <span className="hidden sm:inline">{t("Grupos e comunidades")}</span>
                        </Button>
                      ) : null}
                      <div className="col-span-full flex min-w-0 flex-wrap items-center gap-1 sm:ml-auto sm:gap-2 sm:border-l sm:border-border sm:pl-2">
                        {bot.status === "active" ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="w-11 flex-none px-0 sm:w-auto sm:flex-initial sm:px-3"
                            aria-label={t("Pausar")}
                            title={t("Pausar")}
                            disabled={lifecycleConnectionId === bot.id}
                            onClick={() => void runLifecycle(bot, "pause")}
                          >
                            <Pause size={16} aria-hidden="true" />
                            <span className="hidden sm:inline">{t("Pausar")}</span>
                          </Button>
                        ) : null}
                        {bot.status === "configured" ? (
                          <Button
                            type="button"
                            size="sm"
                            className="w-11 flex-none px-0 sm:w-auto sm:flex-initial sm:px-3"
                            aria-label={t("Ativar")}
                            title={t("Ativar")}
                            disabled={lifecycleConnectionId === bot.id}
                            onClick={() => void runLifecycle(bot, "activate")}
                          >
                            <Play size={16} aria-hidden="true" />
                            <span className="hidden sm:inline">{t("Ativar")}</span>
                          </Button>
                        ) : null}
                        {bot.status === "paused" ||
                        bot.status === "disconnected" ||
                        bot.status === "error" ? (
                          <Button
                            type="button"
                            size="sm"
                            className="w-11 flex-none px-0 sm:w-auto sm:flex-initial sm:px-3"
                            aria-label={t("Reativar")}
                            title={t("Reativar")}
                            disabled={lifecycleConnectionId === bot.id}
                            onClick={() => void runLifecycle(bot, "reactivate")}
                          >
                            <ArrowsClockwise size={16} aria-hidden="true" />
                            <span className="hidden sm:inline">{t("Reativar")}</span>
                          </Button>
                        ) : null}
                        {bot.status !== "disconnected" ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="w-11 flex-none px-0 sm:w-auto sm:flex-initial sm:px-3"
                            aria-label={t("Desconectar")}
                            title={t("Desconectar")}
                            disabled={lifecycleConnectionId === bot.id}
                            onClick={() => void runLifecycle(bot, "disconnect")}
                          >
                            <Plugs size={16} aria-hidden="true" />
                            <span className="hidden sm:inline">{t("Desconectar")}</span>
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          className="w-11 flex-none px-0 sm:w-auto sm:flex-initial sm:px-3"
                          aria-label={t("Excluir")}
                          title={t("Excluir")}
                          disabled={lifecycleConnectionId === bot.id}
                          onClick={() => void runLifecycle(bot, "delete")}
                        >
                          <Trash size={16} aria-hidden="true" />
                          <span className="hidden sm:inline">{t("Excluir")}</span>
                        </Button>
                      </div>
                    </div>
                  </article>
                ))}
              </>
            )}
          </div>

          <form
            className="flex w-full min-w-0 flex-col gap-4 rounded-lg border border-border p-3 sm:p-4"
            onSubmit={(event) => void addBot(event)}
          >
            <div className="flex items-start gap-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
                <Plus size={18} aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h4 className="font-semibold break-words text-text">
                  {t(bots.length === 0 ? "Adicionar bot" : "Adicionar outro bot")}
                </h4>
                <p className="mt-0.5 text-sm text-text-muted">
                  {t("A conexão é validada com o Telegram antes de ser salva.")}
                </p>
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="telegram-bot-name">{t("Nome para identificar o bot")}</Label>
              <Input
                id="telegram-bot-name"
                className="w-full min-w-0"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={80}
                required
                placeholder={t("Ex.: Atendimento da clínica")}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="telegram-bot-token">{t("Token do bot")}</Label>
              <Input
                id="telegram-bot-token"
                className="w-full min-w-0"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                type="password"
                autoComplete="new-password"
                required
                placeholder={t("Cole aqui o token criado no BotFather")}
              />
              <p className="text-xs leading-relaxed text-text-muted">
                {t(
                  "O token será validado e armazenado cifrado. Ele não volta a ser exibido depois de salvar.",
                )}
              </p>
            </div>
            <Button
              type="submit"
              disabled={connecting || !name.trim() || !token.trim()}
              className="mt-auto w-full"
            >
              <Plus size={17} aria-hidden="true" />
              {connecting ? t("Validando token…") : t("Validar e adicionar bot")}
            </Button>
          </form>
        </div>
      </Card>

      <Dialog
        open={settingsOpen}
        onOpenChange={(open) => {
          // A gravação já foi enviada; fechar por Escape ou clique externo não a cancela.
          if (open || !savingSettings) setSettingsOpen(open);
        }}
      >
        <DialogContent className="max-w-2xl" disableCloseButton={savingSettings}>
          <DialogHeader>
            <DialogTitle>
              {t("Configurações do bot")}
              {selectedBot ? ` · ${selectedBot.display_name}` : ""}
            </DialogTitle>
            <DialogDescription>
              {t(
                "Escolha as superfícies e capacidades que ficam reservadas para esta conexão. Isso não concede cargos nem acesso acima das permissões atuais do usuário.",
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[60dvh] space-y-3 overflow-y-auto pr-1">
            {SURFACES.map((surface) => {
              const Icon = surface.icon;
              const enabled = selection[surface.key].length > 0;
              return (
                <section key={surface.key} className="rounded-lg border border-border p-3">
                  <label className="flex cursor-pointer items-start gap-3">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(event) => setSurfaceEnabled(surface.key, event.target.checked)}
                      className="mt-1 size-4 accent-accent focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-2 focus-visible:outline-hidden"
                    />
                    <Icon className="mt-0.5 shrink-0 text-accent" size={18} aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium text-text">{t(surface.title)}</span>
                      <span className="mt-0.5 block text-xs text-text-muted">
                        {t(surface.detail)}
                      </span>
                    </span>
                  </label>
                  {enabled && (
                    <div className="mt-3 ml-7 grid gap-2 border-l-2 border-accent/20 pl-3 sm:grid-cols-2">
                      {surface.capabilities.map((capability) => (
                        <label
                          key={capability.key}
                          className="flex cursor-pointer items-start gap-2 rounded-md bg-surface p-2 text-sm"
                        >
                          <input
                            type="checkbox"
                            checked={selection[surface.key].includes(capability.key)}
                            onChange={(event) =>
                              toggleCapability(surface.key, capability.key, event.target.checked)
                            }
                            className="mt-0.5 size-4 accent-accent focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-2 focus-visible:outline-hidden"
                          />
                          <span>
                            <span className="block font-medium text-text">
                              {t(capability.title)}
                            </span>
                            <span className="mt-0.5 block text-xs text-text-muted">
                              {t(capability.detail)}
                            </span>
                          </span>
                        </label>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
          <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-text">
            {t(
              "Grupos precisam de habilitação e permissão explícitas e não acionam IA. Casos humanos exigem pareamento de cada operador com uma conta ativa do CRM; o código expira em cinco minutos. Campanhas proativas, ferramentas de agente e Mini Apps permanecem desativadas.",
            )}
          </p>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setSettingsOpen(false)}
              disabled={savingSettings}
            >
              {t("Cancelar")}
            </Button>
            <Button
              type="button"
              onClick={() => void saveSettings()}
              disabled={savingSettings || !selectedBot}
            >
              {savingSettings ? t("Salvando…") : t("Salvar configurações")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {groupsBot ? (
        <TelegramGroupsSheet connectionId={groupsBot.id} onClose={() => setGroupsBot(null)} />
      ) : null}
    </div>
  );
}

function Stat({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <Card className="grid min-w-0 grid-cols-[2.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1 p-3 sm:grid-cols-[2.5rem_minmax(0,2fr)_minmax(0,1fr)] sm:gap-y-0 sm:p-4">
      <div className="row-span-2 flex size-10 items-center justify-center rounded-lg bg-accent-soft text-accent sm:row-span-1">
        <PaperPlaneTilt size={18} aria-hidden="true" />
      </div>
      <div className="min-w-0">
        <p className="text-xs leading-snug break-words text-text-muted">{label}</p>
        <p className="text-xl leading-tight font-semibold text-text">{value}</p>
      </div>
      <span className="col-start-2 min-w-0 text-xs break-words text-text-muted sm:col-start-auto sm:text-right">
        {detail}
      </span>
    </Card>
  );
}
