import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { hashToken } from '../../src/auth/merchant-auth.js';
import { parseStorefrontBindings, type StorefrontBinding } from '../../src/commerce/store-config.js';
import {
  createCustomerTokenVault,
  resolveAdminConfig,
  resolveCustomerAccountConfig,
  type CustomerAccountReadyConfig,
  type AdminReadyConfig,
} from '../../src/customer/config.js';
import { clearOidcCaches, CustomerAuthError } from '../../src/customer/oidc.js';
import {
  completeCustomerLogin,
  logoutCustomer,
  resolveCustomerAccessToken,
  startCustomerLogin,
  type CustomerIdentityDeps,
} from '../../src/customer/identity.js';
import { createShopifyAdminReadPort } from '../../src/customer/admin-api.js';
import { projectProviderOrder, readCustomerCdpSnapshot, syncOrderHistory, CdpPurposeDeniedError } from '../../src/customer/cdp.js';
import {
  consolidateCustomerMemory,
  declareCustomerMemory,
  deleteCustomerMemory,
  listCustomerMemory,
  readCustomerMemorySummary,
  submitMemoryCandidates,
} from '../../src/customer/memory.js';
import { grantCustomerPersonalization, withdrawCustomerPersonalization, exportCustomerData, createPrivacyRequest, executeErasureRequest } from '../../src/customer/privacy.js';
import { ingestShopifyWebhook, processWebhookInboxEvent } from '../../src/customer/webhooks.js';
import { listAccountOrders, readAccountOrder, readAccountOverview, readVerifiedOrderStatus, AccountReadError } from '../../src/customer/account.js';
import { listDueWebhookEvents } from '../../src/customer/webhooks.js';
import { runCustomerRecoverySweep } from '../../src/customer/recovery.js';
import { readAccountSessionState } from '../../src/customer/identity.js';
import { loadExperienceContext } from '../../src/experience/experience-context.js';
import { SyntheticShopify, type SyntheticCustomer } from '../support/synthetic-shopify.js';

/**
 * FL09 real-PostgreSQL gate (RLS-forced restricted role) with a synthetic
 * Shopify HTTP transport injected into the production clients. Provider
 * evidence here is SIMULATED; PostgreSQL evidence is real.
 */
const url = process.env.FL09_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/^\/vaarg_fl09_test(?:[0-9]+)?$/.test(parsed.pathname)) {
    throw new Error('A dedicated local FL09 database is required');
  }
}
const run = url ? describe : describe.skip;

const WEBHOOK_SECRET = 'synthetic-webhook-secret-0001';

