import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCommerceCredentialVault } from '../src/commerce/integration-config.js';
import { ingestWooCommerceWebhook } from '../src/commerce/woo-webhook.js';

const query = vi.hoisted(() => vi.fn());
vi.mock('../src/commerce/scope.js', () => ({
  scopedStoreTransaction: async (_pool: unknown, _storeId: string, fn: (client: unknown) => unknown) => fn({ query }),
}));
const pool = {} as Pool;
const store = '00000000-0000-4000-8000-000000000001';
const vault = createCommerceCredentialVault('v1', { v1: Buffer.alloc(32, 1) });
const secret = 'a-secret-with-enough-entropy-for-testing';
const encrypted = vault.encrypt(store, 'woocommerce', 'webhook_secret', secret);
const raw = Buffer.from(JSON.stringify({ id: 42, name: 'private payload excluded' }));
const headers = {
  'x-wc-webhook-signature': createHmac('sha256', secret).update(raw).digest('base64'),
  'x-wc-webhook-source': 'https://woo.example/',
  'x-wc-webhook-topic': 'product.updated',
  'x-wc-webhook-id': '4',
  'x-wc-webhook-delivery-id': 'abc123',
};
beforeEach(() => {
  query.mockReset();
  query.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM commerce_integrations')) return { rows: [{ configuration: { website: 'https://woo.example' } }] };
    if (sql.includes('FROM commerce_credentials')) return { rows: [encrypted] };
    if (sql.includes('INSERT INTO webhook_inbox')) return { rows: [{ inbox_id: 'id' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
});
describe('WooCommerce webhooks', () => {
  it('authenticates, minimizes data and marks the scoped catalog stale', async () => {
    expect(await ingestWooCommerceWebhook(pool, vault, store, { rawBody: raw, headers })).toMatchObject({ status: 'ACCEPTED', storeId: store });
    const insert = query.mock.calls.find(call => call[0].includes('INSERT INTO webhook_inbox'));
    expect(insert?.[1]).toContain(JSON.stringify({ productId: 42 }));
    expect(query.mock.calls.some(call => call[0].includes('UPDATE catalog_imports') && call[1][0] === store)).toBe(true);
  });
  it('rejects a changed payload without persisting or invalidating', async () => {
    const result = await ingestWooCommerceWebhook(pool, vault, store, { rawBody: Buffer.from('{"id":43}'), headers });
    expect(result).toMatchObject({ status: 'REJECTED', reason: 'INVALID_SIGNATURE' });
    expect(query.mock.calls.some(call => call[0].includes('INSERT INTO webhook_inbox'))).toBe(false);
  });
});
