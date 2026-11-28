import { merchantConfigurationSchema, type ConfigurationRequest } from '@vaarg/shared';
import { ruleDefinition } from '../../src/commerce/merchant-configuration.js';
export const syntheticScope = {
  storeId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  country: 'FR',
  language: 'FR',
  currency: 'EUR',
};
export const syntheticMoney = { amount: '12.00', currencyCode: 'EUR' };
export function syntheticManifest(kind: 'ENGRAVING' | 'ACCESSORY' | 'BUNDLE' = 'ENGRAVING') {
  return merchantConfigurationSchema.parse({
    schemaVersion: 1,
    storeId: syntheticScope.storeId,
    revision: 'fixture-v1',
    rules: [
      {
        id: 'synthetic-rule',
        revision: 'r1',
        kind,
        title: 'Synthetic verified rule — tests only',
        mechanism: 'INDEPENDENT_LINES_V1',
        eligible: [
          { productId: 'gid://shopify/Product/1', variantIds: ['gid://shopify/ProductVariant/1'] },
        ],
        markets: [{ country: 'FR', language: 'FR', currency: 'EUR' }],
        slots: [
          {
            id: 'service',
            label: 'Synthetic service/accessory',
            required: true,
            choices: [
              {
                productId: 'gid://shopify/Product/2',
                variantId: 'gid://shopify/ProductVariant/2',
                label: 'Synthetic merchandise',
                price: syntheticMoney,
                units: 1,
              },
            ],
          },
        ],
        processingDays: { minimum: 2, maximum: 4 },
        ...(kind === 'ENGRAVING'
          ? {
              engraving: {
                serviceSlotId: 'service',
                allowedCharacters: 'ABC xyz',
                minimumLength: 1,
                maximumLength: 8,
                fonts: ['Synthetic Serif'],
                positions: ['Back'],
                fontRequired: true,
                positionRequired: true,
                attributeKeys: { text: 'Engraving', font: 'Font', position: 'Position' },
              },
            }
          : {}),
        verification: {
          state: 'VERIFIED',
          approvedBy: 'synthetic-operator-only',
          evidenceRef: 'fixture:not-merchant-evidence',
          verifiedAt: '2000-01-01T00:00:00Z',
          expiresAt: '2999-01-01T00:00:00Z',
          semantics: 'MERCHANT_FULFILLS_SERVICE_LINE_ATTRIBUTES_AND_INDEPENDENT_LINES',
        },
      },
    ],
  });
}
export function syntheticRequest(manifest = syntheticManifest()): ConfigurationRequest {
  return {
    ruleId: manifest.rules[0]!.id,
    revision: 'r1',
    definition: ruleDefinition(manifest.rules[0]!),
    expectedVersion: 1,
    base: {
      productId: 'gid://shopify/Product/1',
      variantId: 'gid://shopify/ProductVariant/1',
      quantity: 1,
      expectedPrice: syntheticMoney,
    },
    selections: [{ slotId: 'service', variantId: 'gid://shopify/ProductVariant/2' }],
    ...(manifest.rules[0]!.kind === 'ENGRAVING'
      ? { engraving: { text: 'ABC', font: 'Synthetic Serif', position: 'Back' } }
      : {}),
  };
}
