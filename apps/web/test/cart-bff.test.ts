import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { POST, GET } from '../src/app/api/cart/route';
import { POST as addLine } from '../src/app/api/cart/lines/route';
import { startStubApi, type StubApi } from './support/stub-api';

let stub: StubApi;
beforeAll(async () => { stub = await startStubApi((_request, response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"status":"EMPTY"}'); }); vi.stubEnv('API_BASE_URL', stub.url); });
afterAll(async () => { vi.unstubAllEnvs(); await stub.close(); });
it('protects cart mutations and forwards only the visitor cookie and idempotency key', async () => {
  const make = (origin: string, body: string) => new Request('https://synthetic.example/api/cart', { method: 'POST', headers: { host: 'synthetic.example', origin, cookie: `other=private; vaarg_visitor_session=${'x'.repeat(43)}`, 'idempotency-key': 'synthetic-key' }, body });
  expect((await POST(make('https://evil.example', '{}'))).status).toBe(403);
  expect((await POST(make('https://synthetic.example', '{"storeId":"other"}'))).status).toBe(400);
  expect(stub.requests).toHaveLength(0);
  expect((await POST(make('https://synthetic.example', '{}'))).status).toBe(200);
  expect(stub.requests[0]).toMatchObject({ method: 'POST', path: '/v1/cart', cookie: `vaarg_visitor_session=${'x'.repeat(43)}`, idempotencyKey: 'synthetic-key' });
  expect((await GET(new Request('https://synthetic.example/api/cart?tenant=other', { headers: { host: 'synthetic.example' } }))).status).toBe(400);
});
it('forwards a validated line addition to the fixed cart endpoint', async () => {
  const input = { productId: 'gid://shopify/Product/1', variantId: 'gid://shopify/ProductVariant/1', quantity: 1, expectedPrice: { amount: '12.00', currencyCode: 'EUR' } };
  const request = (body: unknown, origin = 'https://synthetic.example') => new Request('https://synthetic.example/api/cart/lines', { method: 'POST', headers: { host: 'synthetic.example', origin, cookie: `vaarg_visitor_session=${'x'.repeat(43)}`, 'idempotency-key': 'line-key' }, body: JSON.stringify(body) });
  const before = stub.requests.length;
  expect((await addLine(request(input, 'https://evil.example'))).status).toBe(403);
  expect((await addLine(request({ ...input, storeId: 'other' }))).status).toBe(400);
  expect(stub.requests).toHaveLength(before);
  expect((await addLine(request(input))).status).toBe(200);
  expect(stub.requests.at(-1)).toMatchObject({ method: 'POST', path: '/v1/cart/lines', idempotencyKey: 'line-key' });
});
