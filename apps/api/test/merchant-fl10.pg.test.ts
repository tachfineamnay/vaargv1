import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { createArgon2Hash, hashToken, runMigrations } from '@vaarg/persistence';
import { AppModule } from '../src/app.module.js';
import { DatabaseClient } from '../src/infra/database-client.js';
import { ValkeyClient } from '../src/infra/valkey-client.js';
import { ApiExceptionFilter } from '../src/common/exception.filter.js';

/**
 * FL10 HTTP authorization gate on real PostgreSQL (restricted runtime role):
 * merchant route guards + explicit permissions + purpose, cross-store
 * rejection, merchant/customer session-plane separation, CSRF on cookie
 * mutations, and customer support ownership. Synthetic fixtures only.
 */
const url = process.env.FL10_API_TEST_URL;
if (url) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/^\/vaarg_fl10_api_test(?:[0-9]+)?$/.test(parsed.pathname)) throw new Error('Dedicated local FL10 API test DB required');
}

(url ? describe : describe.skip)('FL10 merchant workspace + customer support HTTP (real PostgreSQL)', () => {
  const storeA = randomUUID();
  const storeB = randomUUID();
  const hosts = ['fl10-a.example', 'fl10-b.example'] as const;
  const role = `fl10api_${randomUUID().replaceAll('-', '')}`;
  const tokens: Record<'owner' | 'marketing' | 'support' | 'foreign', string> = { owner: '', marketing: '', support: '', foreign: '' };
  const customers: Record<'alice' | 'bob' | 'foreign', string> = { alice: '', bob: '', foreign: '' };
  const visitor: Record<'alice' | 'bob' | 'anon', string> = { alice: '', bob: '', anon: '' };
  let admin: Pool;
  let app: NestFastifyApplication;
  const saved = { ...process.env };
  const tok = () => randomBytes(32).toString('base64url').slice(0, 43);

  async function merchant(store: string, roleName: 'owner' | 'marketing' | 'support'): Promise<string> {
    const id = randomUUID();
    await admin.query('INSERT INTO merchant_users(merchant_user_id,store_id,email,password_hash,display_name) VALUES($1,$2,$3,$4,$5)', [id, store, `${id}@synthetic.test`, await createArgon2Hash('SyntheticPassword!2026'), roleName]);
    await admin.query('INSERT INTO store_memberships(store_id,merchant_user_id,role) VALUES($1,$2,$3)', [store, id, roleName]);
    const token = tok();
    await admin.query("INSERT INTO merchant_sessions(store_id,merchant_user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [store, id, hashToken(token)]);
    return token;
  }
  let gid = 9_400_000;
  async function customer(store: string): Promise<string> {
    gid += 1;
    const c = await admin.query<{ customer_id: string }>(`INSERT INTO customers (store_id, external_id) VALUES ($1,$2) RETURNING customer_id`, [store, `gid://shopify/Customer/${gid}`]);
    await admin.query(`INSERT INTO customer_profiles (store_id, customer_id, shopify_customer_gid, locale) VALUES ($1,$2,$3,'fr-FR')`, [store, c.rows[0]!.customer_id, `gid://shopify/Customer/${gid}`]);
    return c.rows[0]!.customer_id;
  }
  async function visitorSession(store: string, customerId: string | null): Promise<string> {
    const token = tok();
    const s = await admin.query<{ session_id: string }>(`INSERT INTO visitor_sessions(store_id, token_hash, status, expires_at, customer_id) VALUES ($1,$2,'active',now()+interval '1 hour',$3) RETURNING session_id`, [store, hashToken(token), customerId]);
    if (customerId) {
      await admin.query(
        `INSERT INTO customer_account_sessions (store_id, session_id, customer_id, issuer, subject, access_ciphertext, access_nonce, access_tag,
           id_token_ciphertext, id_token_nonce, id_token_tag, key_version, access_expires_at, status)
         VALUES ($1,$2,$3,'https://shopify.com/authentication/1',$4,$5,$6,$7,$5,$6,$7,'v1',now()+interval '1 hour','ACTIVE')`,
        [store, s.rows[0]!.session_id, customerId, `sub-${customerId}`, randomBytes(32), randomBytes(12), randomBytes(16)],
      );
    }
    return token;
  }
  const req = (method: 'GET' | 'POST', path: string, auth: string | null, options: { host?: string; body?: unknown; cookie?: string; origin?: string } = {}) =>
    app.getHttpAdapter().getInstance().inject({
      method,
      url: path,
      headers: {
        host: options.host ?? hosts[0],
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...(options.origin ? { origin: options.origin } : {}),
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : method === 'POST' ? { payload: '{}' } : {}),
    });

  beforeAll(async () => {
    if (!url) throw new Error('Test URL required');
    await runMigrations(url);
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE ROLE ${role} LOGIN INHERIT PASSWORD 'synthetic_test_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await admin.query(`GRANT vaarg_app TO ${role}`);
    for (const s of [storeA, storeB]) await admin.query('INSERT INTO stores(store_id,slug,name) VALUES($1,$2,$3)', [s, `fl10-${s}`, 'Synthetic']);
    tokens.owner = await merchant(storeA, 'owner');
    tokens.marketing = await merchant(storeA, 'marketing');
    tokens.support = await merchant(storeA, 'support');
    tokens.foreign = await merchant(storeB, 'owner');
    customers.alice = await customer(storeA);
    customers.bob = await customer(storeA);
    customers.foreign = await customer(storeB);
    visitor.alice = await visitorSession(storeA, customers.alice);
    visitor.bob = await visitorSession(storeA, customers.bob);
    visitor.anon = await visitorSession(storeA, null);
    const runtimeUrl = new URL(url);
    runtimeUrl.username = role;
    runtimeUrl.password = 'synthetic_test_password';
    process.env.DATABASE_URL = runtimeUrl.toString();
    process.env.VALKEY_URL = 'redis://127.0.0.1:56380/15';
    process.env.NODE_ENV = 'test';
    process.env.SHOPIFY_FL10_TEST_TOKEN = 'synthetic-only';
    process.env.STOREFRONT_BINDINGS_JSON = JSON.stringify([
      { host: hosts[0], storeId: storeA, country: 'FR', language: 'FR', currency: 'EUR', shopifyDomain: 'fl10-a.myshopify.com', tokenEnv: 'SHOPIFY_FL10_TEST_TOKEN' },
      { host: hosts[1], storeId: storeB, country: 'FR', language: 'FR', currency: 'EUR', shopifyDomain: 'fl10-b.myshopify.com', tokenEnv: 'SHOPIFY_FL10_TEST_TOKEN' },
    ]);
    app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ logger: false }), { logger: false, abortOnError: false });
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }, 60_000);

  afterAll(async () => {
    if (app) {
      await app.get(ValkeyClient).close();
      await app.get(DatabaseClient).close();
      await app.close();
    }
    if (admin) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      await admin.end();
    }
    for (const key of ['DATABASE_URL', 'VALKEY_URL', 'NODE_ENV', 'SHOPIFY_FL10_TEST_TOKEN', 'STOREFRONT_BINDINGS_JSON']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }, 30_000);

  it('rejects unauthenticated, wrong-plane, wrong-role and cross-store merchant requests', async () => {
    expect((await req('GET', '/v1/merchant/customers', null)).statusCode).toBe(401);
    // A visitor/customer session token never authorizes merchant routes (separate planes).
    expect((await req('GET', '/v1/merchant/customers', visitor.alice)).statusCode).toBe(401);
    // A merchant session of store B presented on store A's host is unknown there.
    expect((await req('GET', '/v1/merchant/customers', tokens.foreign)).statusCode).toBe(401);
    // Role/purpose boundaries.
    expect((await req('GET', '/v1/merchant/support/cases', tokens.marketing)).statusCode).toBe(403);
    expect((await req('GET', '/v1/merchant/dashboard', tokens.support)).statusCode).toBe(403);
    expect((await req('POST', '/v1/merchant/segments', tokens.support, { body: { name: 'x', definition: { op: 'AND', rules: [{ field: 'lifecycle', value: 'NEW' }] }, idempotencyKey: 'support-seg-01' } })).statusCode).toBe(403);
    expect((await req('GET', '/v1/merchant/settings/policies', tokens.marketing)).statusCode).toBe(403);
    expect((await req('POST', '/v1/merchant/settings/policies', tokens.support, { body: { kind: 'RETURN', locale: 'en', title: 't', body: 'b' } })).statusCode).toBe(403);
    expect((await req('POST', `/v1/merchant/customers/${customers.alice}/notes`, tokens.marketing, { body: { category: 'SERVICE', body: 'x' } })).statusCode).toBe(403);
    // Store isolation: a store-B customer id is not found from store A.
    expect((await req('GET', `/v1/merchant/customers/${customers.foreign}`, tokens.owner)).statusCode).toBe(404);
    expect((await req('GET', '/v1/merchant/customers/not-a-uuid', tokens.owner)).statusCode).toBe(404);
    // Strict query validation (unknown keys rejected).
    expect((await req('GET', '/v1/merchant/customers?storeId=x', tokens.owner)).statusCode).toBe(400);

    const ok = await req('GET', '/v1/merchant/customers', tokens.owner);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().items.map((i: { customerId: string }) => i.customerId).sort()).toEqual([customers.alice, customers.bob].sort());
    expect(ok.headers['cache-control']).toContain('no-store');
    const workspace = (await req('GET', '/v1/merchant/workspace', tokens.support)).json();
    expect(workspace.permissions).toContain('support:internal');
    expect(workspace.permissions).not.toContain('customers:memory');
    const dash = await req('GET', '/v1/merchant/dashboard', tokens.marketing);
    expect(dash.statusCode).toBe(200);
    expect(dash.json().metrics.find((m: { key: string }) => m.key === 'checkout_to_sale_conversion').status).toBe('NOT_AVAILABLE');
    expect(dash.json().ai.access).toBe('RESTRICTED');
  });

  it('protects cookie-authenticated merchant mutations with same-origin checks', async () => {
    const cookie = `vaarg_merchant_session=${tokens.owner}`;
    const body = { kind: 'RETURN', locale: 'en', title: 'Returns', body: 'Merchant-verified text.' };
    expect((await req('POST', '/v1/merchant/settings/policies', null, { cookie, body })).statusCode).toBe(403);
    expect((await req('POST', '/v1/merchant/settings/policies', null, { cookie, body, origin: 'https://evil.example' })).statusCode).toBe(403);
    const ok = await req('POST', '/v1/merchant/settings/policies', null, { cookie, body, origin: `https://${hosts[0]}` });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ status: 'DRAFT', version: 1 });
  });

  it('serves customer support from the verified session only and never leaks internal notes', async () => {
    expect((await req('GET', '/v1/account/support', null)).statusCode).toBe(401);
    expect((await req('GET', '/v1/account/support', visitor.anon)).statusCode).toBe(401);
    // A merchant token is not a customer session.
    expect((await req('GET', '/v1/account/support', tokens.owner)).statusCode).toBe(401);
    const created = await req('POST', '/v1/account/support', visitor.alice, { body: { category: 'RETURN', subject: 'Return', message: 'Please help', idempotencyKey: 'alice-http-01' } });
    expect(created.statusCode).toBe(201);
    const view = created.json();
    expect(view.case.status).toBe('ESCALATED');
    expect(view.policy).toEqual({ status: 'MISSING', kind: 'RETURN', escalation: 'HUMAN_REQUIRED' });
    // Identity is never accepted from the body.
    expect((await req('POST', '/v1/account/support', visitor.alice, { body: { category: 'OTHER', subject: 'x', message: 'y', idempotencyKey: 'alice-http-02', customerId: customers.bob } })).statusCode).toBe(400);
    // Bob cannot read Alice's case; an order id alone grants nothing.
    expect((await req('GET', `/v1/account/support/${view.case.caseId}`, visitor.bob)).statusCode).toBe(404);
    expect((await req('POST', '/v1/account/support', visitor.bob, { body: { category: 'ORDER_STATUS', subject: 'x', message: 'y', orderId: '123456', idempotencyKey: 'bob-http-01' } })).statusCode).toBe(404);

    const note = await req('POST', `/v1/merchant/support/cases/${view.case.caseId}/notes`, tokens.support, { body: { body: 'INTERNAL: verify return eligibility manually', idempotencyKey: 'note-http-01' } });
    expect(note.statusCode).toBe(201);
    expect(note.json().internalNotes.data[0].body).toContain('INTERNAL');
    const marketingView = await req('GET', `/v1/merchant/support/cases/${view.case.caseId}`, tokens.marketing);
    expect(marketingView.statusCode).toBe(403);
    const customerView = await req('GET', `/v1/account/support/${view.case.caseId}`, visitor.alice);
    expect(customerView.statusCode).toBe(200);
    expect(customerView.body).not.toContain('INTERNAL');
    expect(customerView.body).not.toContain('assigneeMerchantUserId');
    const transition = await req('POST', `/v1/merchant/support/cases/${view.case.caseId}/transition`, tokens.support, { body: { to: 'CLOSED', expectedVersion: 1 } });
    expect(transition.statusCode).toBe(409);
  });
});
