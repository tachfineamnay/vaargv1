import { expect, it, vi } from 'vitest';
import { createShopifyCart } from '../src/commerce/shopify-cart.js';

it('does not replay a cart mutation after a provider timeout', async () => {
  const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));
  const shop = createShopifyCart({ domain: 'example.myshopify.com', token: 'synthetic', apiVersion: '2026-10' }, {
    expectedCurrency: 'EUR', rateLimiter: { acquire: async () => undefined }, fetcher, timeoutMs: 100,
  });
  if (shop.status !== 'READY') throw new Error('expected configured');
  await expect(shop.port.create({ country: 'FR', language: 'FR' })).rejects.toMatchObject({ code: 'UNKNOWN' });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('treats partial GraphQL errors as unknown, even when a cart is present', async () => {
  const fetcher = async () => new Response(JSON.stringify({
    data: { cartCreate: { cart: { id: 'gid://shopify/Cart/synthetic?key=secret' }, userErrors: [], warnings: [] } },
    errors: [{ message: 'partial failure' }], extensions: { context: { country: 'FR', language: 'FR' } },
  }), { headers: { 'x-shopify-api-version': '2026-10' } });
  const shop = createShopifyCart({ domain: 'example.myshopify.com', token: 'synthetic', apiVersion: '2026-10' }, {
    expectedCurrency: 'EUR', rateLimiter: { acquire: async () => undefined }, fetcher,
  });
  if (shop.status !== 'READY') throw new Error('expected configured');
  await expect(shop.port.create({ country: 'FR', language: 'FR' })).rejects.toMatchObject({ code: 'UNKNOWN' });
});

it('adds the exact variant once and returns Shopify errors without replay', async () => {
  let sent: unknown;
  const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ data: { cartLinesAdd: { cart: null, userErrors: [{ field: ['lines'], message: 'Unavailable', code: 'INVALID' }], warnings: [] } }, extensions: { context: { country: 'FR', language: 'FR' } } }), { headers: { 'x-shopify-api-version': '2026-10' } });
  };
  const shop = createShopifyCart({ domain: 'example.myshopify.com', token: 'synthetic', apiVersion: '2026-10' }, {
    expectedCurrency: 'EUR', rateLimiter: { acquire: async () => undefined }, fetcher,
  });
  if (shop.status !== 'READY') throw new Error('expected configured');
  const result = await shop.port.add({ country: 'FR', language: 'FR' }, 'gid://shopify/Cart/synthetic?key=secret', [{ merchandiseId: 'gid://shopify/ProductVariant/1', quantity: 2, attributes: [] }]);
  expect(result.userErrors).toHaveLength(1);
  expect(sent).toMatchObject({ variables: { cartId: 'gid://shopify/Cart/synthetic?key=secret', lines: [{ merchandiseId: 'gid://shopify/ProductVariant/1', quantity: 2, attributes: [] }] } });
});

it('sends update, remove and market changes to their dedicated Shopify mutations', async () => {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    calls.push(request);
    const operation = request.query.includes('cartLinesUpdate(') ? 'cartLinesUpdate' : request.query.includes('cartLinesRemove(') ? 'cartLinesRemove' : 'cartBuyerIdentityUpdate';
    return new Response(JSON.stringify({ data: { [operation]: { cart: { id: 'gid://shopify/Cart/synthetic?key=secret' }, userErrors: [], warnings: [] } }, extensions: { context: { country: 'FR', language: 'FR' } } }), { headers: { 'x-shopify-api-version': '2026-10' } });
  };
  const shop = createShopifyCart({ domain: 'example.myshopify.com', token: 'synthetic', apiVersion: '2026-10' }, { expectedCurrency: 'EUR', rateLimiter: { acquire: async () => undefined }, fetcher });
  if (shop.status !== 'READY') throw new Error('expected configured');
  const context = { country: 'FR', language: 'FR' };
  const cartId = 'gid://shopify/Cart/synthetic?key=secret';
  await shop.port.update(context, cartId, [{ id: 'gid://shopify/CartLine/1', quantity: 3 }]);
  await shop.port.remove(context, cartId, ['gid://shopify/CartLine/1']);
  await shop.port.updateBuyerIdentity(context, cartId);
  expect(calls.map(call => call.variables)).toEqual([
    { ...context, cartId, lines: [{ id: 'gid://shopify/CartLine/1', quantity: 3 }] },
    { ...context, cartId, lineIds: ['gid://shopify/CartLine/1'] },
    { ...context, cartId, buyerIdentity: { countryCode: 'FR' } },
  ]);
});

