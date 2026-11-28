import { z } from 'zod';

export const cartCreateRequestSchema = z.strictObject({});
export const cartIdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9:._-]{1,200}$/);
const money = z.strictObject({ amount: z.string().regex(/^\d+(\.\d+)?$/).max(64), currencyCode: z.string().regex(/^[A-Z]{3}$/) });
export const cartAddRequestSchema = z.strictObject({ productId: z.string().regex(/^gid:\/\/shopify\/Product\/\d+$/), variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/), quantity: z.number().int().min(1).max(999), expectedPrice: money });
export type CartAddRequest = z.infer<typeof cartAddRequestSchema>;
const line = z.strictObject({
  lineRef: z.string().regex(/^[a-f0-9]{64}$/),
  productId: z.string().regex(/^gid:\/\/shopify\/Product\/\d+$/),
  variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/),
  title: z.string().max(512), variantTitle: z.string().max(512),
  handle: z.string().regex(/^[a-z0-9][a-z0-9-]{0,254}$/),
  quantity: z.number().int().positive().max(9999), available: z.boolean(), unitPrice: money, total: money,
});
const ready = z.strictObject({ status: z.literal('READY'), version: z.number().int().nonnegative().safe(), currency: z.string().regex(/^[A-Z]{3}$/), lines: z.array(line).max(10000), subtotal: money, total: money, discounts: z.array(z.strictObject({ code: z.string().max(255), applicable: z.boolean() })).max(250), warnings: z.array(z.enum(['STOCK_CHANGED', 'PRICE_CHANGED', 'PROVIDER_WARNING'])).max(3) }).refine(value => value.subtotal.currencyCode === value.currency && value.total.currencyCode === value.currency && value.lines.every(item => item.unitPrice.currencyCode === value.currency && item.total.currencyCode === value.currency));
export const cartViewSchema = z.discriminatedUnion('status', [
  ready,
  z.strictObject({ status: z.literal('EMPTY') }),
  z.strictObject({ status: z.literal('UNKNOWN') }),
  z.strictObject({ status: z.literal('EXPIRED') }),
  z.strictObject({ status: z.literal('STALE') }),
  z.strictObject({ status: z.literal('CONFLICT') }),
  z.strictObject({ status: z.literal('NOT_CONFIGURED') }),
  z.strictObject({ status: z.literal('UNAVAILABLE') }),
  z.strictObject({ status: z.literal('QUANTITY_INVALID') }),
  z.strictObject({ status: z.literal('PRICE_CHANGED'), currentPrice: money }),
  z.strictObject({ status: z.literal('REJECTED') }),
]);
export type CartView = z.infer<typeof cartViewSchema>;
