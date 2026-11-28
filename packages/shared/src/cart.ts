import { configurationRequestSchema } from './commerce-configuration.js';
import { z } from 'zod';

export const cartCreateRequestSchema = z.strictObject({});
export const cartIdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9:._-]{1,200}$/);
const money = z.strictObject({
  amount: z
    .string()
    .regex(/^\d+(\.\d+)?$/)
    .max(64),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
});
export const cartAddRequestSchema = z.strictObject({
  productId: z.string().regex(/^gid:\/\/shopify\/Product\/\d+$/),
  variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/),
  quantity: z.number().int().min(1).max(999),
  expectedPrice: money,
  expectedVersion: z.number().int().nonnegative().safe().optional(),
});
export type CartAddRequest = z.infer<typeof cartAddRequestSchema>;
const line = z.strictObject({
  lineRef: z.string().regex(/^[a-f0-9]{64}$/),
  productId: z.string().regex(/^gid:\/\/shopify\/Product\/\d+$/),
  variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/),
  title: z.string().max(512),
  variantTitle: z.string().max(512),
  handle: z.string().regex(/^[a-z0-9][a-z0-9-]{0,254}$/),
  quantity: z.number().int().positive().max(9999),
  available: z.boolean(),
  unitPrice: money,
  total: money,
  configuration: z
    .strictObject({
      ruleId: z.string(),
      revision: z.string(),
      title: z.string(),
      role: z.string(),
      valid: z.boolean(),
      processingDays: z.strictObject({ minimum: z.number(), maximum: z.number() }),
    })
    .optional(),
});
const ready = z
  .strictObject({
    status: z.literal('READY'),
    version: z.number().int().nonnegative().safe(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    lines: z.array(line).max(10000),
    subtotal: money,
    total: money,
    discounts: z
      .array(z.strictObject({ code: z.string().max(255), applicable: z.boolean() }))
      .max(250),
    warnings: z.array(z.enum(['STOCK_CHANGED', 'PRICE_CHANGED', 'PROVIDER_WARNING'])).max(3),
  })
  .refine(
    (value) =>
      value.subtotal.currencyCode === value.currency &&
      value.total.currencyCode === value.currency &&
      value.lines.every(
        (item) =>
          item.unitPrice.currencyCode === value.currency &&
          item.total.currencyCode === value.currency,
      ),
  );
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

const expectedVersion = z.number().int().nonnegative().safe();
const lineRef = z.string().regex(/^[a-f0-9]{64}$/);
export const cartChangeRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('UPDATE'),
    lineRef,
    quantity: z.number().int().min(1).max(999),
    expectedPrice: money,
    expectedVersion,
  }),
  z.strictObject({ action: z.literal('REMOVE'), lineRef, expectedVersion }),
  z.strictObject({ action: z.literal('CLEAR'), expectedVersion }),
]);
export type CartChangeRequest = z.infer<typeof cartChangeRequestSchema>;
export const checkoutRequestSchema = z.strictObject({ expectedVersion, expectedTotal: money });
export type CheckoutRequest = z.infer<typeof checkoutRequestSchema>;
export const checkoutResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('PREPARED'),
    attemptId: z.uuid(),
    checkoutUrl: z.url().startsWith('https://'),
    version: expectedVersion,
    warnings: z.array(z.enum(['PRICE_CHANGED', 'STOCK_CHANGED', 'PROVIDER_WARNING'])).max(3),
  }),
  z.strictObject({
    status: z.enum([
      'REJECTED',
      'EMPTY',
      'UNKNOWN',
      'STALE',
      'NOT_CONFIGURED',
      'CHECKOUT_UNAVAILABLE',
      'STOCK_CHANGED',
      'PRICE_CHANGED',
    ]),
  }),
]);

/** Proposals carry exact commercial terms, never provider cart/line authority. */
export const cartProposalCommandSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('CONFIGURE'), input: configurationRequestSchema }),
  z.strictObject({ type: z.literal('ADD'), input: cartAddRequestSchema }),
  z.strictObject({ type: z.literal('CHANGE'), input: cartChangeRequestSchema }),
  z.strictObject({ type: z.literal('CHECKOUT'), input: checkoutRequestSchema }),
  z.strictObject({
    type: z.literal('ENGRAVING'),
    productId: z.string().regex(/^gid:\/\/shopify\/Product\/\d+$/),
    variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/),
    text: z.string().min(1).max(120),
  }),
  z.strictObject({
    type: z.literal('BUNDLE'),
    variantIds: z
      .array(z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/))
      .min(2)
      .max(8),
  }),
]);
export const configurationQuoteSchema = z.strictObject({
  title: z.string().min(1).max(200),
  processingDays: z.strictObject({
    minimum: z.number().int().nonnegative(),
    maximum: z.number().int().nonnegative(),
  }),
  expiresAt: z.iso.datetime(),
  parts: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(200),
        variantId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/),
        quantity: z.number().int().positive(),
        unitPrice: money,
      }),
    )
    .min(2)
    .max(9),
});
export const cartProposalPayloadSchema = z.strictObject({
  configurationQuote: configurationQuoteSchema.optional(),
  expectedVersion,
  country: z.string().regex(/^[A-Z]{2}$/),
  language: z.string().regex(/^[A-Z]{2,3}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  command: cartProposalCommandSchema,
});
export const cartProposalRequestSchema = z.strictObject({
  expectedVersion,
  command: cartProposalCommandSchema,
});
export const cartProposalViewSchema = z.strictObject({
  proposalId: z.uuid(),
  expiresAt: z.iso.datetime(),
  payload: cartProposalPayloadSchema,
});
export const cartProposalResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('PROPOSED'), proposal: cartProposalViewSchema }),
  z.strictObject({
    status: z.enum([
      'STALE',
      'UNKNOWN',
      'NOT_CONFIGURED',
      'ENGRAVING_UNAVAILABLE',
      'COMPATIBILITY_UNKNOWN',
    ]),
  }),
]);
export const cartProposalConfirmationSchema = z.strictObject({
  proposalId: z.uuid(),
  confirmed: z.literal(true),
  payload: cartProposalPayloadSchema,
});
