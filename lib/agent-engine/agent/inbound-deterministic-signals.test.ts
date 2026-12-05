import { describe, expect, it } from "vitest";

import { avaliarSinaisDeterministicosDoInbound } from "./inbound-deterministic-signals";

describe("avaliarSinaisDeterministicosDoInbound", () => {
  it("detecta pedido explícito de atendimento humano", () => {
    expect(
      avaliarSinaisDeterministicosDoInbound({
        mensagensPendentes: ["Quero falar com uma pessoa, por favor"],
        historico: [],
        palavrasConfiguradas: [],
      }).pedidoHumano,
    ).toBe(true);
  });

  it("não escala um pedido que faz parte da opção numerada enviada pelo bot", () => {
    const mensagem = "1 - Falar com um atendente\n2 - Continuar";

    expect(
      avaliarSinaisDeterministicosDoInbound({
        mensagensPendentes: [mensagem],
        historico: [],
        palavrasConfiguradas: [],
      }).pedidoHumano,
    ).toBe(false);
  });

  it("mantém palavra-chave configurada como gatilho mesmo quando a frase parece automação", () => {
    const mensagem = "Quero falar com uma pessoa";
    const historico = [
      {
        direction: "outbound" as const,
        body: "Olá, aqui é um assistente virtual",
        sent_at: "2026-12-05T12:00:00Z",
      },
      { direction: "inbound" as const, body: mensagem, sent_at: "2026-12-05T12:00:20Z" },
    ];

    expect(
      avaliarSinaisDeterministicosDoInbound({
        mensagensPendentes: [mensagem],
        historico,
        palavrasConfiguradas: ["pessoa"],
      }).pedidoHumano,
    ).toBe(true);
  });

  it("avalia opt-out ambíguo em qualquer mensagem pendente sem confundir uma pergunta comum", () => {
    const resultado = avaliarSinaisDeterministicosDoInbound({
      mensagensPendentes: ["Olá", "pare de me mandar mensagem"],
      historico: [],
      palavrasConfiguradas: [],
    });
    const pergunta = avaliarSinaisDeterministicosDoInbound({
      mensagensPendentes: ["posso parar para almoçar?"],
      historico: [],
      palavrasConfiguradas: [],
    });

    expect(resultado.optOutAmbiguo).toBe(true);
    expect(pergunta.optOutAmbiguo).toBe(false);
  });
});
