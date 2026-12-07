import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  assertTelegramBatchResponseContract,
  telegramBatchTextOnlySchema,
} from './batch-response-contract';

describe('contrato de resposta única do lote Telegram', () => {
  it('aceita somente o envio único com id externo e a ferramenta send_message', () => {
    expect(() =>
      assertTelegramBatchResponseContract({
        batchResponseOnly: true,
        singleOutboundMessage: true,
        returnExternalMessageId: true,
        allowedToolNames: ['send_message'],
      }),
    ).not.toThrow();
  });

  it.each([
    { singleOutboundMessage: false, returnExternalMessageId: true, allowedToolNames: ['send_message'] },
    { singleOutboundMessage: true, returnExternalMessageId: false, allowedToolNames: ['send_message'] },
    { singleOutboundMessage: true, returnExternalMessageId: true, allowedToolNames: ['send_message', 'open_human_case'] },
    { singleOutboundMessage: true, returnExternalMessageId: true, allowedToolNames: ['send_template'] },
  ])('recusa configuração incompleta ou com ferramenta adicional: %j', (input) => {
    expect(() => assertTelegramBatchResponseContract({ batchResponseOnly: true, ...input })).toThrow(
      'telegram_batch_response_contract_invalid',
    );
  });

  it('recusa argumentos de mídia na resposta ONE VOICE', () => {
    const schema = telegramBatchTextOnlySchema(z.string().min(1));
    expect(() =>
      schema.parse({ body: 'Resposta única', imagem_url: 'https://example.test/a.png' }),
    ).toThrow();
  });
});
