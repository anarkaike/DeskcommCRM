---
impacto: nada_mudou
secao: alterado
titulo: A base registra a origem dos eventos filhos de mensagens Telegram
---

A base de dados passa a registrar a relação entre a mensagem recebida pelo Telegram e o evento derivado dela quando há um claim válido. Isso prepara a integração para reconhecer a origem desse evento durante a futura ativação do processamento claim-aware. Esta entrega, isoladamente, não muda o fluxo de atendimento nem ativa um novo consumer.
