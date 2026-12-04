import { beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createCartApplication } from '../src/commerce/cart-application.js';
import { createCartReferenceCipher } from '../src/commerce/cart-reference.js';
import { createShopifyCart } from '../src/commerce/shopify-cart.js';
import type { CheckoutPort } from '../src/commerce/contracts.js';
import { cartEffectDigest, validateCheckoutUrl } from '../src/commerce/cart-effect.js';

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

const scope = {
  storeId: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  country: 'FR',
  language: 'FR',
  currency: 'EUR',
};
const money = { amount: '12.00', currencyCode: 'EUR' };
const input = {
  productId: 'gid://shopify/Product/1',
  variantId: 'gid://shopify/ProductVariant/1',
  quantity: 1,
  expectedPrice: money,
};
function fixture(checkout?: CheckoutPort) {
  let quantity = 1;
  let calls = 0;
  let ambiguous = false;
  let applied = true;
  let available = true;
  let checkoutUrl = 'https://example.myshopify.com/checkouts/synthetic';
  const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as {
      query: string;
      variables: { lines: { quantity: number }[] };
    };
    let data: unknown;
    if (req.query.includes('node(id:'))
      data = {
        localization: { country: { currency: { isoCode: 'EUR' } } },
        node: {
          __typename: 'ProductVariant',
          id: input.variantId,
          availableForSale: available,
          requiresComponents: false,
          quantityAvailable: 5,
          quantityRule: { minimum: 1, maximum: 5, increment: 1 },
          price: money,
          product: { id: input.productId, requiresSellingPlan: false },
        },
      };
    else if (/cartLines(Add|Update|Remove)\(/.test(req.query)) {
      expect(db.effects).toBeGreaterThan(0); // persisted pre-dispatch, not disconnected helper
      calls++;
      const op = req.query.includes('cartLinesAdd(')
        ? 'cartLinesAdd'
        : req.query.includes('cartLinesUpdate(')
          ? 'cartLinesUpdate'
          : 'cartLinesRemove';
      if (applied)
        quantity =
          op === 'cartLinesRemove'
            ? 0
            : op === 'cartLinesAdd'
              ? quantity + req.variables.lines[0]!.quantity
              : req.variables.lines[0]!.quantity;
      if (ambiguous) throw new Error('disconnect after dispatch');
      data = { [op]: { cart: { id: db.reference }, userErrors: [], warnings: [] } };
    } else
      data = {
        localization: { country: { currency: { isoCode: 'EUR' } } },
        cart: {
          id: db.reference,
          checkoutUrl,
          updatedAt: '2026-01-01T00:00:00Z',
          totalQuantity: quantity,
          buyerIdentity: { countryCode: 'FR' },
          discountCodes: [],
          cost: { subtotalAmount: money, totalAmount: money },
          lines: {
            nodes: quantity
              ? [
                  {
                    id: 'gid://shopify/CartLine/1',
                    quantity,
                    attributes: [],
                    cost: { totalAmount: money },
                    merchandise: {
                      id: input.variantId,
                      title: 'Small',
                      availableForSale: available,
                      price: money,
                      product: { id: input.productId, title: 'Synthetic', handle: 'synthetic' },
                    },
                  },
                ]
              : [],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    return new Response(
      JSON.stringify({ data, extensions: { context: { country: 'FR', language: 'FR' } } }),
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
    checkout,
    cipher: createCartReferenceCipher('v1', Buffer.alloc(32, 7)),
    lineKey: Buffer.alloc(32, 7),
    checkoutHosts: ['example.myshopify.com'],
  });
  return {
    service,
    calls: () => calls,
    ambiguous: (value: boolean, effect = true) => {
      ambiguous = value;
      applied = effect;
    },
    stock: (value: boolean) => {
      available = value;
    },
    url: (value: string) => {
      checkoutUrl = value;
    },
  };
}
beforeEach(() => {
  db.operations.clear();
  db.version = 1;
  db.effects = 0;
  db.attempts = 0;
});
async function line(service: ReturnType<typeof fixture>['service']) {
  const view = await service.getCart(scope);
  if (view.status !== 'READY') throw new Error('fixture');
  return { lineRef: view.lines[0]!.lineRef, expectedVersion: view.version };
}

it('executes classical add/update/remove/clear through authoritative opaque refs, with retries and stale conflicts', async () => {
  const f = fixture();
  expect((await f.service.add(scope, 'add', input)).status).toBe('READY');
  const change = {
    action: 'UPDATE' as const,
    ...(await line(f.service)),
    quantity: 3,
    expectedPrice: money,
  };
  expect((await f.service.change(scope, 'update', change)).status).toBe('READY');
  expect((await f.service.change(scope, 'update', change)).status).toBe('READY');
  expect((await f.service.change(scope, 'update', { ...change, quantity: 4 })).status).toBe(
    'CONFLICT',
  );
  expect((await f.service.change(scope, 'stale', { ...change, quantity: 4 })).status).toBe('STALE');
  expect(
    (await f.service.change(scope, 'remove', { action: 'REMOVE', ...(await line(f.service)) }))
      .status,
  ).toBe('READY');
  expect((await f.service.add(scope, 'add-again', input)).status).toBe('READY');
  expect(
    (await f.service.change(scope, 'clear', { action: 'CLEAR', expectedVersion: db.version }))
      .status,
  ).toBe('READY');
  expect(f.calls()).toBe(5);
  expect(JSON.stringify(await f.service.getCart(scope))).not.toContain('key=secret');
});
it('reconciles an exact ambiguous effect on explicit read-back without replay; insufficient evidence stays UNKNOWN', async () => {
  const f = fixture();
  f.ambiguous(true);
  expect((await f.service.add(scope, 'lost', input)).status).toBe('UNKNOWN');
  expect((await f.service.add(scope, 'lost', input)).status).toBe('UNKNOWN');
  expect((await f.service.add(scope, 'conflict', input)).status).toBe('UNKNOWN');
  expect((await f.service.refresh(scope)).status).toBe('READY');
  expect(f.calls()).toBe(1);
  f.ambiguous(true, false);
  expect((await f.service.add(scope, 'no-effect', input)).status).toBe('UNKNOWN');
  expect((await f.service.refresh(scope)).status).toBe('UNKNOWN');
  expect(f.calls()).toBe(2);
});
it('requires current revision, price, stock and operator-authorized HTTPS checkout URL; creates a durable attempt', async () => {
  const f = fixture();
  const request = { expectedVersion: 1, expectedTotal: money };
  expect((await f.service.prepareCheckout(scope, { ...request, expectedVersion: 0 })).status).toBe(
    'STALE',
  );
  f.stock(false);
  expect((await f.service.prepareCheckout(scope, request)).status).toBe('STOCK_CHANGED');
  f.stock(true);
  f.url('https://evil.example/checkout');
  expect((await f.service.prepareCheckout(scope, request)).status).toBe('CHECKOUT_UNAVAILABLE');
  expect(db.attempts).toBe(0);
  f.url('https://example.myshopify.com/checkouts/synthetic');
  const result = await f.service.prepareCheckout(scope, request);
  expect(result.status).toBe('PREPARED');
  expect(db.attempts).toBe(1);
  expect(JSON.stringify(result)).not.toContain(db.reference);
});
it('prepares checkout through the provider checkout port and fails closed when the handoff breaks', async () => {
  const prepare = vi.fn(async () => 'https://example.myshopify.com/checkouts/handoff');
  const f = fixture({ read: async () => null, prepare });
  const request = { expectedVersion: 1, expectedTotal: money };
  expect((await f.service.prepareCheckout(scope, request)).status).toBe('PREPARED');
  expect(prepare).toHaveBeenCalledTimes(1);

  const failing = fixture({ read: async () => null, prepare: vi.fn(async () => { throw new Error('BRIDGE_UNAVAILABLE'); }) });
  expect((await failing.service.prepareCheckout(scope, request)).status).toBe('CHECKOUT_UNAVAILABLE');
});
it('serializes concurrent conflicting application mutations in the simulated ledger', async () => {
  const f = fixture();
  const current = await line(f.service);
  const results = await Promise.all([
    f.service.change(scope, 'a', {
      action: 'UPDATE',
      ...current,
      quantity: 2,
      expectedPrice: money,
    }),
    f.service.change(scope, 'b', { action: 'REMOVE', ...current }),
  ]);
  expect(results.filter((r) => r.status === 'READY')).toHaveLength(1);
  expect(f.calls()).toBe(1);
});
it('rejects injected provider line identifiers and stale opaque refs before dispatch', async () => {
  const f = fixture();
  await expect(
    f.service.change(scope, 'invalid', {
      action: 'REMOVE',
      expectedVersion: 1,
      lineRef: 'gid://shopify/CartLine/1',
    }),
  ).rejects.toThrow();
  expect(
    (
      await f.service.change(scope, 'unknown-ref', {
        action: 'REMOVE',
        expectedVersion: 1,
        lineRef: 'a'.repeat(64),
      })
    ).status,
  ).toBe('STALE');
  expect(f.calls()).toBe(0);
});
it('binds canonical commercial evidence to session, market and cart version; normalizes amounts and order', () => {
  const binding = { ...scope, cartLinkId: randomUUID(), version: 1 };
  const lines = [
    { quantity: 1, attributes: [], merchandise: { id: input.variantId, price: money } },
  ];
  const digest = cartEffectDigest(Buffer.alloc(32), binding, lines);
  expect(
    cartEffectDigest(Buffer.alloc(32), binding, [
      { ...lines[0]!, merchandise: { id: input.variantId, price: { ...money, amount: '012.0' } } },
    ]),
  ).toBe(digest);
  for (const changed of [
    { ...binding, sessionId: randomUUID() },
    { ...binding, currency: 'USD' },
    { ...binding, version: 2 },
  ])
    expect(cartEffectDigest(Buffer.alloc(32), changed, lines)).not.toBe(digest);
});
it.each([
  'http://example.myshopify.com/x',
  'https://example.myshopify.com.evil.test/x',
  'https://u:p@example.myshopify.com/x',
  'https://example.myshopify.com:444/x',
  'https://example.myshopify.com/x#secret',
])('rejects unsafe checkout URL %s', (url) => {
  expect(validateCheckoutUrl(url, ['example.myshopify.com'])).toBeNull();
});
