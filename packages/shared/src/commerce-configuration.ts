import { z } from 'zod';

const productId = z.string().regex(/^gid:\/\/shopify\/Product\/\d+$/);
const variantId = z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/);
const key = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const commercialMoneySchema = z.strictObject({
  amount: z.string().regex(/^\d{1,12}(\.\d{1,6})?$/),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
});
const market = z.strictObject({
  country: z.string().regex(/^[A-Z]{2}$/),
  language: z.string().regex(/^[A-Z]{2,3}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const merchandise = z.strictObject({
  productId,
  variantId,
  label: z.string().min(1).max(200),
  price: commercialMoneySchema,
  units: z.number().int().min(1).max(20),
});
const attributeKey = z
  .string()
  .min(1)
  .max(80)
  .refine((k) => !k.startsWith('_vaarg_'));
export const merchantRuleSchema = z
  .strictObject({
    id: key,
    revision: key,
    kind: z.enum(['ENGRAVING', 'ACCESSORY', 'BUNDLE']),
    title: z.string().min(1).max(200),
    mechanism: z.literal('INDEPENDENT_LINES_V1'),
    eligible: z
      .array(z.strictObject({ productId, variantIds: z.array(variantId).min(1).max(100) }))
      .min(1)
      .max(100),
    markets: z.array(market).min(1).max(100),
    slots: z
      .array(
        z.strictObject({
          id: key.refine((v) => v !== 'base'),
          label: z.string().min(1).max(200),
          required: z.boolean(),
          choices: z.array(merchandise).min(1).max(30),
        }),
      )
      .min(1)
      .max(8),
    processingDays: z.strictObject({
      minimum: z.number().int().min(0).max(365),
      maximum: z.number().int().min(0).max(365),
    }),
    engraving: z
      .strictObject({
        serviceSlotId: key,
        allowedCharacters: z.string().min(1).max(1000),
        minimumLength: z.number().int().min(1).max(120),
        maximumLength: z.number().int().min(1).max(120),
        fonts: z.array(z.string().min(1).max(80)).max(30),
        positions: z.array(z.string().min(1).max(80)).max(30),
        fontRequired: z.boolean(),
        positionRequired: z.boolean(),
        attributeKeys: z.strictObject({
          text: attributeKey,
          font: attributeKey,
          position: attributeKey,
        }),
      })
      .optional(),
    verification: z.discriminatedUnion('state', [
      z.strictObject({ state: z.literal('CONFIGURED') }),
      z.strictObject({
        state: z.literal('VERIFIED'),
        approvedBy: z.string().min(1).max(200),
        evidenceRef: z.string().min(1).max(500),
        verifiedAt: z.iso.datetime(),
        expiresAt: z.iso.datetime(),
        semantics: z.literal('MERCHANT_FULFILLS_SERVICE_LINE_ATTRIBUTES_AND_INDEPENDENT_LINES'),
      }),
    ]),
  })
  .superRefine((r, ctx) => {
    const invalid = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (new Set(r.slots.map((s) => s.id)).size !== r.slots.length) invalid('Duplicate slot');
    for (const slot of r.slots)
      if (new Set(slot.choices.map((c) => c.variantId)).size !== slot.choices.length)
        invalid('Duplicate merchandise');
    if (r.processingDays.minimum > r.processingDays.maximum) invalid('Invalid processing interval');
    if ((r.kind === 'ENGRAVING') !== Boolean(r.engraving))
      invalid('Engraving mechanism required only for engraving');
    if (r.engraving) {
      const e = r.engraving;
      const service = r.slots.find((s) => s.id === e.serviceSlotId);
      if (service?.choices.some((c) => r.eligible.some((e) => e.variantIds.includes(c.variantId))))
        invalid('Service merchandise must be distinct from eligible base variants');
      if (!service?.required || service.choices.some((c) => Number(c.price.amount) <= 0))
        invalid('Paid required service merchandise required');
      if (
        e.minimumLength > e.maximumLength ||
        (e.fontRequired && !e.fonts.length) ||
        (e.positionRequired && !e.positions.length)
      )
        invalid('Invalid engraving rules');
      if (new Set(Object.values(e.attributeKeys)).size !== 3) invalid('Duplicate attribute keys');
    }
    if (
      r.verification.state === 'VERIFIED' &&
      Date.parse(r.verification.verifiedAt) >= Date.parse(r.verification.expiresAt)
    )
      invalid('Invalid verification interval');
  });
export type MerchantRule = z.infer<typeof merchantRuleSchema>;
export const merchantConfigurationSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    storeId: z.uuid(),
    revision: key,
    rules: z.array(merchantRuleSchema).max(200),
  })
  .superRefine((m, ctx) => {
    if (new Set(m.rules.map((r) => r.id)).size !== m.rules.length)
      ctx.addIssue({ code: 'custom', message: 'One current revision per rule required' });
  });
export type MerchantConfiguration = z.infer<typeof merchantConfigurationSchema>;
export const configurationRequestSchema = z.strictObject({
  ruleId: key,
  revision: key,
  definition: z.string().regex(/^[a-f0-9]{64}$/),
  expectedVersion: z.number().int().nonnegative().safe(),
  base: z.strictObject({
    productId,
    variantId,
    quantity: z.number().int().min(1).max(99),
    expectedPrice: commercialMoneySchema,
  }),
  selections: z.array(z.strictObject({ slotId: key, variantId })).max(8),
  engraving: z
    .strictObject({
      text: z.string().min(1).max(240),
      font: z.string().max(80).optional(),
      position: z.string().max(80).optional(),
    })
    .optional(),
});
export type ConfigurationRequest = z.infer<typeof configurationRequestSchema>;
export const confirmedConfigurationSchema = z.strictObject({
  confirmed: z.literal(true),
  configuration: configurationRequestSchema,
});
export const configurationOptionsRequestSchema = z.strictObject({ productId, variantId });
// Public view has no operator identity or private evidence reference. Only verified,
// current, market-scoped and live-price-checked rules may populate this response.
export const configurationOptionsSchema = z.strictObject({
  base: z.strictObject({ productId, variantId, price: commercialMoneySchema }).optional(),
  rules: z
    .array(
      z.strictObject({
        ...merchantRuleSchema.shape,
        definition: z.string().regex(/^[a-f0-9]{64}$/),
        verification: z.strictObject({ state: z.literal('VERIFIED'), expiresAt: z.iso.datetime() }),
      }),
    )
    .max(200),
});
