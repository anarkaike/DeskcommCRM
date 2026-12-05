# Rollback controlado da aplicação Telegram

Este procedimento é um plano operacional sujeito a ensaio. O script ainda não foi usado em banco persistente. **Não o execute em produção sem aprovação específica para a janela de rollback.** Não restaure backup antigo por cima do banco atual e não reverta/edite migrations aplicadas.

## Por que existe

A migration `20261129103100_9721_telegram_webhook_queue_retirement.sql` copia atualizações da fila legada para `webhook_events_log` e mantém `telegram_webhook_updates` no schema. A migration aditiva 9727 depois rekeya oito tabelas de extensão e seus RPCs para `channel_sessions.id`; a aplicação anterior, porém, consulta e escreve essas extensões pelo UUID legado de `telegram_bot_connections`. A tabela de fila existir não torna o rollback compatível por si só.

O rollback controlado tem duas operações SQL, ambas transacionais: primeiro `scripts/fork/telegram-restore-legacy-extension-ids.sql` rekeya as oito tabelas de extensão para `channel_sessions.telegram_bot_connection_id`, recria as FKs por alias e restaura RPCs de escrita por alias; depois `scripts/fork/telegram-rehydrate-legacy-queue.sql` copia apenas eventos ainda elegíveis para a fila antiga. Nenhum script remove, edita ou desmarca migrations aplicadas. Manter ingress e consumers pausados até os dois passos e as conferências terminarem.

O script `scripts/fork/telegram-rehydrate-legacy-queue.sql` é deliberadamente aditivo e fail-closed. Ele considera apenas eventos Telegram `received` válidos (`telegram.update.*`) e eventos `error` com marcador exato de deferred. Estados `processed`, `ignored`, `dead` e demais erros não são reintroduzidos. Para arquivo ainda `received`, o SQL também inspeciona o evento correspondente em `event_log`: `processing` aborta por possível consumidor ativo; `done` indica arquivo inconsistente após conclusão; `dead` exige revisão manual. Estados core `pending` e arquivo histórico sem evento correspondente podem seguir para validação do mapeamento. Eventos com sessão sem conexão canônica, update inválido ou payload divergente para o mesmo `(connection_id, update_id)` abortam a transação inteira. Reexecuções são idempotentes.

## Quando usar

Use somente se for necessário reverter o binário/aplicação para uma versão anterior à retirada da fila Telegram, depois que o novo código já recebeu eventos no core. Se o banco ainda não recebeu a migration 9721 nem eventos Telegram exclusivamente no event log, não há motivo para reidratar; confirme o estado do schema e do release primeiro.

Roll-forward é preferível. O script de restauração troca os IDs e FKs de volta ao contrato antigo sem reverter o histórico de migrations; ele não recupera payload removido pela política de retenção/privacidade do event log. Se encontrar linhas inválidas, ambiguidade ou conflitos, pare e investigue; não edite payload, não mude status e não force `ON CONFLICT` manualmente.

## Pré-condições obrigatórias

1. Aprovação do responsável para rollback do release e para executar SQL no banco alvo.
2. Identificar e registrar release atual/alvo, SHA da aplicação, SHA/schema migration, ambiente e organização/escopo afetados. Confirmar que o release alvo ainda espera `telegram_webhook_updates`.
3. Capturar backup/snapshot restaurável conforme o runbook de banco do ambiente e verificar que o snapshot terminou. Não imprimir nem registrar `DATABASE_URL` ou credenciais.
4. Pausar o processamento Telegram de toda a instalação e aguardar que nenhum consumer/job esteja com update em `processing`, em qualquer organização/bot. O SQL examina o arquivo global e falha se encontrar claim ativo; a pausa apenas do tenant que motivou o rollback não basta. Impedir novas gravações no arquivo durante a janela de cópia; os webhooks recusados devem poder ser reenviados pelo Telegram. **Não** chamar `deleteWebhook`, não definir `drop_pending_updates=true` e não apagar updates pendentes no Telegram.
5. Confirmar que ingress e consumers estão congelados, verificar a saúde do event log e comparar o conjunto de pendências/deferred esperado com o estado atual. Se não for possível estabelecer uma janela sem escrita, não executar.
6. Executar primeiro o ensaio completo em banco efêmero com cópia representativa e sem segredos/dados pessoais. Confirmar recuperação, idempotência, conflito, lacuna de mapeamento e reprocessamento antes de agendar operação real.

