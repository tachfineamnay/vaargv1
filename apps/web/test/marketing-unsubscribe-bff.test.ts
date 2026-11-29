import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { startStubApi, type StubApi } from './support/stub-api';

let stub: StubApi;
const token = 'a'.repeat(43);
beforeAll(async () => {
  stub = await startStubApi((request, response) => {
    response.writeHead(200, { 'content-type': request.method === 'GET' ? 'text/html' : 'application/json' });
    response.end(request.method === 'GET' ? '<form>confirm</form>' : '{"status":"UNSUBSCRIBED"}');
  });
  vi.stubEnv('API_BASE_URL', stub.url);
});
afterAll(async () => { vi.unstubAllEnvs(); await stub.close(); });
it('routes scanner GET without withdrawal and RFC 8058 POST with its URL token', async () => {
  const route = await import('../src/app/api/marketing/unsubscribe/route');
  const headers = { host: 'synthetic.example' };
  expect((await route.GET(new Request(`https://synthetic.example/api/marketing/unsubscribe?token=${token}`, { headers }))).status).toBe(200);
  expect(stub.requests[0]).toMatchObject({ method: 'GET', path: `/v1/marketing/unsubscribe?token=${token}`, cookie: null });
  const post = new Request(`https://synthetic.example/api/marketing/unsubscribe?token=${token}`, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click',
  });
  expect((await route.POST(post)).status).toBe(200);
  expect(stub.requests[1]).toMatchObject({ method: 'POST', path: '/v1/marketing/unsubscribe', body: JSON.stringify({ token }), cookie: null });
});
