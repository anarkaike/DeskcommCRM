---
impacto: capacidade_nova
secao: adicionado
titulo: Follow-up correspondente mantém precedência sobre menu e atendimento humano
---

A decisão fenced do Telegram agora acompanha a ordem do pipeline compartilhado: quando a mensagem corresponde a follow-ups, eles mantêm o owner mesmo que os gates de menu ou atendimento humano estejam ativos. A RPC batch valida e preserva esses gates no receipt em vez de rejeitar a decisão. Mensagens sem follow-up continuam respeitando atendimento humano, menu e elegibilidade da IA.
