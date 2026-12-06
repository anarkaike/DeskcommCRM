---
impacto: capacidade_nova
secao: adicionado
titulo: Movimento de etapa grava trilha e evento na mesma transação
---

O movimento de um negócio agora grava a nova etapa, o evento `lead.stage_changed` e a atividade de timeline pelo mesmo writer transacional. O fluxo de follow-up Telegram usa esse writer dentro da transação protegida pela claim e registra o recibo da inscrição junto com a mudança.
