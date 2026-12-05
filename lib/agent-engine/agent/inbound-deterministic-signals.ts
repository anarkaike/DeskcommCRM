import {
  detectAmbiguousOptOut,
  detectHumanHandoffRequest,
  ehRespostaDeRobo,
  type MensagemDoHistorico,
} from "./human-handoff";
import { matchesHandoffKeyword } from "./agent-config";

export interface SinaisDeterministicosDoInbound {
  pedidoHumano: boolean;
  optOutAmbiguo: boolean;
}

/**
 * Avalia sinais textuais do conjunto pendente usando as mesmas regras do engine.
 * A palavra-chave configurada mantém precedência própria: ao contrário do pedido
 * genérico de humano, ela não passa pela guarda que reconhece respostas de robô.
 */
export function avaliarSinaisDeterministicosDoInbound(args: {
  mensagensPendentes: readonly string[];
  historico: readonly MensagemDoHistorico[];
  palavrasConfiguradas: readonly string[];
}): SinaisDeterministicosDoInbound {
  const pedidoHumano = args.mensagensPendentes.some(
    (texto) =>
      (detectHumanHandoffRequest(texto) && !ehRespostaDeRobo(texto, args.historico)) ||
      matchesHandoffKeyword(texto, args.palavrasConfiguradas),
  );

  return {
    pedidoHumano,
    optOutAmbiguo: args.mensagensPendentes.some(detectAmbiguousOptOut),
  };
}
