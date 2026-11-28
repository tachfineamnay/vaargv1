import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { POST, GET } from '../src/app/api/cart/route';
import { POST as addLine } from '../src/app/api/cart/lines/route';
import { startStubApi, type StubApi } from './support/stub-api';

let stub: StubApi;
beforeAll(async () => {
  stub = await startStubApi((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"status":"EMPTY"}');
  });
  vi.stubEnv('API_BASE_URL', stub.url);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await stub.close();
});
it('protects cart mutations and forwards only the visitor cookie and idempotency key', async () => {
  const make = (origin: string, body: string) =>
    new Request('https://synthetic.example/api/cart', {
      method: 'POST',
      headers: {
        host: 'synthetic.example',
        origin,
        cookie: `other=private; vaarg_visitor_session=${'x'.repeat(43)}`,
        'idempotency-key': 'synthetic-key',
      },
      body,
    });
  expect((await POST(make('https://evil.example', '{}'))).status).toBe(403);
  expect((await POST(make('https://synthetic.example', '{"storeId":"other"}'))).status).toBe(400);
  expect(stub.requests).toHaveLength(0);
  expect((await POST(make('https://synthetic.example', '{}'))).status).toBe(200);
  expect(stub.requests[0]).toMatchObject({
    method: 'POST',
    path: '/v1/cart',
    cookie: `vaarg_visitor_session=${'x'.repeat(43)}`,
    idempotencyKey: 'synthetic-key',
  });
  expect(
    (
      await GET(
        new Request('https://synthetic.example/api/cart?tenant=other', {
          headers: { host: 'synthetic.example' },
        }),
      )
    ).status,
  ).toBe(400);
});
it('forwards a validated line addition to the fixed cart endpoint', async () => {
  const input = {
    productId: 'gid://shopify/Product/1',
    variantId: 'gid://shopify/ProductVariant/1',
    quantity: 1,
    expectedPrice: { amount: '12.00', currencyCode: 'EUR' },
  };
  const request = (body: unknown, origin = 'https://synthetic.example') =>
    new Request('https://synthetic.example/api/cart/lines', {
      method: 'POST',
      headers: {
        host: 'synthetic.example',
        origin,
        cookie: `vaarg_visitor_session=${'x'.repeat(43)}`,
        'idempotency-key': 'line-key',
      },
      body: JSON.stringify(body),
    });
  const before = stub.requests.length;
  expect((await addLine(request(input, 'https://evil.example'))).status).toBe(403);
  expect((await addLine(request({ ...input, storeId: 'other' }))).status).toBe(400);
  expect(stub.requests).toHaveLength(before);
  expect((await addLine(request(input))).status).toBe(200);
  expect(stub.requests.at(-1)).toMatchObject({
    method: 'POST',
    path: '/v1/cart/lines',
    idempotencyKey: 'line-key',
  });
});

it('constrains change, refresh, checkout and commercial confirmation routes', async () => {
  const { POST: change } = await import('../src/app/api/cart/change/route');
  const { POST: refresh } = await import('../src/app/api/cart/refresh/route');
  const { POST: checkout } = await import('../src/app/api/cart/checkout/route');
  const { POST: confirm } = await import('../src/app/api/cart/confirm-proposal/route');
  const request = (path: string, input: unknown, origin = 'https://synthetic.example') =>
    new Request(`https://synthetic.example/api/cart/${path}`, {
      method: 'POST',
      headers: {
        host: 'synthetic.example',
        origin,
        cookie: `vaarg_visitor_session=${'x'.repeat(43)}`,
        'idempotency-key': 'completion-key',
      },
      body: JSON.stringify(input),
    });
  const changeInput = { action: 'REMOVE', lineRef: 'a'.repeat(64), expectedVersion: 1 };
  expect(
    (await change(request('change', { ...changeInput, lineRef: 'gid://shopify/CartLine/secret' })))
      .status,
  ).toBe(400);
  expect((await change(request('change', changeInput, 'https://evil.example'))).status).toBe(403);
  expect((await change(request('change', changeInput))).status).toBe(200);
  expect(stub.requests.at(-1)?.path).toBe('/v1/cart/change');
  expect((await refresh(request('refresh', {}))).status).toBe(200);
  expect(stub.requests.at(-1)?.path).toBe('/v1/cart/refresh');
  expect(
    (
      await checkout(
        request('checkout', {
          expectedVersion: 1,
          expectedTotal: { amount: '12.00', currencyCode: 'EUR' },
        }),
      )
    ).status,
  ).toBe(200);
  expect(stub.requests.at(-1)?.path).toBe('/v1/cart/checkout');
  expect((await confirm(request('confirm-proposal', { confirmed: false }))).status).toBe(400);
});

it('constrains verified-configuration options and explicit confirmation to fixed same-origin endpoints', async () => {
  const { POST: options } = await import('../src/app/api/cart/configuration-options/route');
  const { POST: configure } = await import('../src/app/api/cart/configure/route');
  const request = (body: unknown, origin = 'https://synthetic.example') =>
    new Request('https://synthetic.example/api/cart/configure', {
      method: 'POST',
      headers: {
        host: 'synthetic.example',
        origin,
        cookie: `vaarg_visitor_session=${'x'.repeat(43)}`,
        'idempotency-key': 'configure-key',
      },
      body: JSON.stringify(body),
    });
  const base = {
    productId: 'gid://shopify/Product/1',
    variantId: 'gid://shopify/ProductVariant/1',
  };
  const configuration = {
    ruleId: 'synthetic',
    revision: 'r1',
    definition: 'a'.repeat(64),
    expectedVersion: 1,
    base: { ...base, quantity: 1, expectedPrice: { amount: '12.00', currencyCode: 'EUR' } },
    selections: [{ slotId: 'service', variantId: 'gid://shopify/ProductVariant/2' }],
  };
  expect((await configure(request({ confirmed: false, configuration }))).status).toBe(400);
  expect(
    (await configure(request({ confirmed: true, configuration }, 'https://evil.example'))).status,
  ).toBe(403);
  expect((await options(request({ ...base, storeId: 'forged' }))).status).toBe(400);
  expect((await options(request(base))).status).toBe(200);
  expect(stub.requests.at(-1)?.path).toBe('/v1/cart/configuration-options');
  expect((await configure(request({ confirmed: true, configuration }))).status).toBe(200);
  expect(stub.requests.at(-1)).toMatchObject({
    path: '/v1/cart/configure',
    idempotencyKey: 'configure-key',
  });
});
