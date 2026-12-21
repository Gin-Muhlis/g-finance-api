import { z } from 'zod';

export const uuid = z.uuid();
export const kind = z.enum(['income', 'expense']);
export const draftInput = z.strictObject({
  walletId: uuid,
  categoryId: uuid,
  type: kind,
  amount: z.string().regex(/^\d{1,13}(\.\d{1,2})?$/).refine((value) => Number(value) > 0)
    .describe('Decimal string in the wallet currency, e.g. 35000.00'),
  transactionDate: z.iso.date().describe('Calendar date resolved with the user, YYYY-MM-DD'),
  description: z.string().max(500).optional(),
});
export const transactionList = z.strictObject({
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  type: z.enum(['income', 'expense', 'transfer']).optional(),
  walletId: uuid.optional(),
  categoryId: uuid.optional(),
  limit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).max(1000).default(0),
});
export const categoryList = z.strictObject({ type: kind });
export const draftStatus = z.strictObject({ draftId: uuid });
export const emptyInput = z.strictObject({});