it('reads all cart pages and rejects a currency inconsistent with the configured market', async () => {
  const money = { amount: '12.00', currencyCode: 'EUR' };
  const id = 'gid://shopify/Cart/synthetic?key=secret';
  let currency = 'EUR';
  const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { variables: { after: string | null } };
    const first = request.variables.after === null;
    const line = { id: `gid://shopify/CartLine/${first ? 1 : 2}`, quantity: 1, attributes: [], cost: { totalAmount: money }, merchandise: { id: `gid://shopify/ProductVariant/${first ? 1 : 2}`, title: 'Synthetic', availableForSale: true, price: money, product: { id: 'gid://shopify/Product/1', title: 'Synthetic', handle: 'synthetic' } } };
    return new Response(JSON.stringify({ data: { localization: { country: { currency: { isoCode: currency } } }, cart: { id, checkoutUrl: 'https://example.myshopify.com/checkouts/example', updatedAt: '2026-01-01T00:00:00Z', totalQuantity: 2, buyerIdentity: { countryCode: 'FR' }, discountCodes: [], cost: { subtotalAmount: money, totalAmount: money }, lines: { nodes: [line], pageInfo: { hasNextPage: first, endCursor: first ? 'next' : null } } } }, extensions: { context: { country: 'FR', language: 'FR' } } }), { headers: { 'x-shopify-api-version': '2026-10' } });
  };
  const shop = createShopifyCart({ domain: 'example.myshopify.com', token: 'synthetic', apiVersion: '2026-10' }, { expectedCurrency: 'EUR', rateLimiter: { acquire: async () => undefined }, fetcher });
  if (shop.status !== 'READY') throw new Error('expected configured');
  const cart = await shop.port.read({ country: 'FR', language: 'FR' }, id);
  expect(cart?.lines.nodes.map(line => line.id)).toEqual(['gid://shopify/CartLine/1', 'gid://shopify/CartLine/2']);
  currency = 'USD';
  await expect(shop.port.read({ country: 'FR', language: 'FR' }, id)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});

it('reads the current variant, product and quantity rules in the configured market', async () => {
  let currency = 'EUR';
  const fetcher = async () => new Response(JSON.stringify({ data: { localization: { country: { currency: { isoCode: currency } } }, node: { __typename: 'ProductVariant', id: 'gid://shopify/ProductVariant/1', availableForSale: true, requiresComponents: false, quantityAvailable: 5, quantityRule: { minimum: 1, maximum: 5, increment: 1 }, price: { amount: '12.00', currencyCode: 'EUR' }, product: { id: 'gid://shopify/Product/1', requiresSellingPlan: false } } }, extensions: { context: { country: 'FR', language: 'FR' } } }), { headers: { 'x-shopify-api-version': '2026-10' } });
  const shop = createShopifyCart({ domain: 'example.myshopify.com', token: 'synthetic', apiVersion: '2026-10' }, { expectedCurrency: 'EUR', rateLimiter: { acquire: async () => undefined }, fetcher });
  if (shop.status !== 'READY') throw new Error('expected configured');
  expect((await shop.port.readVariant({ country: 'FR', language: 'FR' }, 'gid://shopify/ProductVariant/1'))?.product.id).toBe('gid://shopify/Product/1');
  currency = 'USD';
  await expect(shop.port.readVariant({ country: 'FR', language: 'FR' }, 'gid://shopify/ProductVariant/1')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
});
