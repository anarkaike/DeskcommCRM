import { z } from 'zod';

/** Contrato mínimo para a resposta única de um lote: texto, sem mídia ou ações acessórias. */
export function telegramBatchTextOnlySchema(
  body: z.ZodTypeAny,
): z.ZodObject<{ body: z.ZodTypeAny }> {
  return z.strictObject({ body });
}

export function assertTelegramBatchResponseContract(input: {
  batchResponseOnly?: boolean;
  singleOutboundMessage?: boolean;
  returnExternalMessageId?: boolean;
  allowedToolNames?: readonly string[];
}): void {
  if (
    input.batchResponseOnly === true &&
    (input.singleOutboundMessage !== true ||
      input.returnExternalMessageId !== true ||
      input.allowedToolNames?.length !== 1 ||
      input.allowedToolNames[0] !== 'send_message')
  ) {
    throw new Error('telegram_batch_response_contract_invalid');
  }
}
