impacto: alteracao_de_schema
secao: corrigido
titulo: Telegram reaproveita o arquivo durável de webhooks do core
---

Updates pendentes da fila Telegram antiga são migrados para `webhook_events_log`, com deduplicação por update e preservação de estados processados, adiados e esgotados. O cron dedicado foi removido; o replay e a ativação usam o processamento compartilhado do core.
