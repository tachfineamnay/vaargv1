import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { claimCartOperation, startCartOperation, finishCartOperation, recordCartEffect, reconcileCartOperation, readCartReference, cartRecoveryOperation, abandonUnknownCartCreation } from '../../src/commerce/cart-operations.js';
import { createCartReferenceCipher } from '../../src/commerce/cart-reference.js';
import { createCartApplication } from '../../src/commerce/cart-application.js';
import { createShopifyCart } from '../../src/commerce/shopify-cart.js';

const url = process.env.FL08_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/^\/vaarg_fl08_test(?:[0-9]+)?$/.test(parsed.pathname)) throw new Error('A dedicated local FL08 database is required');
}
const run = url ? describe : describe.skip;
run('FL08 durable cart operations', () => {
  let admin: Pool;
  let app: Pool;
  const role = `fl08_${randomUUID().replaceAll('-', '')}`;
  const storeId = randomUUID();
  const otherStoreId = randomUUID();
  const sessionId = randomUUID();
  const otherSessionId = randomUUID();
  beforeAll(async () => {
    if (!url) throw new Error('test URL required');
    await runMigrations(url);
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE ROLE ${role} LOGIN INHERIT PASSWORD 'synthetic_test_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await admin.query(`GRANT vaarg_app TO ${role}`);
    await admin.query('INSERT INTO stores(store_id, slug, name) VALUES ($1,$2,$3),($4,$5,$3)', [storeId, `fl08-${storeId}`, 'Synthetic', otherStoreId, `fl08-${otherStoreId}`]);
    await admin.query("INSERT INTO visitor_sessions(store_id,session_id,token_hash,status,expires_at) VALUES ($1,$2,'synthetic-a','active',now()+interval '1 hour'),($3,$4,'synthetic-b','active',now()+interval '1 hour')", [storeId, sessionId, otherStoreId, otherSessionId]);
    const appUrl = new URL(url); appUrl.username = role; appUrl.password = 'synthetic_test_password';
    app = new Pool({ connectionString: appUrl.toString(), max: 4 });
  }, 30000);
  afterAll(async () => { await app?.end(); if (admin) { await admin.query(`DROP ROLE IF EXISTS ${role}`); await admin.end(); } });
  it('serializes duplicate creation, detects a different payload and rejects another store session', async () => {
    const scope = { storeId, sessionId, country: 'FR', language: 'FR', currency: 'EUR' };
    const input = { idempotencyKey: 'synthetic-key', kind: 'CREATE' as const, payload: {} };
    const claims = await Promise.all([claimCartOperation(app, scope, input), claimCartOperation(app, scope, input)]);
    expect(claims.map(claim => claim.status).sort()).toEqual(['CLAIMED', 'PENDING']);
    expect((await claimCartOperation(app, scope, { ...input, payload: { different: true } })).status).toBe('CONFLICT');
    await expect(claimCartOperation(app, { ...scope, sessionId: otherSessionId }, { ...input, idempotencyKey: 'other' })).rejects.toThrow('SESSION_NOT_ACTIVE');
  });
  it('rejects a provider reference without an authenticated encryption nonce and tag', async () => {
    const session = randomUUID();
    await admin.query("INSERT INTO visitor_sessions(store_id,session_id,token_hash,status,expires_at) VALUES ($1,$2,$3,'active',now()+interval '1 hour')", [storeId, session, `synthetic-${session}`]);
    await expect(admin.query(`INSERT INTO cart_links (store_id,cart_link_id,session_id,country,language,currency,expires_at,provider_reference_ciphertext,key_version)
      VALUES ($1,$2,$3,'FR','FR','EUR',now()+interval '1 hour',$4,'v1')`, [storeId, randomUUID(), session, Buffer.from('synthetic')])).rejects.toThrow();
  });
  it('fences expired execution and never redispatches an ambiguous mutation', async () => {
    const session = randomUUID();
    await admin.query("INSERT INTO visitor_sessions(store_id,session_id,token_hash,status,expires_at) VALUES ($1,$2,$3,'active',now()+interval '1 hour')", [storeId, session, `synthetic-${session}`]);
    const scope = { storeId, sessionId: session, country: 'FR', language: 'FR', currency: 'EUR' };
    const claimed = await claimCartOperation(app, scope, { idempotencyKey: 'first', kind: 'CREATE', payload: {} });
    if (!claimed.operationId) throw new Error('expected claim');
    const owner = randomUUID();
    const started = await startCartOperation(app, scope, claimed.operationId, owner);
    expect(started.status).toBe('EXECUTING');
    await admin.query("UPDATE cart_operations SET lease_until=now()-interval '1 second' WHERE store_id=$1 AND operation_id=$2", [storeId, claimed.operationId]);
    expect((await startCartOperation(app, scope, claimed.operationId, randomUUID())).status).toBe('UNKNOWN');
    const cipher = createCartReferenceCipher('v1', Buffer.alloc(32, 7));
    expect(await finishCartOperation(app, scope, claimed.operationId, owner, started.fence!, { status: 'APPLIED', providerReference: 'gid://shopify/Cart/synthetic?key=secret' }, cipher)).toBe(false);
    expect((await claimCartOperation(app, scope, { idempotencyKey: 'next', kind: 'ADD', payload: {} })).status).toBe('BUSY');
  });
  it('persists an applied create only as a store-bound encrypted reference', async () => {
    const session = randomUUID();
    await admin.query("INSERT INTO visitor_sessions(store_id,session_id,token_hash,status,expires_at) VALUES ($1,$2,$3,'active',now()+interval '1 hour')", [storeId, session, `synthetic-${session}`]);
    const scope = { storeId, sessionId: session, country: 'FR', language: 'FR', currency: 'EUR' };
    const claim = await claimCartOperation(app, scope, { idempotencyKey: 'create', kind: 'CREATE', payload: {} });
    if (!claim.operationId) throw new Error('expected claim');
    const owner = randomUUID();
    expect((await startCartOperation(app, { ...scope, currency: 'USD' }, claim.operationId, owner)).status).toBe('UNAVAILABLE');
    const execution = await startCartOperation(app, scope, claim.operationId, owner);
    const cipher = createCartReferenceCipher('v1', Buffer.alloc(32, 7));
    const secret = 'gid://shopify/Cart/synthetic?key=secret';
    expect(await finishCartOperation(app, { ...scope, currency: 'USD' }, claim.operationId, owner, execution.fence!, { status: 'APPLIED', providerReference: secret }, cipher)).toBe(false);
    expect(await finishCartOperation(app, scope, claim.operationId, owner, execution.fence!, { status: 'APPLIED', providerReference: secret }, cipher)).toBe(true);
    const rows = await admin.query('SELECT * FROM cart_links WHERE store_id=$1 AND session_id=$2', [storeId, session]);
    const row = rows.rows[0];
    expect(row.cart_version).toBe('1');
    expect(row.provider_reference_ciphertext.includes(Buffer.from(secret))).toBe(false);
    expect(cipher.decrypt({ storeId, cartLinkId: row.cart_link_id }, { keyVersion: row.key_version, nonce: row.provider_reference_nonce, tag: row.provider_reference_tag, ciphertext: row.provider_reference_ciphertext })).toBe(secret);
    expect((await readCartReference(app, scope, cipher))?.reference).toBe(secret);
    await expect(readCartReference(app, { ...scope, sessionId: otherSessionId }, cipher)).rejects.toThrow('SESSION_NOT_ACTIVE');
    expect((await claimCartOperation(app, scope, { idempotencyKey: 'another-create', kind: 'CREATE', payload: {} })).status).toBe('ALREADY_EXISTS');
    const next = await claimCartOperation(app, scope, { idempotencyKey: 'next', kind: 'ADD', payload: {} });
    expect(next.status).toBe('CLAIMED');
    await expect(admin.query("UPDATE cart_operations SET expected_effect_hash=$3 WHERE store_id=$1 AND operation_id=$2", [storeId, next.operationId, 'a'.repeat(64)])).rejects.toThrow();
    const nextOwner = randomUUID();
    const nextExecution = await startCartOperation(app, scope, next.operationId!, nextOwner);
    const baseline = 'a'.repeat(64); const expected = 'b'.repeat(64);
    expect(await recordCartEffect(app, scope, next.operationId!, nextOwner, nextExecution.fence!, baseline, expected)).toBe(true);
    await admin.query("UPDATE cart_operations SET lease_until=now()-interval '1 second' WHERE store_id=$1 AND operation_id=$2", [storeId, next.operationId]);
    expect((await startCartOperation(app, scope, next.operationId!, randomUUID())).status).toBe('UNKNOWN');
    expect(await reconcileCartOperation(app, scope, next.operationId!, 'c'.repeat(64))).toBe('UNKNOWN');
    expect(await reconcileCartOperation(app, scope, next.operationId!, expected)).toBe('APPLIED');
    expect((await admin.query('SELECT cart_version FROM cart_links WHERE store_id=$1 AND session_id=$2', [storeId, session])).rows[0].cart_version).toBe('2');
  });
  it('creates one cart for concurrent retries without exposing the provider cart secret', async () => {
    const session = randomUUID();
    await admin.query("INSERT INTO visitor_sessions(store_id,session_id,token_hash,status,expires_at) VALUES ($1,$2,$3,'active',now()+interval '1 hour')", [storeId, session, `synthetic-${session}`]);
    const scope = { storeId, sessionId: session, country: 'FR', language: 'FR', currency: 'EUR' };
    const providerId = 'gid://shopify/Cart/synthetic?key=secret';
    let creates = 0;
    const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { query: string };
      const context = { country: 'FR', language: 'FR' };
      if (request.query.includes('cartCreate(')) {
        creates++;
        await new Promise(resolve => setTimeout(resolve, 50));
        return new Response(JSON.stringify({ data: { cartCreate: { cart: { id: providerId }, userErrors: [], warnings: [] } }, extensions: { context } }), { headers: { 'x-shopify-api-version': '2026-10' } });
      }
      const money = { amount: '0.00', currencyCode: 'EUR' };
      return new Response(JSON.stringify({ data: { localization: { country: { currency: { isoCode: 'EUR' } } }, cart: { id: providerId, checkoutUrl: 'https://example.myshopify.com/checkouts/synthetic', updatedAt: '2026-01-01T00:00:00Z', totalQuantity: 0, buyerIdentity: { countryCode: 'FR' }, discountCodes: [], cost: { subtotalAmount: money, totalAmount: money }, lines: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }, extensions: { context } }), { headers: { 'x-shopify-api-version': '2026-10' } });
    };
    const shop = createShopifyCart({ domain: 'example.myshopify.com', token: 'synthetic', apiVersion: '2026-10' }, { expectedCurrency: 'EUR', rateLimiter: { acquire: async () => undefined }, fetcher });
    if (shop.status !== 'READY') throw new Error('expected configured');
    const service = createCartApplication({ pool: app, port: shop.port, cipher: createCartReferenceCipher('v1', Buffer.alloc(32, 7)), lineKey: Buffer.alloc(32, 7) });
    await Promise.all([service.ensureCart(scope, 'same-key'), service.ensureCart(scope, 'same-key')]);
    const view = await service.getCart(scope);
    expect(view.status).toBe('READY');
    expect(creates).toBe(1);
    expect(JSON.stringify(view)).not.toContain(providerId);
    expect(JSON.stringify(view)).not.toContain('key=secret');
  });
  it('does not retry an ambiguous provider create across application requests', async () => {
    const session = randomUUID();
    await admin.query("INSERT INTO visitor_sessions(store_id,session_id,token_hash,status,expires_at) VALUES ($1,$2,$3,'active',now()+interval '1 hour')", [storeId, session, `synthetic-${session}`]);
    const scope = { storeId, sessionId: session, country: 'FR', language: 'FR', currency: 'EUR' };
    let calls = 0;
    const fetcher = async () => { calls++; throw new Error('synthetic disconnect after dispatch'); };
    const shop = createShopifyCart({ domain: 'example.myshopify.com', token: 'synthetic', apiVersion: '2026-10' }, { expectedCurrency: 'EUR', rateLimiter: { acquire: async () => undefined }, fetcher });
    if (shop.status !== 'READY') throw new Error('expected configured');
    const service = createCartApplication({ pool: app, port: shop.port, cipher: createCartReferenceCipher('v1', Buffer.alloc(32, 7)), lineKey: Buffer.alloc(32, 7) });
    expect((await service.ensureCart(scope, 'key')).status).toBe('UNKNOWN');
    expect((await service.ensureCart(scope, 'key')).status).toBe('UNKNOWN');
    expect((await service.ensureCart(scope, 'another-key')).status).toBe('UNKNOWN');
    expect(calls).toBe(1);
  });
  it('validates the current variant and makes an idempotent Shopify line addition', async () => {
    const session = randomUUID();
    await admin.query("INSERT INTO visitor_sessions(store_id,session_id,token_hash,status,expires_at) VALUES ($1,$2,$3,'active',now()+interval '1 hour')", [storeId, session, `synthetic-${session}`]);
    const scope = { storeId, sessionId: session, country: 'FR', language: 'FR', currency: 'EUR' };
    const id = 'gid://shopify/Cart/synthetic?key=secret';
    const context = { country: 'FR', language: 'FR' }; const money = { amount: '12.00', currencyCode: 'EUR' };
    let quantity = 0; let adds = 0; let available = true; let disconnect = false; let stockWarning = false;
    const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { query: string };
      let data: unknown;
      if (request.query.includes('cartCreate(')) data = { cartCreate: { cart: { id }, userErrors: [], warnings: [] } };
      else if (request.query.includes('node(id:')) data = { localization: { country: { currency: { isoCode: 'EUR' } } }, node: { __typename: 'ProductVariant', id: 'gid://shopify/ProductVariant/1', availableForSale: available, requiresComponents: false, quantityAvailable: 5, quantityRule: { minimum: 1, maximum: 5, increment: 1 }, price: money, product: { id: 'gid://shopify/Product/1', requiresSellingPlan: false } } };
      else if (request.query.includes('cartLinesAdd(')) { adds++; if (!stockWarning) quantity += 1; if (disconnect) throw new Error('synthetic disconnect after dispatch'); data = { cartLinesAdd: { cart: { id }, userErrors: [], warnings: stockWarning ? [{ code: 'MERCHANDISE_NOT_ENOUGH_STOCK', message: 'Synthetic stock warning', target: id }] : [] } }; }
      else data = { localization: { country: { currency: { isoCode: 'EUR' } } }, cart: { id, checkoutUrl: 'https://example.myshopify.com/checkouts/synthetic', updatedAt: '2026-01-01T00:00:00Z', totalQuantity: quantity, buyerIdentity: { countryCode: 'FR' }, discountCodes: [], cost: { subtotalAmount: money, totalAmount: money }, lines: { nodes: quantity ? [{ id: 'gid://shopify/CartLine/1', quantity, attributes: [], cost: { totalAmount: money }, merchandise: { id: 'gid://shopify/ProductVariant/1', title: 'Small', availableForSale: true, price: money, product: { id: 'gid://shopify/Product/1', title: 'Synthetic', handle: 'synthetic' } } }] : [], pageInfo: { hasNextPage: false, endCursor: null } } } };
      return new Response(JSON.stringify({ data, extensions: { context } }), { headers: { 'x-shopify-api-version': '2026-10' } });
    };
    const shop = createShopifyCart({ domain: 'example.myshopify.com', token: 'synthetic', apiVersion: '2026-10' }, { expectedCurrency: 'EUR', rateLimiter: { acquire: async () => undefined }, fetcher });
    if (shop.status !== 'READY') throw new Error('expected configured');
    const service = createCartApplication({ pool: app, port: shop.port, cipher: createCartReferenceCipher('v1', Buffer.alloc(32, 7)), lineKey: Buffer.alloc(32, 7) });
    const input = { productId: 'gid://shopify/Product/1', variantId: 'gid://shopify/ProductVariant/1', quantity: 1, expectedPrice: money };
    expect((await service.add(scope, 'addition-key', input)).status).toBe('READY');
    expect((await service.add(scope, 'addition-key', input)).status).toBe('READY');
    expect((await service.add(scope, 'addition-key', { ...input, quantity: 2 })).status).toBe('CONFLICT');
    expect((await service.add(scope, 'addition-key', { ...input, expectedPrice: { amount: '12.00', currencyCode: 'USD' } })).status).toBe('CONFLICT');
    expect(adds).toBe(1);
    expect((await service.add(scope, 'invalid-product', { ...input, productId: 'gid://shopify/Product/2' })).status).toBe('UNAVAILABLE');
    expect((await service.add(scope, 'old-price', { ...input, expectedPrice: { amount: '11.00', currencyCode: 'EUR' } })).status).toBe('PRICE_CHANGED');
    available = false;
    expect((await service.add(scope, 'out-of-stock', input)).status).toBe('UNAVAILABLE');
    available = true; stockWarning = true;
    const warningResult = await service.add(scope, 'stock-warning', input);
    expect(warningResult.status).toBe('READY');
    if (warningResult.status === 'READY') expect(warningResult.warnings).toContain('STOCK_CHANGED');
    expect(JSON.stringify(warningResult)).not.toContain('key=secret');
    const warningRetry = await service.add(scope, 'stock-warning', input);
    if (warningRetry.status !== 'READY') throw new Error('expected cart');
    expect(warningRetry.warnings).toContain('STOCK_CHANGED');
    stockWarning = false; disconnect = true;
    expect((await service.add(scope, 'ambiguous', input)).status).toBe('UNKNOWN');
    expect((await service.add(scope, 'ambiguous', input)).status).toBe('UNKNOWN');
    expect(adds).toBe(3);
  });
  it('recovers never-dispatched PENDING work and fences abandoned unreferenced creates without crossing market scope', async () => {
    const session = randomUUID();
    await admin.query("INSERT INTO visitor_sessions(store_id,session_id,token_hash,status,expires_at) VALUES ($1,$2,$3,'active',now()+interval '1 hour')", [storeId, session, `synthetic-${session}`]);
    const scope = { storeId, sessionId: session, country: 'FR', language: 'FR', currency: 'EUR' };
    const pending = await claimCartOperation(app, scope, { idempotencyKey: 'pending-recovery', kind: 'CREATE', payload: {} });
    await admin.query("UPDATE cart_operations SET created_at=now()-interval '1 minute' WHERE store_id=$1 AND operation_id=$2", [storeId,pending.operationId]);
    await expect(cartRecoveryOperation(app, { ...scope, currency: 'USD' })).rejects.toThrow('CART_MARKET_MISMATCH');
    expect((await claimCartOperation(app, scope, { idempotencyKey: 'pending-recovery', kind: 'CREATE', payload: {} })).status).toBe('PENDING');
    await cartRecoveryOperation(app, scope);
    expect((await startCartOperation(app, scope, pending.operationId!, randomUUID())).status).toBe('UNAVAILABLE');
    const next = await claimCartOperation(app, scope, { idempotencyKey: 'new-create', kind: 'CREATE', payload: {} });
    const owner = randomUUID();
    const execution = await startCartOperation(app, scope, next.operationId!, owner);
    await admin.query("UPDATE cart_operations SET lease_until=now()-interval '1 second' WHERE store_id=$1 AND operation_id=$2", [storeId,next.operationId]);
    expect(await abandonUnknownCartCreation(app, scope)).toBe(true);
    const cipher = createCartReferenceCipher('v1',Buffer.alloc(32,7));
    expect(await finishCartOperation(app, scope, next.operationId!, owner, execution.fence!, { status: 'APPLIED', providerReference: 'gid://shopify/Cart/orphan?key=secret' }, cipher)).toBe(false);
    expect((await readCartReference(app,scope,cipher))?.reference).toBeNull();
    expect((await claimCartOperation(app,scope,{ idempotencyKey: 'explicit-fresh-intent', kind: 'CREATE', payload: {} })).status).toBe('CLAIMED');
  });

});

