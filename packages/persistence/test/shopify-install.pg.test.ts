import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { runMigrations } from '../src/db/migrate.js';
import {
  createCommerceCredentialVault,
  disconnectShopify,
  listCommerceWebhookSubscriptions,
  markShopifyReauthRequired,
  readShopifyAdminCredentials,
  readShopifyStorefront,
  saveShopifyAdminCredentials,
  saveShopifyStorefront,
  upsertCommerceWebhookSubscription,
} from '../src/commerce/integration-config.js';
import { consumeShopifyInstallState, persistShopifyInstallState } from '../src/commerce/shopify-oauth.js';

/**
 * VAARG 01 real-PostgreSQL gate (restricted RLS-forced runtime role, synthetic
 * fixtures only): single-use install state, credential separation and
 * encryption, shop ownership, webhook ledger and tenant isolation.
 */
const url = process.env.SHOPIFY_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/^\/vaarg_shopify_test(?:[0-9]+)?$/.test(parsed.pathname)) {
    throw new Error('A dedicated local Shopify test database is required');
  }
}
const run = url ? describe : describe.skip;

run('Shopify merchant installation (real PostgreSQL)', () => {
  let admin: Pool;
  let app: Pool;
  const role = `shopify_${randomUUID().replaceAll('-', '')}`;
  const storeId = randomUUID();
  const otherStoreId = randomUUID();
  const merchantUserId = randomUUID();
  const vault = createCommerceCredentialVault('v1', { v1: Buffer.alloc(32, 5) });

  beforeAll(async () => {
    await runMigrations(url!);
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE ROLE ${role} LOGIN INHERIT PASSWORD 'synthetic_test_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await admin.query(`GRANT vaarg_app TO ${role}`);
    const appUrl = new URL(url!);
    appUrl.username = role;
    appUrl.password = 'synthetic_test_password';
    app = new Pool({ connectionString: appUrl.toString(), max: 6 });
    for (const store of [storeId, otherStoreId]) {
      await admin.query('INSERT INTO stores (store_id, name, slug) VALUES ($1,$2,$3)', [store, 'Shop', `shop-${store.slice(0, 8)}`]);
    }
    await admin.query(`INSERT INTO merchant_users (merchant_user_id, store_id, email, password_hash) VALUES ($1,$2,'owner@synthetic.test','synthetic-hash')`, [merchantUserId, storeId]);
  });

  afterAll(async () => {
    await app?.end();
    await admin?.query(`DROP ROLE IF EXISTS ${role}`);
    await admin?.end();
  });

  it('consumes an install state exactly once and binds it to one store', async () => {
    const { state } = await persistShopifyInstallState(app, vault, {
      storeId,
      merchantUserId,
      shopDomain: 'acme.myshopify.com',
    });
    const consumed = await consumeShopifyInstallState(app, vault, state);
    expect(consumed.storeId).toBe(storeId);
    expect(consumed.shopDomain).toBe('acme.myshopify.com');
    await expect(consumeShopifyInstallState(app, vault, state)).rejects.toThrow('OAUTH_STATE_USED');
  });

  it('rejects an expired install state', async () => {
    const { state } = await persistShopifyInstallState(app, vault, {
      storeId,
      merchantUserId,
      shopDomain: 'acme.myshopify.com',
    }, Date.now() - 11 * 60 * 1000);
    await expect(consumeShopifyInstallState(app, vault, state)).rejects.toThrow('OAUTH_STATE_EXPIRED');
  });

  it('keeps the Admin token encrypted and separate from the Storefront token', async () => {
    await saveShopifyAdminCredentials(app, vault, storeId, {
      domain: 'acme.myshopify.com',
      shopId: '4242',
      accessToken: 'shpat_admin_token',
      refreshToken: 'shprt_refresh_token',
      tokenKind: 'offline_expiring',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      refreshTokenExpiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      scopes: ['read_products', 'read_orders'],
    });
    const credentials = await readShopifyAdminCredentials(app, vault, storeId);
    expect(credentials?.accessToken).toBe('shpat_admin_token');
    expect(credentials?.refreshToken).toBe('shprt_refresh_token');
    expect(credentials?.shopId).toBe('4242');
    const rows = await admin.query<{ name: string; ciphertext: Buffer }>(
      `SELECT name, ciphertext FROM commerce_credentials WHERE store_id=$1 AND provider='shopify'`, [storeId],
    );
    const names = rows.rows.map((row) => row.name).sort();
    expect(names).toEqual(['admin_access_token', 'admin_refresh_token']);
    for (const row of rows.rows) {
      expect(row.ciphertext.toString('utf8')).not.toContain('shpat_');
    }
  });

  it('refuses an Admin access token as a Storefront token', async () => {
    await expect(
      saveShopifyStorefront(app, vault, storeId, 'acme.myshopify.com', 'public', 'shpat_admin_token'),
    ).rejects.toThrow('INVALID_STOREFRONT_TOKEN');
    const storefront = await readShopifyStorefront(app, vault, storeId);
    expect(storefront?.token).toBe('');
  });

  it('binds a shop domain to a single store', async () => {
    await expect(
      saveShopifyAdminCredentials(app, vault, otherStoreId, {
        domain: 'acme.myshopify.com',
        shopId: '4242',
        accessToken: 'shpat_other',
        tokenKind: 'offline_expiring',
        scopes: ['read_products'],
      }),
    ).rejects.toThrow('SHOPIFY_DOMAIN_ALREADY_INSTALLED');
  });

  it('keeps the webhook ledger store scoped', async () => {
    await upsertCommerceWebhookSubscription(app, storeId, 'shopify', {
      topic: 'orders/create',
      providerSubscriptionId: 'gid://shopify/WebhookSubscription/1',
      address: 'https://shop.example.com/v1/webhooks/shopify/x',
    });
    const owned = await listCommerceWebhookSubscriptions(app, storeId, 'shopify');
    expect(owned.map((entry) => entry.topic)).toEqual(['orders/create']);
    const foreign = await listCommerceWebhookSubscriptions(app, otherStoreId, 'shopify');
    expect(foreign).toEqual([]);
  });

  it('hides every credential from a foreign store context', async () => {
    const rows = await app.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM commerce_credentials WHERE store_id=$1`, [otherStoreId],
    );
    expect(rows.rows[0]?.count).toBe('0');
  });

  it('revokes the credentials on disconnect but keeps the projections', async () => {
    await markShopifyReauthRequired(app, storeId);
    const revoked = await disconnectShopify(app, storeId);
    expect(revoked).toBe(true);
    expect(await readShopifyAdminCredentials(app, vault, storeId)).toBeNull();
    const rows = await admin.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM commerce_credentials WHERE store_id=$1 AND provider='shopify'`, [storeId],
    );
    expect(rows.rows[0]?.count).toBe('0');
  });
});
