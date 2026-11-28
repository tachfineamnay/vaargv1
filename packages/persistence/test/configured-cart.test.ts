import { beforeEach, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { createCartApplication } from '../src/commerce/cart-application.js';
import { createCartReferenceCipher } from '../src/commerce/cart-reference.js';
import { createShopifyCart } from '../src/commerce/shopify-cart.js';
import {
  syntheticManifest,
  syntheticRequest,
  syntheticScope as scope,
  syntheticMoney as money,
} from './support/merchant-fixtures.js';
import {
  configurationEngine,
  loadMerchantConfiguration,
  ruleDefinition,
} from '../src/commerce/merchant-configuration.js';

// PASS_SIMULATED application tests: in-memory ledger port, actual Shopify adapter
// and synthetic HTTP transport. These DO NOT validate PostgreSQL SQL/RLS/fencing.
const db = vi.hoisted(() => ({
  version: 1,
  reference: 'gid://shopify/Cart/synthetic?key=secret',
  operations: new Map<
    string,
    {
      id: string;
      kind: string;
      payload: string;
      status: string;
      baseline?: string;
      expected?: string;
    }
  >(),
  attempts: 0,
  effects: 0,
}));
vi.mock('../src/commerce/cart-operations.js', () => ({
  readCartReference: vi.fn(async () => ({
    cartLinkId: '33333333-3333-4333-8333-333333333333',
    version: db.version,
    reference: db.reference,
    pending: [...db.operations.values()].some((o) =>
      ['PENDING', 'EXECUTING', 'UNKNOWN'].includes(o.status),
    ),
  })),
  claimCartOperation: vi.fn(async (_pool, _scope, input) => {
    const prior = db.operations.get(input.idempotencyKey);
    const payload = JSON.stringify(input.payload);
    if (prior)
      return {
        status: prior.payload === payload ? prior.status : 'CONFLICT',
        operationId: prior.id,
      };
    if (
      [...db.operations.values()].some((o) =>
        ['PENDING', 'EXECUTING', 'UNKNOWN'].includes(o.status),
      )
    )
      return { status: 'BUSY' };
    const id = input.idempotencyKey;
    db.operations.set(id, { id, kind: input.kind, payload, status: 'PENDING' });
    return { status: 'CLAIMED', operationId: id };
  }),
  startCartOperation: vi.fn(async (_pool, _scope, id) => {
    const op = db.operations.get(id)!;
    if (op.status !== 'PENDING') return { status: 'PENDING' };
    op.status = 'EXECUTING';
    return { status: 'EXECUTING', fence: 1 };
  }),
  recordCartEffect: vi.fn(async (_pool, _scope, id, _owner, _fence, baseline, expected) => {
    const op = db.operations.get(id)!;
    op.baseline = baseline;
    op.expected = expected;
    db.effects++;
    return true;
  }),
  finishCartOperation: vi.fn(async (_pool, _scope, id, _owner, _fence, outcome) => {
    db.operations.get(id)!.status = outcome.status;
    if (outcome.status === 'APPLIED') db.version++;
    return true;
  }),
  cartRecoveryOperation: vi.fn(
    async () => [...db.operations.values()].find((o) => o.status === 'UNKNOWN')?.id ?? null,
  ),
  reconcileCartOperation: vi.fn(async (_pool, _scope, id, observed) => {
    const op = db.operations.get(id)!;
    if (!op.expected || observed !== op.expected || op.baseline === observed) return 'UNKNOWN';
    op.status = 'APPLIED';
    db.version++;
    return 'APPLIED';
  }),
  abandonUnknownCartCreation: vi.fn(async () => false),
}));
vi.mock('../src/commerce/scope.js', () => ({
  scopedStoreTransaction: vi.fn(async (_pool, _store, action) =>
    action({
      query: async (sql: string) => {
        if (sql.includes('INSERT INTO checkout_attempts')) db.attempts++;
        return { rowCount: 1, rows: [] };
      },
    }),
  ),
}));

type Node = {
  id: string;
  quantity: number;
  attributes: { key: string; value: string }[];
  cost: { totalAmount: typeof money };
  merchandise: {
    id: string;
    title: string;
    availableForSale: boolean;
    price: typeof money;
    product: { id: string; title: string; handle: string };
  };
};
function fixture(manifest = syntheticManifest()) {
  let nodes: Node[] = [];
  let calls = 0;
  let lost = false;
  let partial = false;
  let stock = true;
  let amount = '12.00';
  const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as {
      query: string;
      variables: {
        id: string;
        lines: {
          merchandiseId: string;
          id: string;
          quantity: number;
          attributes: Node['attributes'];
        }[];
        lineIds: string[];
      };
    };
    let data: unknown;
    if (req.query.includes('node(id:') && !req.query.includes('cartLines')) {
      const number = req.variables.id.split('/').at(-1)!;
      data = {
        localization: { country: { currency: { isoCode: 'EUR' } } },
        node: {
          __typename: 'ProductVariant',
          id: req.variables.id,
          availableForSale: stock,
          requiresComponents: false,
          quantityAvailable: 20,
          quantityRule: { minimum: 1, maximum: 20, increment: 1 },
          price: { ...money, amount },
          product: { id: `gid://shopify/Product/${number}`, requiresSellingPlan: false },
        },
      };
    } else if (req.query.includes('cartLines')) {
      calls++;
      expect(db.effects).toBeGreaterThan(0);
      const op = req.query.includes('cartLinesAdd(')
        ? 'cartLinesAdd'
        : req.query.includes('cartLinesUpdate(')
          ? 'cartLinesUpdate'
          : 'cartLinesRemove';
      if (op === 'cartLinesAdd')
        for (const [index, l] of req.variables.lines.entries()) {
          if (partial && index > 0) continue;
          const number = l.merchandiseId.split('/').at(-1)!;
          nodes.push({
            id: `gid://shopify/CartLine/${nodes.length + 1}`,
            quantity: l.quantity,
            attributes: l.attributes,
            cost: { totalAmount: money },
            merchandise: {
              id: l.merchandiseId,
              title: 'Synthetic',
              availableForSale: true,
              price: money,
              product: {
                id: `gid://shopify/Product/${number}`,
                title: 'Synthetic',
                handle: 'synthetic',
              },
            },
          });
        }
      if (op === 'cartLinesUpdate')
        for (const l of req.variables.lines)
          nodes.find((n) => n.id === l.id)!.quantity = l.quantity;
      if (op === 'cartLinesRemove')
        nodes = nodes.filter((n) => !req.variables.lineIds.includes(n.id));
      if (lost) throw new Error('synthetic connection loss');
      data = { [op]: { cart: { id: db.reference }, userErrors: [], warnings: [] } };
    } else
      data = {
        localization: { country: { currency: { isoCode: 'EUR' } } },
        cart: {
          id: db.reference,
          checkoutUrl: 'https://example.myshopify.com/checkouts/synthetic',
          updatedAt: '2026-01-01T00:00:00Z',
          totalQuantity: nodes.reduce((n, l) => n + l.quantity, 0),
          buyerIdentity: { countryCode: 'FR' },
          discountCodes: [],
          cost: { subtotalAmount: money, totalAmount: money },
          lines: { nodes, pageInfo: { hasNextPage: false, endCursor: null } },
        },
      };
    return Response.json(
      { data, extensions: { context: { country: 'FR', language: 'FR' } } },
      { headers: { 'x-shopify-api-version': '2026-10' } },
    );
  };
  const shop = createShopifyCart(
    { domain: 'example.myshopify.com', token: 'synthetic', apiVersion: '2026-10' },
    { expectedCurrency: 'EUR', rateLimiter: { acquire: async () => undefined }, fetcher },
  );
  if (shop.status !== 'READY') throw new Error('fixture');
  const service = createCartApplication({
    pool: {} as Pool,
    port: shop.port,
    cipher: createCartReferenceCipher('v1', Buffer.alloc(32, 7)),
    lineKey: Buffer.alloc(32, 7),
    checkoutHosts: ['example.myshopify.com'],
    merchantConfiguration: manifest,
  });
  return {
    service,
    nodes: () => nodes,
    calls: () => calls,
    disconnect: (p = false) => {
      lost = true;
      partial = p;
    },
    stock: (value: boolean) => {
      stock = value;
    },
    price: (value: string) => {
      amount = value;
    },
  };
}
beforeEach(() => {
  db.operations.clear();
  db.version = 1;
  db.attempts = 0;
  db.effects = 0;
});
it.each(['ENGRAVING', 'ACCESSORY', 'BUNDLE'] as const)(
  'executes verified %s through actual cart application and synthetic Shopify HTTP, reads configured lines and prepares checkout',
  async (kind) => {
    const manifest = syntheticManifest(kind);
    const f = fixture(manifest);
    const input = syntheticRequest(manifest);
    const options = await f.service.configurationOptions(scope, {
      productId: input.base.productId,
      variantId: input.base.variantId,
    });
    expect(options.rules).toHaveLength(1);
    expect(JSON.stringify(options)).not.toContain('synthetic-operator-only');
    const result = await f.service.configure(scope, 'configured', {
      confirmed: true,
      configuration: input,
    });
    expect(result.status).toBe('READY');
    expect(f.calls()).toBe(1);
    expect(f.nodes()).toHaveLength(2);
    if (result.status !== 'READY') throw new Error('cart');
    expect(result.lines.every((l) => l.configuration?.valid)).toBe(true);
    if (kind === 'ENGRAVING')
      expect(f.nodes()[1]!.attributes).toContainEqual({ key: 'Engraving', value: 'ABC' });
    expect(
      (await f.service.configure(scope, 'configured', { confirmed: true, configuration: input }))
        .status,
    ).toBe('READY');
    expect(f.calls()).toBe(1);
    const checkout = await f.service.prepareCheckout(scope, {
      expectedVersion: result.version,
      expectedTotal: money,
    });
    expect(checkout.status).toBe('PREPARED');
    const base = result.lines.find((l) => l.configuration?.role === 'base')!;
    expect(
      (
        await f.service.change(scope, 'group-update', {
          action: 'UPDATE',
          lineRef: base.lineRef,
          quantity: 2,
          expectedPrice: money,
          expectedVersion: result.version,
        })
      ).status,
    ).toBe('READY');
    expect(f.nodes().map((l) => l.quantity)).toEqual([2, 2]);
    expect(
      (
        await f.service.change(scope, 'group-remove', {
          action: 'REMOVE',
          lineRef: base.lineRef,
          expectedVersion: db.version,
        })
      ).status,
    ).toBe('READY');
    expect(f.nodes()).toHaveLength(0);
  },
);
it('rejects unverified, expired, wrong-store/market, incompatible, missing-required and arbitrary engraving without dispatch', async () => {
  const configured = syntheticManifest();
  configured.rules[0]!.verification = { state: 'CONFIGURED' };
  const expired = syntheticManifest();
  if (expired.rules[0]!.verification.state === 'VERIFIED')
    expired.rules[0]!.verification.expiresAt = '2001-01-01T00:00:00Z';
  const wrongStore = syntheticManifest();
  wrongStore.storeId = '44444444-4444-4444-8444-444444444444';
  for (const manifest of [configured, expired, wrongStore]) {
    const f = fixture(manifest);
    expect(
      (
        await f.service.configure(
          scope,
          `rejected-${manifest.storeId}-${manifest.rules[0]!.verification.state}`,
          { confirmed: true, configuration: syntheticRequest(manifest) },
        )
      ).status,
    ).not.toBe('READY');
    expect(f.calls()).toBe(0);
  }
  const good = syntheticManifest();
  const f = fixture(good);
  const input = syntheticRequest(good);
  for (const [index, configuration] of [
    { ...input, selections: [] },
    {
      ...input,
      selections: [{ slotId: 'service', variantId: 'gid://shopify/ProductVariant/999' }],
    },
    { ...input, engraving: { text: 'FORBIDDEN', font: 'Synthetic Serif', position: 'Back' } },
    { ...input, definition: '0'.repeat(64) },
  ].entries())
    expect(
      (await f.service.configure(scope, `invalid-${index}`, { confirmed: true, configuration }))
        .status,
    ).not.toBe('READY');
  expect(f.calls()).toBe(0);
  expect(() =>
    configurationEngine(good, Buffer.alloc(32)).plan(
      { ...scope, country: 'DE', cartLinkId: 'x' },
      input,
      'key',
    ),
  ).toThrow();
  await expect(
    f.service.configure(scope, 'no-confirm', { confirmed: false, configuration: input }),
  ).rejects.toThrow();
});
it('reconciles complete configured effects after lost response, never partial multi-line effects; no blind retry', async () => {
  const f = fixture();
  f.disconnect();
  const input = syntheticRequest();
  expect(
    (await f.service.configure(scope, 'lost', { confirmed: true, configuration: input })).status,
  ).toBe('UNKNOWN');
  expect(
    (await f.service.configure(scope, 'lost', { confirmed: true, configuration: input })).status,
  ).toBe('UNKNOWN');
  expect(f.calls()).toBe(1);
  expect((await f.service.refresh(scope)).status).toBe('READY');
  db.operations.clear();
  db.version = 1;
  const partial = fixture();
  partial.disconnect(true);
  expect(
    (await partial.service.configure(scope, 'partial', { confirmed: true, configuration: input }))
      .status,
  ).toBe('UNKNOWN');
  expect((await partial.service.refresh(scope)).status).toBe('UNKNOWN');
  expect(partial.calls()).toBe(1);
});
it('rejects unsigned/tampered attributes, missing paid service and expired groups at checkout', async () => {
  const manifest = syntheticManifest();
  const f = fixture(manifest);
  await f.service.configure(scope, 'first', {
    confirmed: true,
    configuration: syntheticRequest(manifest),
  });
  f.nodes()[1]!.attributes.push({ key: 'invented-paid-service', value: 'true' });
  expect(
    (await f.service.prepareCheckout(scope, { expectedVersion: db.version, expectedTotal: money }))
      .status,
  ).toBe('CHECKOUT_UNAVAILABLE');
  f.nodes()[1]!.attributes.pop();
  f.nodes().pop();
  expect(
    (await f.service.prepareCheckout(scope, { expectedVersion: db.version, expectedTotal: money }))
      .status,
  ).toBe('CHECKOUT_UNAVAILABLE');
  db.operations.clear();
  db.version = 1;
  const expiry = fixture(manifest);
  await expiry.service.configure(scope, 'expiry', {
    confirmed: true,
    configuration: syntheticRequest(manifest),
  });
  if (manifest.rules[0]!.verification.state === 'VERIFIED')
    manifest.rules[0]!.verification.expiresAt = '2001-01-01T00:00:00Z';
  expect(
    (
      await expiry.service.prepareCheckout(scope, {
        expectedVersion: db.version,
        expectedTotal: money,
      })
    ).status,
  ).toBe('CHECKOUT_UNAVAILABLE');
});
it('revalidates component price and availability before dispatch and hides unpurchasable options', async () => {
  const f = fixture();
  const input = syntheticRequest();
  f.stock(false);
  expect(
    (
      await f.service.configurationOptions(scope, {
        productId: input.base.productId,
        variantId: input.base.variantId,
      })
    ).rules,
  ).toHaveLength(0);
  expect(
    (await f.service.configure(scope, 'stock', { confirmed: true, configuration: input })).status,
  ).toBe('UNAVAILABLE');
  f.stock(true);
  f.price('99.00');
  expect(
    (await f.service.configure(scope, 'price', { confirmed: true, configuration: input })).status,
  ).toBe('PRICE_CHANGED');
  expect(f.calls()).toBe(0);
});
it('loads optional manifests fail-closed and pins full rule definitions', () => {
  const m = syntheticManifest();
  expect(loadMerchantConfiguration(JSON.stringify([m]), scope.storeId)?.revision).toBe(m.revision);
  expect(loadMerchantConfiguration('invalid', scope.storeId)).toBeUndefined();
  expect(loadMerchantConfiguration(JSON.stringify([m, m]), scope.storeId)).toBeUndefined();
  const digest = ruleDefinition(m.rules[0]!);
  m.rules[0]!.processingDays.maximum++;
  expect(ruleDefinition(m.rules[0]!)).not.toBe(digest);
});
it('proofs survive authorized same-cart session rotation but never another cart or market', async () => {
  const manifest = syntheticManifest();
  const f = fixture(manifest);
  await f.service.configure(scope, 'rotation', {
    confirmed: true,
    configuration: syntheticRequest(manifest),
  });
  const engine = configurationEngine(manifest, Buffer.alloc(32, 7));
  const binding = { ...scope, cartLinkId: '33333333-3333-4333-8333-333333333333' };
  const rotated = { ...binding, sessionId: '44444444-4444-4444-8444-444444444444' };
  expect([...engine.inspect(rotated, f.nodes()).values()].every((v) => v.valid)).toBe(true);
  expect(
    [...engine.inspect({ ...rotated, cartLinkId: 'another-cart' }, f.nodes()).values()].every(
      (v) => !v.valid,
    ),
  ).toBe(true);
  expect(
    [...engine.inspect({ ...rotated, country: 'DE' }, f.nodes()).values()].every((v) => !v.valid),
  ).toBe(true);
});
