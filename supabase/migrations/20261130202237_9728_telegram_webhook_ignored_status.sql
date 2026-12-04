-- manifest: Mantém updates Telegram ignorados distintos de mensagens processadas e de falhas no arquivo durável compartilhado.

-- Upgrade aditivo: `ignored` é terminal como `processed`; leitores de retry
-- continuam buscando somente `received` e `error`.
alter table public.webhook_events_log
  drop constraint if exists webhook_events_log_status_check;

alter table public.webhook_events_log
  add constraint webhook_events_log_status_check
    check (status = any (array['received'::text, 'processed'::text, 'ignored'::text, 'error'::text, 'dead'::text]));