run('FL09 customer identity, CDP, memory and privacy (real PostgreSQL)', () => {
  let admin: Pool;
  let app: Pool;
  const role = `fl09_${randomUUID().replaceAll('-', '')}`;
  const storeId = randomUUID();
  const otherStoreId = randomUUID();
  let shop: SyntheticShopify;
  let binding: StorefrontBinding;
  let env: NodeJS.ProcessEnv;
  let deps: CustomerIdentityDeps;
  let adminConfig: AdminReadyConfig;
  const deleted: string[] = [];
  const cache = { client: { del: async (key: string) => { deleted.push(key); return 1; } } };

  async function newSession(store = storeId): Promise<{ sessionId: string; token: string }> {
    const token = randomBytes(32).toString('base64url');
    const r = await admin.query<{ session_id: string }>(
      `INSERT INTO visitor_sessions(store_id, token_hash, status, expires_at) VALUES ($1,$2,'active',now()+interval '1 hour') RETURNING session_id`,
      [store, hashToken(token)],
    );
    return { sessionId: r.rows[0]!.session_id, token };
  }

  async function login(customer: SyntheticCustomer, sessionId?: string) {
    const s = sessionId ?? (await newSession()).sessionId;
    const started = await startCustomerLogin(app, deps, { storeId, sessionId: s, returnPath: '/account' });
    const { code, state } = shop.authorize(started.authorizationUrl, customer);
    const done = await completeCustomerLogin(app, deps, { storeId, sessionId: s, code, state });
    return { ...done, anonymousSessionId: s, state, code };
  }

  function signedWebhook(topic: string, body: unknown, overrides: { secret?: string; webhookId?: string; shopDomain?: string } = {}) {
    const raw = Buffer.from(JSON.stringify(body));
    return {
      rawBody: raw,
      headers: {
        'x-shopify-topic': topic,
        'x-shopify-hmac-sha256': createHmac('sha256', overrides.secret ?? WEBHOOK_SECRET).update(raw).digest('base64'),
        'x-shopify-shop-domain': overrides.shopDomain ?? shop.shopDomain,
        'x-shopify-webhook-id': overrides.webhookId ?? randomUUID(),
        'x-shopify-api-version': '2026-10',
        'x-shopify-triggered-at': new Date().toISOString(),
      },
    };
  }

  beforeAll(async () => {
    if (!url) throw new Error('test URL required');
    await runMigrations(url);
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE ROLE ${role} LOGIN INHERIT PASSWORD 'synthetic_test_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await admin.query(`GRANT vaarg_app TO ${role}`);
    await admin.query('INSERT INTO stores(store_id, slug, name) VALUES ($1,$2,$3),($4,$5,$3)', [storeId, `fl09-${storeId}`, 'Synthetic', otherStoreId, `fl09-${otherStoreId}`]);
    const appUrl = new URL(url);
    appUrl.username = role;
    appUrl.password = 'synthetic_test_password';
    app = new Pool({ connectionString: appUrl.toString(), max: 6 });
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    if (admin) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      await admin.end();
    }
  });

  beforeEach(() => {
    clearOidcCaches();
    shop = new SyntheticShopify();
    [binding] = parseStorefrontBindings([
      {
        host: shop.storefrontHost, storeId, country: 'FR', language: 'FR', currency: 'EUR', shopifyDomain: shop.shopDomain,
        tokenEnv: 'SHOPIFY_SYNTHETIC_STOREFRONT',
        customerAccount: { shopId: shop.shopId, clientIdEnv: 'SHOPIFY_SYNTHETIC_CA_CLIENT_ID', clientSecretEnv: 'SHOPIFY_SYNTHETIC_CA_SECRET', discoveryHost: shop.storefrontHost, trustedEndpointHosts: ['shopify.com'] },
        admin: { tokenEnv: 'SHOPIFY_SYNTHETIC_ADMIN', webhookSecretEnv: 'SHOPIFY_SYNTHETIC_WEBHOOK', readAllOrdersApproved: false },
      },
    ]) as [StorefrontBinding];
    env = {
      SHOPIFY_SYNTHETIC_CA_CLIENT_ID: shop.clientId,
      SHOPIFY_SYNTHETIC_CA_SECRET: shop.clientSecret ?? '',
      SHOPIFY_SYNTHETIC_ADMIN: shop.adminToken,
      SHOPIFY_SYNTHETIC_WEBHOOK: WEBHOOK_SECRET,
    };
    const config = resolveCustomerAccountConfig(binding, env);
    if (config.status !== 'READY') throw new Error('config');
    const adminResolved = resolveAdminConfig(binding, env);
    if (adminResolved.status !== 'READY') throw new Error('admin config');
    adminConfig = adminResolved;
    deps = { config: config as CustomerAccountReadyConfig, vault: createCustomerTokenVault('v1', Buffer.alloc(32, 9)), fetcher: shop.fetch };
    deleted.length = 0;
  });

  it('completes Authorization Code + PKCE, rotates the session (fixation) and stores only encrypted tokens', async () => {
    const customer = shop.addCustomer(1);
    const anon = await newSession();
    await admin.query(`INSERT INTO cart_links (store_id, cart_link_id, session_id, country, language, currency, expires_at) VALUES ($1,gen_random_uuid(),$2,'FR','FR','EUR',now()+interval '1 day')`, [storeId, anon.sessionId]);
    const done = await login(customer, anon.sessionId);
    expect(done.sessionId).not.toBe(anon.sessionId);
    const rows = await admin.query(`SELECT session_id, status, customer_id, token_hash, rotated_from FROM visitor_sessions WHERE store_id=$1 AND session_id = ANY($2::uuid[])`, [storeId, [anon.sessionId, done.sessionId]]);
    const old = rows.rows.find((r) => r.session_id === anon.sessionId);
    const fresh = rows.rows.find((r) => r.session_id === done.sessionId);
    expect(old.status).toBe('rotated');
    expect(old.token_hash).toBe(hashToken(anon.token));
    expect(fresh.status).toBe('active');
    expect(fresh.customer_id).toBe(done.customerId);
    expect(fresh.token_hash).toBe(hashToken(done.sessionToken));
    expect(fresh.rotated_from).toBe(anon.sessionId);
    // Verified continuity: the cart of this browser session followed the login.
    const cart = await admin.query(`SELECT session_id, customer_id FROM cart_links WHERE store_id=$1 AND customer_id=$2`, [storeId, done.customerId]);
    expect(cart.rows[0].session_id).toBe(done.sessionId);
    // Encrypted at rest: no raw provider token bytes in the row.
    const account = await admin.query(`SELECT access_ciphertext, id_token_ciphertext, status, issuer, subject FROM customer_account_sessions WHERE store_id=$1 AND session_id=$2`, [storeId, done.sessionId]);
    const tokenSent = shop.requests.find((r) => r.url.includes('/account/customer/api/'))!.headers['authorization']!;
    expect(account.rows[0].access_ciphertext.includes(Buffer.from(tokenSent))).toBe(false);
    expect(account.rows[0].status).toBe('ACTIVE');
    expect(account.rows[0].issuer).toBe(shop.issuer);
    expect(account.rows[0].subject).toBe(customer.sub);
    // Identity binding is (store, issuer, sub) + (store, customer GID); never email.
    const ident = await admin.query(`SELECT c.external_id, c.email, i.issuer, i.subject FROM customers c JOIN customer_identities i USING (customer_id) WHERE c.customer_id=$1`, [done.customerId]);
    expect(ident.rows[0]).toMatchObject({ external_id: customer.gid, email: null, issuer: shop.issuer, subject: customer.sub });
    // Replaying the callback (same state) is rejected.
    await expect(completeCustomerLogin(app, deps, { storeId, sessionId: done.sessionId, code: done.code, state: done.state })).rejects.toMatchObject({ code: 'STATE_REPLAYED' });
    const overview = await readAccountOverview(app, deps, storeId, done.sessionId);
    expect(overview).toMatchObject({ state: 'AUTHENTICATED', customer: { customerId: done.customerId, email: customer.email }, personalization: null });
    // The pre-login session token is dead for account reads.
    expect((await readAccountOverview(app, deps, storeId, anon.sessionId)).state).toBe('ANONYMOUS');
  });

  it('rejects invalid/foreign state, nonce mismatch, PKCE mismatch, forged id_token, issuer mismatch, untrusted endpoints and expired flows', async () => {
    const customer = shop.addCustomer(2);
    const a = await newSession();
    const b = await newSession();
    await expect(completeCustomerLogin(app, deps, { storeId, sessionId: a.sessionId, code: 'x', state: 'A'.repeat(43) })).rejects.toMatchObject({ code: 'STATE_INVALID' });
    await expect(completeCustomerLogin(app, deps, { storeId, sessionId: a.sessionId, code: 'x', state: 'short' })).rejects.toMatchObject({ code: 'STATE_INVALID' });

    // Flow started in session A cannot be completed by session B (login CSRF / fixation).
    const s1 = await startCustomerLogin(app, deps, { storeId, sessionId: a.sessionId });
    const g1 = shop.authorize(s1.authorizationUrl, customer);
    await expect(completeCustomerLogin(app, deps, { storeId, sessionId: b.sessionId, ...g1 })).rejects.toMatchObject({ code: 'SESSION_MISMATCH' });
    await expect(completeCustomerLogin(app, deps, { storeId, sessionId: a.sessionId, ...g1 })).rejects.toMatchObject({ code: 'STATE_REPLAYED' });

    // Cross-store: a state from store 1 is invisible under store 2 RLS.
    const s2 = await startCustomerLogin(app, deps, { storeId, sessionId: a.sessionId });
    const g2 = shop.authorize(s2.authorizationUrl, customer);
    const foreign = await newSession(otherStoreId);
    await expect(completeCustomerLogin(app, deps, { storeId: otherStoreId, sessionId: foreign.sessionId, ...g2 })).rejects.toMatchObject({ code: 'STATE_INVALID' });

    // Nonce mismatch in a validly signed id_token.
    const s3 = await startCustomerLogin(app, deps, { storeId, sessionId: a.sessionId });
    const g3 = shop.authorize(s3.authorizationUrl, customer, { nonceOverride: 'attacker-nonce' });
    await expect(completeCustomerLogin(app, deps, { storeId, sessionId: a.sessionId, ...g3 })).rejects.toMatchObject({ code: 'NONCE_MISMATCH' });

    // PKCE: the authorization was bound to a different challenge.
    const s4 = await startCustomerLogin(app, deps, { storeId, sessionId: a.sessionId });
    const tampered = new URL(s4.authorizationUrl);
    tampered.searchParams.set('code_challenge', 'A'.repeat(43));
    const g4 = shop.authorize(tampered.toString(), customer);
    await expect(completeCustomerLogin(app, deps, { storeId, sessionId: a.sessionId, ...g4 })).rejects.toMatchObject({ code: 'TOKEN_EXCHANGE_FAILED' });

    // Forged signature (key not in JWKS).
    shop.forgeKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const s5 = await startCustomerLogin(app, deps, { storeId, sessionId: a.sessionId });
    const g5 = shop.authorize(s5.authorizationUrl, customer);
    await expect(completeCustomerLogin(app, deps, { storeId, sessionId: a.sessionId, ...g5 })).rejects.toMatchObject({ code: 'INVALID_ID_TOKEN' });
    shop.forgeKey = null;

    // Expired flow (10 minute TTL).
    const s6 = await startCustomerLogin(app, deps, { storeId, sessionId: a.sessionId });
    const g6 = shop.authorize(s6.authorizationUrl, customer);
    await expect(completeCustomerLogin(app, { ...deps, now: () => Date.now() + 11 * 60_000 }, { storeId, sessionId: a.sessionId, ...g6 })).rejects.toMatchObject({ code: 'FLOW_EXPIRED' });

    // Discovery issuer mismatch / untrusted endpoint.
    clearOidcCaches();
    shop.options.issuerOverride = 'https://shopify.com/authentication/1';
    await expect(startCustomerLogin(app, deps, { storeId, sessionId: a.sessionId })).rejects.toMatchObject({ code: 'ISSUER_MISMATCH' });
    clearOidcCaches();
    shop.options.issuerOverride = undefined;
    shop.options.untrustedTokenEndpoint = true;
    await expect(startCustomerLogin(app, deps, { storeId, sessionId: a.sessionId })).rejects.toMatchObject({ code: 'UNTRUSTED_ENDPOINT' });
    // No customer was created by any failed attempt.
    expect((await admin.query(`SELECT 1 FROM customers WHERE store_id=$1 AND external_id=$2`, [storeId, customer.gid])).rowCount).toBe(0);
  });

  it('isolates customer A from customer B and refreshes/logs out safely', async () => {
    const ca = shop.addCustomer(3);
    const cb = shop.addCustomer(4);
    shop.putOrder({ id: 'gid://shopify/Order/5003', name: '#5003', customerGid: ca.gid, currency: 'EUR', total: '80.00', refunded: '0.00', processedAt: '2026-11-20T10:00:00Z', updatedAt: '2026-11-20T10:00:00Z', fulfillments: [{ status: 'IN_TRANSIT', company: 'Synthetic Post', number: 'SYN123', url: 'https://track.synthetic.test/SYN123', eta: '2026-11-30T12:00:00Z', updatedAt: '2026-11-25T08:00:00Z' }] });
    shop.putOrder({ id: 'gid://shopify/Order/5004', name: '#5004', customerGid: cb.gid, currency: 'EUR', total: '15.00', refunded: '0.00', processedAt: '2026-11-21T10:00:00Z', updatedAt: '2026-11-21T10:00:00Z' });
    const la = await login(ca);
    const lb = await login(cb);
    expect(la.customerId).not.toBe(lb.customerId);
    const ordersA = await listAccountOrders(app, deps, storeId, la.sessionId);
    expect(ordersA.orders.map((o) => o.orderRef)).toEqual(['gid://shopify/Order/5003']);
    await expect(readAccountOrder(app, deps, storeId, lb.sessionId, 'gid://shopify/Order/5003')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const tracking = await readVerifiedOrderStatus(app, deps, storeId, la.sessionId, { limit: 3 });
    expect(tracking).toMatchObject({ status: 'READY', authenticated: true, orders: [{ orderRef: 'gid://shopify/Order/5003', carrier: 'Synthetic Post', trackingNumber: 'SYN123' }] });
    const anonymous = await newSession();
    expect(await readVerifiedOrderStatus(app, deps, storeId, anonymous.sessionId, { limit: 3 })).toMatchObject({ authenticated: false, orders: [] });

    // Refresh under row lock when the access token expired.
    shop.expireAccessTokens();
    const later = { ...deps, now: () => Date.now() + 2 * 3600_000 };
    shop.now = () => Date.now() + 2 * 3600_000;
    const refreshed = await resolveCustomerAccessToken(app, later, { storeId, sessionId: la.sessionId });
    expect(refreshed.customerId).toBe(la.customerId);
    expect((await admin.query(`SELECT token_version FROM customer_account_sessions WHERE store_id=$1 AND session_id=$2`, [storeId, la.sessionId])).rows[0].token_version).toBe(2);
    shop.now = () => Date.now();

    const out = await logoutCustomer(app, deps, { storeId, sessionId: la.sessionId, postLogoutRedirectUri: `https://${shop.storefrontHost}/` });
    expect(out.endSessionUrl).toContain('id_token_hint=');
    expect((await admin.query(`SELECT status FROM visitor_sessions WHERE session_id=$1`, [la.sessionId])).rows[0].status).toBe('revoked');
    await expect(resolveCustomerAccessToken(app, deps, { storeId, sessionId: la.sessionId })).rejects.toBeInstanceOf(CustomerAuthError);
    await expect(readAccountOrder(app, deps, storeId, la.sessionId, 'gid://shopify/Order/5003')).rejects.toBeInstanceOf(AccountReadError);
  });

  it('verifies webhook HMAC on raw bytes, dedups durably, processes out of order without double counting and keeps unverified orders unassociated', async () => {
    const customer = shop.addCustomer(5);
    const order = { id: 'gid://shopify/Order/6005', name: '#6005', customerGid: customer.gid, currency: 'EUR', total: '100.00', refunded: '30.00', processedAt: '2026-11-10T10:00:00Z', updatedAt: '2026-11-12T10:00:00Z', refunds: [{ id: 'gid://shopify/Refund/9005', amount: '30.00', createdAt: '2026-11-12T10:00:00Z' }] };
    shop.putOrder(order);
    const port = createShopifyAdminReadPort(adminConfig, shop.fetch);
    const bad = signedWebhook('orders/create', { id: 6005, admin_graphql_api_id: order.id, updated_at: '2026-11-10T10:00:00Z', customer: { id: 7005, email: 'leak@example.invalid' } }, { secret: 'wrong-secret-wrong-secret' });
    expect(await ingestShopifyWebhook(app, [binding], bad, env)).toMatchObject({ status: 'REJECTED', httpStatus: 401, reason: 'INVALID_SIGNATURE' });
    const tamperedBody = signedWebhook('orders/create', { id: 6005, admin_graphql_api_id: order.id, updated_at: '2026-11-10T10:00:00Z' });
    tamperedBody.rawBody = Buffer.from(tamperedBody.rawBody.toString().replace('6005', '6006'));
    expect((await ingestShopifyWebhook(app, [binding], tamperedBody, env)).status).toBe('REJECTED');
    expect(await ingestShopifyWebhook(app, [binding], signedWebhook('orders/create', {}, { shopDomain: 'unknown-shop.myshopify.com' }), env)).toMatchObject({ httpStatus: 401 });

    // Refund event arrives FIRST, then the older order creation; then a duplicate delivery.
    const refundHook = signedWebhook('refunds/create', { id: 9005, order_id: 6005, created_at: '2026-11-12T10:00:00Z' });
    const createHook = signedWebhook('orders/create', { id: 6005, admin_graphql_api_id: order.id, updated_at: '2026-11-10T10:00:00Z', customer: { id: 7005, email: 'leak@example.invalid', phone: '+33100000000' } });
    const r1 = await ingestShopifyWebhook(app, [binding], refundHook, env);
    const r2 = await ingestShopifyWebhook(app, [binding], createHook, env);
    const dup = await ingestShopifyWebhook(app, [binding], createHook, env);
    expect(r1.status).toBe('ACCEPTED');
    expect(r2.status).toBe('ACCEPTED');
    expect(dup.status).toBe('DUPLICATE');
    if (r1.status !== 'ACCEPTED' || r2.status !== 'ACCEPTED' || dup.status !== 'DUPLICATE') throw new Error('unreachable');
    expect(dup.inboxId).toBe(r2.inboxId);
    const stored = await admin.query(`SELECT payload FROM webhook_inbox WHERE inbox_id=$1`, [r2.inboxId]);
    expect(stored.rows[0].payload).not.toContain('leak@example.invalid');
    expect(stored.rows[0].payload).not.toContain('+33100000000');

    // Customer not yet verified → projected but unassociated.
    expect(await processWebhookInboxEvent(app, storeId, r1.inboxId, { admin: port, caches: cache })).toMatchObject({ status: 'PROCESSED', outcome: 'PROJECTED_UNASSOCIATED' });
    expect(await processWebhookInboxEvent(app, storeId, r2.inboxId, { admin: port, caches: cache })).toMatchObject({ status: 'PROCESSED' });
    expect((await processWebhookInboxEvent(app, storeId, r2.inboxId, { admin: port, caches: cache })).status).toBe('ALREADY_DONE');
    const projected = await admin.query(`SELECT customer_id, total_refunded_amount::text AS refunded FROM customer_orders WHERE store_id=$2 AND shopify_order_gid=$1`, [order.id, storeId]);
    expect(projected.rows[0]).toMatchObject({ customer_id: null, refunded: '30.000000' });
    expect((await admin.query(`SELECT count(*)::int AS n FROM customer_order_refunds WHERE store_id=$1`, [storeId])).rows[0].n).toBe(1);

    // Stale snapshot (older updatedAt) never overwrites newer state.
    const stale = await admin.connect();
    try {
      await stale.query('BEGIN');
      await stale.query(`SELECT set_config('app.store_id', $1, true)`, [storeId]);
      const outcome = await projectProviderOrder(stale, storeId, {
        orderGid: order.id, customerGid: customer.gid, name: '#6005', currency: 'EUR', totalAmount: '100.00', subtotalAmount: null, totalRefundedAmount: '0.00',
        financialStatus: 'PAID', fulfillmentStatus: 'UNFULFILLED', returnStatus: null, cancelledAt: null, cancelReason: null, processedAt: order.processedAt,
        createdAt: order.processedAt, updatedAt: '2026-11-10T10:00:00.000Z', test: false, lines: [], refunds: [], returns: [], transactions: [], fulfillments: [],
      }, 'ADMIN_API');
      expect(outcome.status).toBe('STALE');
      await stale.query('COMMIT');
    } finally {
      stale.release();
    }

    // Verified login associates by Shopify customer id only; metrics are net of refunds.
    const done = await login(customer);
    expect(done.linkedOrders).toBe(1);
    await grantCustomerPersonalization(app, storeId, done.customerId);
    const hook3 = signedWebhook('orders/updated', { id: 6005, admin_graphql_api_id: order.id, updated_at: '2026-11-12T10:00:00Z', customer: { id: 7005 } });
    const r3 = await ingestShopifyWebhook(app, [binding], hook3, env);
    if (r3.status !== 'ACCEPTED') throw new Error('expected accepted');
    expect(await processWebhookInboxEvent(app, storeId, r3.inboxId, { admin: port, caches: cache })).toMatchObject({ outcome: 'PROJECTED_ASSOCIATED' });
    const snapshot = await readCustomerCdpSnapshot(app, storeId, done.customerId, 'TRANSACTIONAL');
    expect(snapshot.metrics).toEqual([expect.objectContaining({ currency: 'EUR', orderCount: 1, grossAmount: '100', refundedAmount: '30', netAmount: '70' })]);

    // Bounded retries with backoff on provider throttling.
    shop.options.adminFailures = { status: 503, remaining: 1 };
    const r4 = await ingestShopifyWebhook(app, [binding], signedWebhook('orders/paid', { id: 6005, admin_graphql_api_id: order.id, updated_at: '2026-11-12T10:00:00Z' }), env);
    if (r4.status !== 'ACCEPTED') throw new Error('expected accepted');
    expect((await processWebhookInboxEvent(app, storeId, r4.inboxId, { admin: port, caches: cache })).status).toBe('RETRY_SCHEDULED');
    expect((await processWebhookInboxEvent(app, storeId, r4.inboxId, { admin: port, caches: cache })).status).toBe('NOT_DUE');
    expect((await processWebhookInboxEvent(app, storeId, r4.inboxId, { admin: port, caches: cache, now: () => new Date(Date.now() + 120_000) })).status).toBe('PROCESSED');
    const logged = await admin.query(`SELECT last_error, attempts FROM webhook_inbox WHERE inbox_id=$1`, [r4.inboxId]);
    expect(logged.rows[0].attempts).toBe(2);

    // An order placed by an unknown buyer stays unassociated.
    shop.putOrder({ id: 'gid://shopify/Order/6099', name: '#6099', customerGid: null, currency: 'EUR', total: '9.00', refunded: '0.00', processedAt: '2026-11-15T10:00:00Z', updatedAt: '2026-11-15T10:00:00Z' });
    const r5 = await ingestShopifyWebhook(app, [binding], signedWebhook('orders/create', { id: 6099, admin_graphql_api_id: 'gid://shopify/Order/6099', updated_at: '2026-11-15T10:00:00Z', customer: null }), env);
    if (r5.status !== 'ACCEPTED') throw new Error('expected accepted');
    expect(await processWebhookInboxEvent(app, storeId, r5.inboxId, { admin: port, caches: cache })).toMatchObject({ outcome: 'PROJECTED_UNASSOCIATED' });
  });

  it('computes deterministic metrics per currency and honours the 60-day history window / read_all_orders gate', async () => {
    const customer = shop.addCustomer(6);
    const done = await login(customer);
    const now = Date.now();
    const iso = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString();
    shop.putOrder({ id: 'gid://shopify/Order/7101', name: '#7101', customerGid: customer.gid, currency: 'EUR', total: '50.10', refunded: '0.00', processedAt: iso(5), updatedAt: iso(5) });
    shop.putOrder({ id: 'gid://shopify/Order/7102', name: '#7102', customerGid: customer.gid, currency: 'USD', total: '20.00', refunded: '5.00', processedAt: iso(10), updatedAt: iso(9) });
    shop.putOrder({ id: 'gid://shopify/Order/7103', name: '#7103', customerGid: customer.gid, currency: 'EUR', total: '10.20', refunded: '0.00', processedAt: iso(90), updatedAt: iso(1) });
    const port = createShopifyAdminReadPort(adminConfig, shop.fetch);
    const sync = await syncOrderHistory(app, port, storeId, { restart: true });
    expect(sync).toMatchObject({ status: 'COMPLETED', windowDays: 60 });
    const snap = await readCustomerCdpSnapshot(app, storeId, done.customerId, 'TRANSACTIONAL');
    expect(snap.metrics.map((m) => [m.currency, m.orderCount, m.netAmount])).toEqual([['EUR', 1, '50.1'], ['USD', 1, '15']]);
    expect(snap.coverage).toMatchObject({ status: 'COMPLETED', windowDays: 60 });
    await expect(readCustomerCdpSnapshot(app, storeId, done.customerId, 'PERSONALIZATION')).rejects.toBeInstanceOf(CdpPurposeDeniedError);

    // read_all_orders granted but NOT operator-approved → still 60 days.
    shop.adminScopes = ['read_orders', 'read_customers', 'read_all_orders'];
    expect((await syncOrderHistory(app, port, storeId, { restart: true })).windowDays).toBe(60);
    const approved = createShopifyAdminReadPort({ ...adminConfig, readAllOrdersApproved: true }, shop.fetch);
    expect(await syncOrderHistory(app, approved, storeId, { restart: true })).toMatchObject({ status: 'COMPLETED', windowDays: null });
    const full = await readCustomerCdpSnapshot(app, storeId, done.customerId, 'TRANSACTIONAL');
    expect(full.metrics.find((m) => m.currency === 'EUR')).toMatchObject({ orderCount: 2, netAmount: '60.3' });

    // Missing credentials / scopes degrade honestly.
    expect(await syncOrderHistory(app, null, storeId)).toMatchObject({ status: 'NOT_CONFIGURED' });
    shop.adminScopes = ['read_customers'];
    expect(await syncOrderHistory(app, port, storeId)).toMatchObject({ status: 'LIMITED_SCOPE' });
    expect(resolveCustomerAccountConfig(binding, {}).status).toBe('NOT_CONFIGURED');
    expect(resolveAdminConfig(binding, {}).status).toBe('NOT_CONFIGURED');
    shop.options.customerApiForbidden = true;
    expect(await listAccountOrders(app, deps, storeId, done.sessionId)).toMatchObject({ status: 'LIMITED_SCOPE', orders: [] });
    expect(await listAccountOrders(app, null, storeId, done.sessionId)).toMatchObject({ status: 'NOT_CONFIGURED' });
  });

  it('applies memory precedence: gift ≠ self, declared aversion beats inferred, corrections win, consent gates inference, withdrawal invalidates', async () => {
    const customer = shop.addCustomer(7);
    const done = await login(customer);
    const cid = done.customerId;
    const observedAt = new Date().toISOString();
    const evidence = (ref: string) => ({ kind: 'CONVERSATION' as const, ref, excerpt: null });
    // Without personalization consent, inferred proposals are refused; declarations are accepted.
    const refused = await submitMemoryCandidates(app, storeId, cid, 'AGENT_PROPOSAL', [
      { key: 'color', value: 'red', scope: 'PREFERENCE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'INFERRED', confidence: 0.6, observedAt, evidence: evidence('m1') },
    ]);
    expect(refused.rejected).toEqual([{ index: 0, reason: 'PERSONALIZATION_NOT_GRANTED' }]);
    await declareCustomerMemory(app, storeId, cid, { key: 'material', value: 'wool', scope: 'AVERSION', subject: 'SELF', polarity: 'NEGATIVE', provenance: 'DECLARED', confidence: 1, observedAt, evidence: { kind: 'ACCOUNT_FORM', ref: 'form-1', excerpt: null } });
    await grantCustomerPersonalization(app, storeId, cid);
    const proposals = await submitMemoryCandidates(app, storeId, cid, 'AGENT_PROPOSAL', [
      { key: 'material', value: 'wool', scope: 'PREFERENCE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'INFERRED', confidence: 0.9, observedAt, evidence: evidence('m2') },
      { key: 'style', value: 'minimal', scope: 'STYLE', subject: 'GIFT', polarity: 'POSITIVE', provenance: 'OBSERVED', confidence: 0.8, observedAt, evidence: evidence('m3') },
      { key: 'style', value: 'bohemian', scope: 'STYLE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'INFERRED', confidence: 0.7, observedAt, evidence: evidence('m4') },
      { key: 'health_need', value: 'diabetes', scope: 'PREFERENCE', subject: 'SELF', polarity: 'NEUTRAL', provenance: 'INFERRED', confidence: 0.9, observedAt, evidence: evidence('m5') },
      { key: 'budget', value: 'under 80 EUR', scope: 'BUDGET', subject: 'SELF', polarity: 'NEUTRAL', provenance: 'DECLARED', confidence: 1, observedAt, expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), evidence: evidence('m6') },
    ]);
    expect(proposals.rejected).toEqual([{ index: 3, reason: 'SENSITIVE_CATEGORY_REJECTED' }]);
    // Replayed identical proposals are deduplicated.
    const replay = await submitMemoryCandidates(app, storeId, cid, 'AGENT_PROPOSAL', [
      { key: 'style', value: 'bohemian', scope: 'STYLE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'INFERRED', confidence: 0.7, observedAt, evidence: evidence('m4') },
    ]);
    expect(replay.duplicates).toBe(1);
    const receipt = await consolidateCustomerMemory(app, storeId, cid, 'consolidation:1');
    expect(receipt).toMatchObject({ status: 'COMPLETED', accepted: 3, rejected: 1 });
    expect((await consolidateCustomerMemory(app, storeId, cid, 'consolidation:1')).replayed).toBe(true);
    const rejection = await admin.query(`SELECT rejection_reason FROM customer_memory_candidates WHERE customer_id=$1 AND status='REJECTED'`, [cid]);
    expect(rejection.rows.map((r) => r.rejection_reason)).toContain('DECLARED_AVERSION_OVERRIDES');

    const summary = await readCustomerMemorySummary(app, storeId, cid);
    expect(summary?.declared.map((d) => `${d.key}:${d.value}`).sort()).toEqual(['budget:under 80 EUR', 'material:wool']);
    expect(summary?.inferred.map((d) => `${d.key}:${d.value}`)).toEqual(['style:bohemian']);
    expect(summary?.gift.map((d) => `${d.key}:${d.value}`)).toEqual(['style:minimal']);
    expect(JSON.stringify(summary)).not.toContain('m4');

    // Correction (declared) supersedes the inferred value and is versioned.
    const listed = await listCustomerMemory(app, storeId, cid);
    const bohemian = listed.records.find((r) => r.value === 'bohemian')!;
    const corrected = await declareCustomerMemory(app, storeId, cid, { key: 'style', value: 'classic', scope: 'STYLE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'DECLARED', confidence: 1, observedAt: new Date().toISOString(), evidence: { kind: 'CORRECTION', ref: 'form-2', excerpt: null }, correctsMemoryId: bohemian.memoryId });
    expect(corrected.consolidation).toMatchObject({ accepted: 1 });
    const after = await listCustomerMemory(app, storeId, cid);
    const classic = after.records.find((r) => r.value === 'classic')!;
    expect(classic).toMatchObject({ version: 2, supersedesMemoryId: bohemian.memoryId, provenance: 'DECLARED' });
    expect(after.records.some((r) => r.value === 'bohemian')).toBe(false);
    expect(after.memoryVersion).toBeGreaterThan(summary!.memoryVersion);

    // Deletion: a stale proposal of the deleted value cannot restore it.
    await deleteCustomerMemory(app, storeId, cid, classic.memoryId, { cache: null });
    await submitMemoryCandidates(app, storeId, cid, 'AGENT_PROPOSAL', [
      { key: 'style', value: 'classic', scope: 'STYLE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'INFERRED', confidence: 0.9, observedAt, evidence: evidence('m7') },
    ]);
    await consolidateCustomerMemory(app, storeId, cid, 'consolidation:2');
    expect((await listCustomerMemory(app, storeId, cid)).records.some((r) => r.value === 'classic')).toBe(false);

    // Withdrawal: inferred memory + embeddings purged, version bumped, declared kept.
    const before = (await readCustomerMemorySummary(app, storeId, cid))!.memoryVersion;
    const withdrawn = await withdrawCustomerPersonalization(app, storeId, cid, cache);
    expect(withdrawn.memoryVersion).toBeGreaterThan(before);
    expect(deleted).toContain(`customer-memory:${storeId}:${cid}`);
    const finalSummary = await readCustomerMemorySummary(app, storeId, cid);
    expect(finalSummary).toMatchObject({ personalizationApplied: false, inferred: [], gift: [] });
    expect(finalSummary?.declared.map((d) => d.key).sort()).toEqual(['budget', 'material']);
    const consent = await admin.query(`SELECT granted, source FROM consent_records WHERE customer_id=$1 ORDER BY created_at`, [cid]);
    expect(consent.rows.map((r) => r.granted)).toEqual([true, false]);
  });

  it('exports, erases durably (tombstones, pgvector, Valkey) and never restores erased data from replays', async () => {
    const customer = shop.addCustomer(8);
    shop.putOrder({ id: 'gid://shopify/Order/8008', name: '#8008', customerGid: customer.gid, currency: 'EUR', total: '42.00', refunded: '0.00', processedAt: '2026-11-18T10:00:00Z', updatedAt: '2026-11-18T10:00:00Z' });
    const done = await login(customer);
    const cid = done.customerId;
    await grantCustomerPersonalization(app, storeId, cid);
    await declareCustomerMemory(app, storeId, cid, { key: 'size', value: 'M', scope: 'SIZE', subject: 'SELF', polarity: 'NEUTRAL', provenance: 'DECLARED', confidence: 1, observedAt: new Date().toISOString(), evidence: { kind: 'ACCOUNT_FORM', ref: 'form-9', excerpt: null } });
    const memoryId = (await listCustomerMemory(app, storeId, cid)).records[0]!.memoryId;
    await admin.query(`INSERT INTO customer_memory_embeddings (store_id, memory_id, customer_id, embedding, model, memory_version) VALUES ($1,$2,$3,'[0.1,0.2,0.3]','synthetic-local',1)`, [storeId, memoryId, cid]);
    const port = createShopifyAdminReadPort(adminConfig, shop.fetch);
    const create = await ingestShopifyWebhook(app, [binding], signedWebhook('orders/create', { id: 8008, admin_graphql_api_id: 'gid://shopify/Order/8008', updated_at: '2026-11-18T10:00:00Z', customer: { id: 7008 } }), env);
    if (create.status !== 'ACCEPTED') throw new Error('expected accepted');
    await processWebhookInboxEvent(app, storeId, create.inboxId, { admin: port, caches: cache });

    const exported = await exportCustomerData(app, storeId, cid);
    expect(exported.export.memory.map((m) => m.key)).toEqual(['size']);
    expect(exported.export.orders.map((o) => o.orderRef)).toEqual(['gid://shopify/Order/8008']);

    // Shopify customers/redact (mandatory compliance topic), delivered twice.
    const redactBody = { shop_id: Number(shop.shopId), shop_domain: shop.shopDomain, customer: { id: 7008, email: 'synthetic.customer.8@example.invalid' }, orders_to_redact: [8008] };
    const wrongShop = await ingestShopifyWebhook(app, [binding], signedWebhook('customers/redact', { ...redactBody, shop_id: 1 }), env);
    expect(wrongShop).toMatchObject({ status: 'REJECTED', reason: 'SHOP_IDENTITY_MISMATCH' });
    const redact = await ingestShopifyWebhook(app, [binding], signedWebhook('customers/redact', redactBody), env);
    if (redact.status !== 'ACCEPTED') throw new Error('expected accepted');
    expect(redact.privacy).toBe(true);
    expect(await processWebhookInboxEvent(app, storeId, redact.inboxId, { admin: port, caches: cache })).toMatchObject({ outcome: 'ERASURE_COMPLETED' });
    const again = await ingestShopifyWebhook(app, [binding], signedWebhook('customers/redact', redactBody), env);
    if (again.status !== 'ACCEPTED') throw new Error('expected accepted');
    expect(await processWebhookInboxEvent(app, storeId, again.inboxId, { admin: port, caches: cache })).toMatchObject({ outcome: 'ERASURE_ALREADY_COMPLETED' });

    const counts = await admin.query(
      `SELECT (SELECT count(*) FROM customer_memory_records WHERE customer_id=$1)::int AS memory,
              (SELECT count(*) FROM customer_memory_embeddings WHERE customer_id=$1)::int AS vectors,
              (SELECT count(*) FROM customer_profiles WHERE customer_id=$1)::int AS profiles,
              (SELECT count(*) FROM customer_identities WHERE customer_id=$1)::int AS identities,
              (SELECT count(*) FROM visitor_sessions WHERE customer_id=$1)::int AS sessions,
              (SELECT count(*) FROM customer_metrics WHERE customer_id=$1)::int AS metrics`,
      [cid],
    );
    expect(counts.rows[0]).toEqual({ memory: 0, vectors: 0, profiles: 0, identities: 0, sessions: 0, metrics: 0 });
    const retained = await admin.query(`SELECT customer_id, shopify_customer_gid, redacted_at, total_amount::text AS total FROM customer_orders WHERE store_id=$1 AND shopify_order_gid='gid://shopify/Order/8008'`, [storeId]);
    expect(retained.rows[0]).toMatchObject({ customer_id: null, shopify_customer_gid: null, total: '42.000000' });
    expect(retained.rows[0].redacted_at).not.toBeNull();
    expect((await admin.query(`SELECT status::text, external_id, erased_at FROM customers WHERE customer_id=$1`, [cid])).rows[0]).toMatchObject({ status: 'deleted', external_id: null });
    expect(deleted).toEqual(expect.arrayContaining([`customer-memory:${storeId}:${cid}`, `experience:${storeId}:session:${done.sessionId}`]));
    const steps = await admin.query(`SELECT step, status FROM privacy_request_steps WHERE store_id=$1 AND request_id IN (SELECT request_id FROM privacy_requests WHERE store_id=$1 AND origin='SHOPIFY_WEBHOOK' AND type='erasure')`, [storeId]);
    expect(steps.rows.map((r) => r.step)).toEqual(expect.arrayContaining(['TOMBSTONE_WRITTEN', 'MEMORY_ERASED', 'VECTOR_INDEX_ERASED', 'ORDERS_DELINKED_RETAINED', 'IDENTITY_ERASED', 'CACHE_INVALIDATED']));
    // The runtime role cannot remove tombstones.
    await expect(app.query(`DELETE FROM privacy_erasure_tombstones`)).rejects.toThrow();

    // Stale replay of the old order webhook never re-links the erased subject.
    const replay = await ingestShopifyWebhook(app, [binding], signedWebhook('orders/updated', { id: 8008, admin_graphql_api_id: 'gid://shopify/Order/8008', updated_at: '2026-11-18T10:00:00Z', customer: { id: 7008 } }), env);
    if (replay.status !== 'ACCEPTED') throw new Error('expected accepted');
    await processWebhookInboxEvent(app, storeId, replay.inboxId, { admin: port, caches: cache });
    expect((await admin.query(`SELECT customer_id, shopify_customer_gid FROM customer_orders WHERE store_id=$1 AND shopify_order_gid='gid://shopify/Order/8008'`, [storeId])).rows[0]).toEqual({ customer_id: null, shopify_customer_gid: null });
    // Stale memory job for the erased customer is refused.
    await expect(submitMemoryCandidates(app, storeId, cid, 'AGENT_PROPOSAL', [{ key: 'size', value: 'M', scope: 'SIZE', subject: 'SELF', polarity: 'NEUTRAL', provenance: 'DECLARED', confidence: 1, observedAt: new Date().toISOString(), evidence: { kind: 'ACCOUNT_FORM', ref: 'r', excerpt: null } }])).rejects.toMatchObject({ code: 'CUSTOMER_NOT_ACTIVE' });
    expect((await consolidateCustomerMemory(app, storeId, cid, 'stale-job')).status).toBe('SKIPPED_ERASED');
    expect(await readCustomerMemorySummary(app, storeId, cid)).toBeNull();
    // A later fresh login is a new relationship: nothing old is restored.
    const relogin = await login(customer);
    expect(relogin.customerId).not.toBe(cid);
    expect(relogin.linkedOrders).toBe(0);
    expect((await listCustomerMemory(app, storeId, relogin.customerId)).records).toEqual([]);

    // Customer-initiated erasure request + durable execution (idempotent).
    const req = await createPrivacyRequest(app, { storeId, type: 'erasure', origin: 'CUSTOMER', customerId: relogin.customerId, dedupeKey: `customer:erasure:${relogin.customerId}` });
    const dupReq = await createPrivacyRequest(app, { storeId, type: 'erasure', origin: 'CUSTOMER', customerId: relogin.customerId, dedupeKey: `customer:erasure:${relogin.customerId}` });
    expect(dupReq.requestId).toBe(req.requestId);
    expect((await executeErasureRequest(app, storeId, req.requestId, { client: null })).status).toBe('completed');
    expect((await executeErasureRequest(app, storeId, req.requestId, { client: null })).status).toBe('already_completed');
  });

  it('keeps every FL09 table store-scoped under FORCE RLS', async () => {
    const customer = shop.addCustomer(9);
    const done = await login(customer);
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.store_id', $1, true)`, [otherStoreId]);
      for (const table of ['customer_profiles', 'customer_account_sessions', 'customer_identities', 'customer_timeline', 'customer_orders']) {
        const r = await client.query(`SELECT count(*)::int AS n FROM ${table} WHERE customer_id=$1`, [done.customerId]);
        expect(r.rows[0].n).toBe(0);
      }
      await expect(client.query(`INSERT INTO customer_timeline (store_id, customer_id, kind, dedupe_key, occurred_at) VALUES ($1,$2,'ACCOUNT_LINKED','x',now())`, [storeId, done.customerId])).rejects.toThrow();
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('recovers inbox rows stranded by an interrupted worker through expired leases, fences the stale holder and dead-letters exhausted leases', async () => {
    const order = { id: 'gid://shopify/Order/8201', name: '#8201', customerGid: null, currency: 'EUR', total: '40.00', refunded: '0.00', processedAt: '2026-11-20T10:00:00Z', updatedAt: '2026-11-20T10:00:00Z', refunds: [] };
    shop.putOrder(order);
    const port = createShopifyAdminReadPort(adminConfig, shop.fetch);
    const hook = await ingestShopifyWebhook(app, [binding], signedWebhook('orders/create', { id: 8201, admin_graphql_api_id: order.id, updated_at: order.updatedAt }), env);
    if (hook.status !== 'ACCEPTED') throw new Error('ingest');

    // Worker interrupted after claiming: row is `processing` with a LIVE lease → not reclaimable yet.
    await admin.query(`UPDATE webhook_inbox SET status='processing', attempts=1, lease_token=gen_random_uuid(), lease_expires_at=now()+interval '5 minutes' WHERE store_id=$1 AND inbox_id=$2`, [storeId, hook.inboxId]);
    expect(await listDueWebhookEvents(app, storeId)).not.toContain(hook.inboxId);
    expect((await processWebhookInboxEvent(app, storeId, hook.inboxId, { admin: port, caches: cache })).status).toBe('NOT_DUE');
    // Lease expires (worker never came back) → the recovery sweep reclaims and finishes it.
    await admin.query(`UPDATE webhook_inbox SET lease_expires_at=now()-interval '1 second' WHERE store_id=$1 AND inbox_id=$2`, [storeId, hook.inboxId]);
    expect(await listDueWebhookEvents(app, storeId)).toContain(hook.inboxId);
    const sweep = await runCustomerRecoverySweep(app, storeId, 'test-sweep-1', { admin: port, cacheClient: null });
    expect(sweep.webhooks).toMatchObject({ attempted: 1, processed: 1 });
    const row = await admin.query(`SELECT status::text, attempts, lease_token, lease_expires_at, outcome FROM webhook_inbox WHERE store_id=$1 AND inbox_id=$2`, [storeId, hook.inboxId]);
    expect(row.rows[0]).toMatchObject({ status: 'processed', attempts: 2, lease_token: null, lease_expires_at: null, outcome: 'PROJECTED_UNASSOCIATED' });

    // Fencing: a slow holder whose lease expired cannot commit after another worker reclaimed the row.
    const order2 = { ...order, id: 'gid://shopify/Order/8202', name: '#8202' };
    shop.putOrder(order2);
    const hook2 = await ingestShopifyWebhook(app, [binding], signedWebhook('orders/create', { id: 8202, admin_graphql_api_id: order2.id, updated_at: order2.updatedAt }), env);
    if (hook2.status !== 'ACCEPTED') throw new Error('ingest');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    const slowPort = { ...port, readOrder: async (...args: Parameters<typeof port.readOrder>) => { entered(); await gate; return port.readOrder(...args); } };
    const slow = processWebhookInboxEvent(app, storeId, hook2.inboxId, { admin: slowPort, caches: cache });
    await reached;
    await admin.query(`UPDATE webhook_inbox SET lease_expires_at=now()-interval '1 second' WHERE store_id=$1 AND inbox_id=$2`, [storeId, hook2.inboxId]);
    expect((await processWebhookInboxEvent(app, storeId, hook2.inboxId, { admin: port, caches: cache })).status).toBe('PROCESSED');
    release();
    expect((await slow).status).toBe('LEASE_LOST');
    expect((await admin.query(`SELECT count(*)::int AS n FROM customer_orders WHERE store_id=$1 AND shopify_order_gid=$2`, [storeId, order2.id])).rows[0].n).toBe(1);
    expect((await admin.query(`SELECT status::text FROM webhook_inbox WHERE store_id=$1 AND inbox_id=$2`, [storeId, hook2.inboxId])).rows[0].status).toBe('processed');

    // A lease that expires after the final allowed attempt becomes an explicit dead letter.
    const hook3 = await ingestShopifyWebhook(app, [binding], signedWebhook('orders/create', { id: 8203, admin_graphql_api_id: 'gid://shopify/Order/8203', updated_at: order.updatedAt }), env);
    if (hook3.status !== 'ACCEPTED') throw new Error('ingest');
    await admin.query(`UPDATE webhook_inbox SET status='processing', attempts=5, lease_token=gen_random_uuid(), lease_expires_at=now()-interval '1 second' WHERE store_id=$1 AND inbox_id=$2`, [storeId, hook3.inboxId]);
    const sweep2 = await runCustomerRecoverySweep(app, storeId, 'test-sweep-2', { admin: port, cacheClient: null });
    expect(sweep2.leasesDeadLettered).toBe(1);
    expect((await admin.query(`SELECT status::text, outcome, lease_token FROM webhook_inbox WHERE store_id=$1 AND inbox_id=$2`, [storeId, hook3.inboxId])).rows[0]).toMatchObject({ status: 'failed', outcome: 'DEAD_LETTER', lease_token: null });
    // Never-dispatched rows (API dispatch failed) are also re-driven by the sweep.
    const hook4 = await ingestShopifyWebhook(app, [binding], signedWebhook('orders/create', { id: 8201, admin_graphql_api_id: order.id, updated_at: order.updatedAt }), env);
    if (hook4.status !== 'ACCEPTED') throw new Error('ingest');
    expect((await runCustomerRecoverySweep(app, storeId, 'test-sweep-3', { admin: port, cacheClient: null })).webhooks.processed).toBe(1);
  });

  it('resumes stranded memory consolidation and pending erasures; REAUTH_REQUIRED, revoked and erased sessions get no private context', async () => {
    const customer = shop.addCustomer(12);
    const done = await login(customer);
    const cid = done.customerId;
    const scope = { storeId, country: 'FR', language: 'FR', currency: 'EUR' };
    const binding1 = { sessionId: done.sessionId, status: 'active' as const, customerId: cid };
    await declareCustomerMemory(app, storeId, cid, { key: 'color', value: 'navy', scope: 'PREFERENCE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'DECLARED', confidence: 1, observedAt: new Date().toISOString(), evidence: { kind: 'ACCOUNT_FORM', ref: 'form-12', excerpt: null } });
    expect((await readAccountSessionState(app, storeId, done.sessionId)).state).toBe('AUTHENTICATED');
    expect((await loadExperienceContext(app, scope, binding1)).customerMemory?.declared.map((d) => d.value)).toEqual(['navy']);

    // REAUTH_REQUIRED (access token expired, no refresh token): no private context anywhere.
    await admin.query(`UPDATE customer_account_sessions SET access_expires_at=now()-interval '1 minute', refresh_ciphertext=NULL, refresh_nonce=NULL, refresh_tag=NULL WHERE store_id=$1 AND session_id=$2`, [storeId, done.sessionId]);
    expect((await readAccountSessionState(app, storeId, done.sessionId)).state).toBe('REAUTH_REQUIRED');
    expect((await loadExperienceContext(app, scope, binding1)).customerMemory).toBeUndefined();
    await admin.query(`UPDATE customer_account_sessions SET status='REAUTH_REQUIRED', access_expires_at=now()+interval '1 hour' WHERE store_id=$1 AND session_id=$2`, [storeId, done.sessionId]);
    expect((await readAccountSessionState(app, storeId, done.sessionId)).state).toBe('REAUTH_REQUIRED');
    expect((await loadExperienceContext(app, scope, binding1)).customerMemory).toBeUndefined();

    // Stranded memory candidates (consolidation dispatch failed) are consolidated by the sweep.
    await grantCustomerPersonalization(app, storeId, cid);
    await submitMemoryCandidates(app, storeId, cid, 'AGENT_PROPOSAL', [
      { key: 'fit', value: 'relaxed', scope: 'STYLE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'INFERRED', confidence: 0.7, observedAt: new Date().toISOString(), evidence: { kind: 'CONVERSATION', ref: 'msg:recovery', excerpt: null } },
    ]);
    expect((await runCustomerRecoverySweep(app, storeId, 'test-sweep-mem-0', { admin: null, cacheClient: null })).memory.customers).toBe(0); // within grace
    await admin.query(`UPDATE customer_memory_candidates SET created_at=now()-interval '10 minutes' WHERE store_id=$1 AND customer_id=$2 AND status='PENDING'`, [storeId, cid]);
    const memSweep = await runCustomerRecoverySweep(app, storeId, 'test-sweep-mem-1', { admin: null, cacheClient: null });
    expect(memSweep.memory).toEqual({ customers: 1, consolidated: 1 });
    expect((await admin.query(`SELECT count(*)::int AS n FROM customer_memory_candidates WHERE store_id=$1 AND customer_id=$2 AND status='PENDING'`, [storeId, cid])).rows[0].n).toBe(0);

    // Revoked (logout): anonymous everywhere.
    const other = await login(shop.addCustomer(13));
    await logoutCustomer(app, deps, { storeId, sessionId: other.sessionId, postLogoutRedirectUri: `https://${shop.storefrontHost}/` });
    expect((await readAccountSessionState(app, storeId, other.sessionId)).state).toBe('ANONYMOUS');

    // Customer erasure whose workflow dispatch failed stays `pending`; the sweep resumes it.
    const req = await createPrivacyRequest(app, { storeId, type: 'erasure', origin: 'CUSTOMER', customerId: cid, dedupeKey: `customer:${cid}:erasure:recovery` });
    await admin.query(`UPDATE privacy_requests SET updated_at=now()-interval '10 minutes' WHERE store_id=$1 AND request_id=$2`, [storeId, req.requestId]);
    const deletedKeys: string[] = [];
    const cacheClient = { eval: async () => 0, get: async () => null, set: async () => 'OK', del: async (key: string) => { deletedKeys.push(key); return 1; } };
    const erasureSweep = await runCustomerRecoverySweep(app, storeId, 'test-sweep-erasure', { admin: null, cacheClient });
    expect(erasureSweep.erasures).toMatchObject({ attempted: 1, completed: 1 });
    expect((await admin.query(`SELECT status::text FROM privacy_requests WHERE store_id=$1 AND request_id=$2`, [storeId, req.requestId])).rows[0].status).toBe('completed');
    expect(deletedKeys.length).toBeGreaterThan(0);
    expect((await readAccountSessionState(app, storeId, done.sessionId)).state).toBe('ANONYMOUS');
    expect((await readCustomerMemorySummary(app, storeId, cid))).toBeNull();
    // Already-completed requests are not swept again.
    expect((await runCustomerRecoverySweep(app, storeId, 'test-sweep-erasure-2', { admin: null, cacheClient })).erasures.attempted).toBe(0);
  });
});