## Execução

Execute de um host com acesso administrativo autorizado ao banco alvo. Use `psql` com `ON_ERROR_STOP=1`; não inclua a URL/segredo no histórico do shell nem no log. Com ingress e consumers pausados, rode **nesta ordem**:

```sh
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 \
  -f scripts/fork/telegram-restore-legacy-extension-ids.sql

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 \
  -f scripts/fork/telegram-rehydrate-legacy-queue.sql
```

Cada script abre e confirma a própria transação. Não acrescente `--single-transaction`. Se o primeiro confirmar e o segundo falhar, continue com ingress/consumers pausados e não suba nenhuma versão; investigue e siga o runbook. Guarde a saída da consulta de reconciliação em local restrito: por status (`pending`/`deferred`), ela informa `candidate_count` e quantos desses registros estão presentes na fila legada após a inserção. O payload não é impresso.

Se o comando retornar qualquer erro, a transação é revertida. Preserve o erro diagnóstico e pare. Em particular:

- `telegram_rollback_candidate_invalid`: falta vínculo sessão→bot ou o evento/payload não satisfaz o contrato; corrija a causa no sistema de origem e reavalie a janela.
- `telegram_rollback_duplicate_candidates`: mais de uma linha do arquivo aponta para o mesmo bot/update; reconcilie as linhas antes de reidratar.
- `telegram_rollback_existing_update_conflict`: já há a mesma chave de update com organização, payload ou estado de fila divergente; não sobrescreva nenhuma das cópias.
- `telegram_legacy_rekey_mapping_missing_or_ambiguous`: a relação entre conexão e sessão não é única; não prossiga até reconciliar o mapeamento.
- `telegram_legacy_rekey_unique_collision`: a conversão de identificadores colide com uma chave única existente; preserve ambas as linhas e investigue.
- `telegram_rollback_event_processing_active`: aguarde o claim core terminar, confirme que consumidores/ingress continuam pausados e então reavalie o rollback.
- `telegram_rollback_event_completed_archive_open`: reconcilie o status do arquivo com o evento concluído antes de reidratar; não reenvie a atualização.
- `telegram_rollback_event_dead_letter_requires_review`: investigue o dead letter e decida a recuperação por evento, sem cópia automática para a fila antiga.

## Conferência e retorno ao serviço

1. Exija que cada `candidate_count` seja igual a `present_in_legacy_queue`. Investigue contagens ausentes ou inesperadas antes de subir a versão antiga.
2. Faça conferências agregadas da fila por organização/conexão/status e compare com o resumo do arquivo. Não copie conteúdo de payload para logs/tickets.
3. Confirme que os updates recuperados conservam `update_id`, tipo, payload, organização, tentativas e `received_at`; o script só adiciona registros e não altera linhas existentes.
4. Restaure primeiro a aplicação-alvo, mantenha ingress/consumers pausados e confira logs/health. Reative o consumer legado uma vez, monitore duplicidade/erros e só então retome o ingress. Não ligue em paralelo os consumers antigo e novo.
5. Observe a fila até não haver pendências anormais; confirme que eventos concluídos antes do rollback não foram reprocessados e que o retry do Telegram não criou mensagens duplicadas.
6. Registre release/SHA, migration state, contagens por status, horário de pausa/retomada, resultado e qualquer divergência no ledger operacional. Remova artefatos temporários segundo a política de retenção.

## Limites conhecidos / estado de validação

- O caminho só reidrata eventos que ainda estejam presentes e íntegros em `webhook_events_log.payload_parsed`.
- A identificação da conexão depende de `channel_sessions.telegram_bot_connection_id` e isolamento por organização.
- O ensaio automatizado em Postgres efêmero cobre rekey reverso das oito tabelas, reidratação pendente/deferred idempotente, mesma atualização em dois bots, RPC de bindings gravando pelo alias, estados core `processing`/`done`/`dead`, mapeamento ausente, conflito de payload e reaplicação da migration 9727 para roll-forward. Não ensaia congelamento de tráfego, fila real do Telegram, resposta de bot, operação multi-instância, rollback do binário antigo em runtime ou tempos de recuperação.
- Até executar ensaio ponta a ponta e ensaio operacional em ambiente segregado, rollback da aplicação Telegram continua **parcialmente comprovado**; prefira roll-forward e não anuncie reversibilidade operacional garantida.
