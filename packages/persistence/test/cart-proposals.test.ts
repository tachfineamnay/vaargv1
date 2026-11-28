import { beforeEach, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { confirmCommercialProposal } from '../src/commerce/cart-proposals.js';
import { cartProposalConfirmationSchema } from '@vaarg/shared';
const db = vi.hoisted(() => ({
  active: true,
  visible: true,
  version: 7,
  confirmed: false,
  payload: {} as Record<string, unknown>,
}));
vi.mock('../src/commerce/scope.js', () => ({
  scopedStoreTransaction: async (
    _pool: unknown,
    _store: unknown,
    action: (client: unknown) => unknown,
  ) =>
    action({
      query: async (sql: string) => {
        if (sql.includes('SELECT 1 FROM visitor_sessions')) return { rowCount: db.active ? 1 : 0 };
        if (sql.includes('SELECT payload,status'))
          return {
            rows: db.visible
              ? [
                  {
                    payload: db.payload,
                    status: db.confirmed ? 'confirmed' : 'pending_confirmation',
                  },
                ]
              : [],
          };
        if (sql.includes('SELECT cart_version'))
          return { rows: [{ cart_version: String(db.version) }] };
        if (sql.includes('UPDATE action_proposals')) {
          db.confirmed = true;
          return { rowCount: 1 };
        }
        throw new Error('unexpected SQL');
      },
    }),
}));
const scope = {
  storeId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  country: 'FR',
  language: 'FR',
  currency: 'EUR',
};
const payload = {
  expectedVersion: 7,
  country: 'FR',
  language: 'FR',
  currency: 'EUR',
  command: {
    type: 'CHANGE' as const,
    input: { action: 'REMOVE' as const, lineRef: 'a'.repeat(64), expectedVersion: 7 },
  },
};
const request = () => ({
  proposalId: '33333333-3333-4333-8333-333333333333',
  confirmed: true as const,
  payload,
});
beforeEach(() => {
  db.active = true;
  db.visible = true;
  db.version = 7;
  db.confirmed = false;
  db.payload = structuredClone(payload);
});
it('requires literal explicit confirmation of the exact commercial payload', async () => {
  expect(cartProposalConfirmationSchema.safeParse({ ...request(), confirmed: false }).success).toBe(
    false,
  );
  await expect(
    confirmCommercialProposal({} as Pool, scope, { ...request(), confirmed: undefined }),
  ).rejects.toThrow();
  expect(
    await confirmCommercialProposal({} as Pool, scope, {
      ...request(),
      payload: { ...payload, expectedVersion: 8 },
    }),
  ).toBeNull();
  expect(db.confirmed).toBe(false);
  expect(await confirmCommercialProposal({} as Pool, scope, request())).toEqual(payload);
  expect(db.confirmed).toBe(true);
});
it('rejects stale proposals, inactive sessions, invisible/expired proposals and market substitution', async () => {
  db.version = 8;
  expect(await confirmCommercialProposal({} as Pool, scope, request())).toBeNull();
  db.version = 7;
  db.active = false;
  expect(await confirmCommercialProposal({} as Pool, scope, request())).toBeNull();
  db.active = true;
  db.visible = false;
  expect(await confirmCommercialProposal({} as Pool, scope, request())).toBeNull();
  db.visible = true;
  expect(
    await confirmCommercialProposal({} as Pool, { ...scope, country: 'US' }, request()),
  ).toBeNull();
});
it('allows a confirmed retry to reach the same application ledger key after its version advance', async () => {
  expect(await confirmCommercialProposal({} as Pool, scope, request())).toEqual(payload);
  db.version = 8;
  expect(await confirmCommercialProposal({} as Pool, scope, request())).toEqual(payload);
});

it('binds CONFIGURE definition, engraving, selected merchandise and quoted terms to exact explicit confirmation', async () => {
  const configuration = {
    ruleId: 'synthetic',
    revision: 'r1',
    definition: 'a'.repeat(64),
    expectedVersion: 7,
    base: {
      productId: 'gid://shopify/Product/1',
      variantId: 'gid://shopify/ProductVariant/1',
      quantity: 1,
      expectedPrice: { amount: '12.00', currencyCode: 'EUR' },
    },
    selections: [{ slotId: 'service', variantId: 'gid://shopify/ProductVariant/2' }],
    engraving: { text: 'ABC', font: 'Synthetic', position: 'Back' },
  };
  const configured = {
    ...payload,
    command: { type: 'CONFIGURE' as const, input: configuration },
    configurationQuote: {
      title: 'Synthetic service',
      processingDays: { minimum: 2, maximum: 4 },
      expiresAt: '2999-01-01T00:00:00Z',
      parts: [
        {
          label: 'Base',
          variantId: configuration.base.variantId,
          quantity: 1,
          unitPrice: configuration.base.expectedPrice,
        },
        {
          label: 'Service',
          variantId: 'gid://shopify/ProductVariant/2',
          quantity: 1,
          unitPrice: configuration.base.expectedPrice,
        },
      ],
    },
  };
  db.payload = structuredClone(configured);
  for (const changed of [
    {
      ...configured,
      command: { ...configured.command, input: { ...configuration, definition: 'b'.repeat(64) } },
    },
    {
      ...configured,
      command: {
        ...configured.command,
        input: { ...configuration, engraving: { ...configuration.engraving, text: 'BCA' } },
      },
    },
    {
      ...configured,
      configurationQuote: {
        ...configured.configurationQuote,
        processingDays: { minimum: 0, maximum: 0 },
      },
    },
  ])
    expect(
      await confirmCommercialProposal({} as Pool, scope, { ...request(), payload: changed }),
    ).toBeNull();
  expect(db.confirmed).toBe(false);
  expect(
    await confirmCommercialProposal({} as Pool, scope, { ...request(), payload: configured }),
  ).toEqual(configured);
});
