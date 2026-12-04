import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

// The database client is only used for its RLS role guard here.
vi.mock('../src/db/client.js', () => ({ assertRestrictedRole: async () => undefined }));

import { createCommerceCredentialVault, resolveStoreCommerceBinding } from '../src/commerce/integration-config.js';
import { resolveCommerceGateway } from '../src/commerce/gateway.js';

const storeId = '11111111-1111-4111-8111-111111111111';
const vault = createCommerceCredentialVault('v1', { v1: Buffer.alloc(32, 1) });
const env = {
  COMMERCE_VAULT_ACTIVE_VERSION: 'v1',
  COMMERCE_VAULT_KEYS_JSON: JSON.stringify({ v1: Buffer.alloc(32, 1).toString('base64') }),
};
const key = vault.encrypt(storeId, 'woocommerce', 'consumer_key', 'ck_test');
const secret = vault.encrypt(storeId, 'woocommerce', 'consumer_secret', 'cs_test');

function fakePool(rows: (sql: string) => { rows: unknown[]; rowCount: number }) {
  return {
    connect: async () => ({
      query: async (sql: string) => {
        const command = sql.trim().split(/\s+/)[0]!.toUpperCase();
        if (sql.includes('pg_roles')) return { rows: [{ unsafe: false }], rowCount: 1, command };
        return { ...rows(sql), command };
      },
      release: () => {},
    }),
  } as unknown as Pool;
}

const wooRows = (sql: string) => {
  if (sql.includes('SELECT provider, enabled')) return { rows: [{ provider: 'woocommerce', enabled: true }], rowCount: 1 };
  if (sql.includes('FROM commerce_integrations i JOIN commerce_credentials')) {
    return {
      rows: [
        {
          configuration: { website: 'https://woo.example' },
          key_version: key.key_version,
          key_nonce: key.nonce,
          key_tag: key.tag,
          key_ciphertext: key.ciphertext,
          secret_version: secret.key_version,
          secret_nonce: secret.nonce,
          secret_tag: secret.tag,
          secret_ciphertext: secret.ciphertext,
        },
      ],
      rowCount: 1,
    };
  }
  return { rows: [], rowCount: 0 };
};

describe('Commerce gateway', () => {
  it('connects the WooCommerce cart and checkout ports and trusts the store host', async () => {
    const gateway = await resolveCommerceGateway(
      fakePool(wooRows),
      { acquire: vi.fn(async () => undefined) },
      { host: 'shop.example', storeId, country: 'FR', language: 'FR', currency: 'EUR' },
      env,
    );
    expect(gateway?.provider).toBe('woocommerce');
    expect(gateway?.capabilities).toEqual({ catalog: true, cart: true, checkout: true });
    expect(gateway?.cart).not.toBeNull();
    expect(typeof gateway?.checkout?.prepare).toBe('function');
    expect(gateway?.checkoutHosts).toEqual(['woo.example']);
  });

  it('keeps Shopify checkout hosts from the storefront binding', async () => {
    const shopify = {
      provider: 'shopify' as const,
      capabilities: { catalog: true, cart: true, checkout: true },
      catalog: null,
      cart: null,
      checkout: null,
    };
    const gateway = await resolveCommerceGateway(
      fakePool((sql) =>
        sql.includes('SELECT provider, enabled')
          ? { rows: [{ provider: 'shopify', enabled: true }], rowCount: 1 }
          : { rows: [], rowCount: 0 },
      ),
      { acquire: vi.fn(async () => undefined) },
      { host: 'shop.example', storeId, country: 'FR', language: 'FR', currency: 'EUR', checkoutHosts: ['checkout.example'] },
      env,
      { shopify: async () => shopify },
    );
    expect(gateway?.provider).toBe('shopify');
    expect(gateway?.checkoutHosts).toEqual(['checkout.example']);
  });
});

describe('Store commerce binding', () => {
  it('resolves the WooCommerce binding of a database tenant', async () => {
    const binding = await resolveStoreCommerceBinding(
      fakePool((sql) => {
        if (sql.includes('SELECT provider, enabled')) return { rows: [{ provider: 'woocommerce', enabled: true }], rowCount: 1 };
        if (sql.includes('SELECT configuration, enabled'))
          return { rows: [{ configuration: { website: 'https://woo.example' }, enabled: true }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }),
      { storeId, host: 'shop.example', country: 'FR', language: 'FR', currency: 'EUR' },
    );
    expect(binding).toMatchObject({
      host: 'shop.example',
      storeId,
      country: 'FR',
      language: 'FR',
      currency: 'EUR',
      wooCommerce: { website: 'https://woo.example' },
    });
  });

  it('returns no binding when the store has no single active provider', async () => {
    const binding = await resolveStoreCommerceBinding(
      fakePool(() => ({ rows: [], rowCount: 0 })),
      { storeId, host: 'shop.example', country: 'FR', language: 'FR', currency: 'EUR' },
    );
    expect(binding).toBeNull();
  });
});
