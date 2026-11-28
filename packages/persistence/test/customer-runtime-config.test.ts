import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseStorefrontBindings } from '../src/commerce/store-config.js';
import { diagnoseCustomerConfig, loadCustomerTokenVault, resolveCustomerAccountConfig } from '../src/customer/config.js';

/**
 * FL09 runtime configuration gate: least-privilege secret injection in the
 * production Compose file and fail-closed resolution of missing/malformed
 * values. Synthetic values only.
 */
const root = fileURLToPath(new URL('../../../', import.meta.url));
const compose = readFileSync(`${root}docker-compose.prod.yml`, 'utf8');
const envExample = readFileSync(`${root}.env.example`, 'utf8');

function serviceBlock(name: string): string {
  const start = compose.indexOf(`\n  ${name}:\n`);
  expect(start, name).toBeGreaterThan(-1);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9_-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

const FL09_SECRETS = [
  'CUSTOMER_TOKEN_KEY',
  'SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_SECRET',
  'SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_ID',
  'SHOPIFY_ADMIN_ACCESS_TOKEN',
  'SHOPIFY_WEBHOOK_SECRET',
];

const binding = () =>
  parseStorefrontBindings([
    {
      host: 'shop.synthetic.example', storeId: '22222222-2222-4222-8222-222222222222', country: 'FR', language: 'FR', currency: 'EUR',
      shopifyDomain: 'synthetic.myshopify.com', tokenEnv: 'SHOPIFY_STOREFRONT_TOKEN',
      customerAccount: {
        shopId: '123456', clientIdEnv: 'SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_ID', clientSecretEnv: 'SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_SECRET',
        discoveryHost: 'shop.synthetic.example', trustedEndpointHosts: ['shopify.com'],
      },
      admin: { tokenEnv: 'SHOPIFY_ADMIN_ACCESS_TOKEN', webhookSecretEnv: 'SHOPIFY_WEBHOOK_SECRET', readAllOrdersApproved: false },
    },
  ]);

describe('FL09 runtime configuration', () => {
  it('injects customer secrets only into the services that need them (never web or hermes)', () => {
    const api = serviceBlock('api');
    const worker = serviceBlock('worker');
    for (const name of FL09_SECRETS) expect(api, name).toContain(`${name}: \${${name}:-}`);
    expect(api).toContain('CUSTOMER_TOKEN_KEY_VERSION');
    expect(worker).toContain('SHOPIFY_ADMIN_ACCESS_TOKEN');
    for (const name of ['CUSTOMER_TOKEN_KEY', 'SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_SECRET', 'SHOPIFY_WEBHOOK_SECRET']) {
      expect(worker, name).not.toContain(name);
    }
    for (const service of ['web', 'hermes']) {
      const block = serviceBlock(service);
      for (const name of [...FL09_SECRETS, 'CUSTOMER_TOKEN_KEY_VERSION']) expect(block, `${service}:${name}`).not.toContain(name);
    }
    expect(compose).not.toMatch(/NEXT_PUBLIC_[A-Z_]*(TOKEN|SECRET|KEY)/);
  });

  it('documents every FL09 variable with empty placeholders in .env.example', () => {
    for (const name of [...FL09_SECRETS, 'CUSTOMER_TOKEN_KEY_VERSION', 'CUSTOMER_RECOVERY_INTERVAL_SECONDS']) {
      expect(envExample).toMatch(new RegExp(`^${name}=`, 'm'));
    }
    for (const name of FL09_SECRETS) expect(envExample).toMatch(new RegExp(`^${name}=$`, 'm'));
    expect(envExample).toContain('/account/callback');
  });

  it('fails closed on missing or malformed values and reports codes only', () => {
    const [b] = binding();
    const key = Buffer.alloc(32, 7).toString('base64');
    expect(loadCustomerTokenVault({})).toBeNull();
    expect(loadCustomerTokenVault({ CUSTOMER_TOKEN_KEY: key, CUSTOMER_TOKEN_KEY_VERSION: 'bad version!' })).toBeNull();
    expect(loadCustomerTokenVault({ CUSTOMER_TOKEN_KEY: Buffer.alloc(16, 7).toString('base64'), CUSTOMER_TOKEN_KEY_VERSION: 'v1' })).toBeNull();
    expect(loadCustomerTokenVault({ CUSTOMER_TOKEN_KEY: 'not*base64', CUSTOMER_TOKEN_KEY_VERSION: 'v1' })).toBeNull();
    expect(loadCustomerTokenVault({ CUSTOMER_TOKEN_KEY: key, CUSTOMER_TOKEN_KEY_VERSION: 'v1' })?.keyVersion).toBe('v1');

    expect(diagnoseCustomerConfig([b!], {})).toEqual([
      { storeId: b!.storeId, tokenKey: 'MISSING', customerAccount: 'CUSTOMER_ACCOUNT_CLIENT_ID_MISSING', admin: 'ADMIN_TOKEN_MISSING', webhooks: 'SECRET_MISSING' },
    ]);
    const env = {
      CUSTOMER_TOKEN_KEY: key, CUSTOMER_TOKEN_KEY_VERSION: 'v1',
      SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_ID: 'synthetic-client-id', SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_SECRET: 'synthetic-client-secret-0001',
      SHOPIFY_ADMIN_ACCESS_TOKEN: 'shpat_synthetic_0000000001', SHOPIFY_WEBHOOK_SECRET: 'synthetic-webhook-secret-01',
      NODE_ENV: 'production',
    };
    const ready = diagnoseCustomerConfig([b!], env);
    expect(ready[0]).toMatchObject({ tokenKey: 'READY', customerAccount: 'READY', admin: 'READY', webhooks: 'READY' });
    expect(JSON.stringify(ready)).not.toContain('synthetic-client-secret');
    expect(diagnoseCustomerConfig([b!], { ...env, CUSTOMER_TOKEN_KEY_VERSION: '???' })[0]!.customerAccount).toBe('CUSTOMER_TOKEN_KEY_INVALID');
    // Production always uses https redirect/logout origins.
    const config = resolveCustomerAccountConfig(b!, { ...env, CUSTOMER_ACCOUNT_STOREFRONT_SCHEME: 'http' });
    expect(config.status === 'READY' && config.redirectUri).toBe('https://shop.synthetic.example/account/callback');
    // Short client secret → NOT_CONFIGURED, never a placeholder client.
    expect(resolveCustomerAccountConfig(b!, { ...env, SHOPIFY_CUSTOMER_ACCOUNT_CLIENT_SECRET: 'short' }).status).toBe('NOT_CONFIGURED');
  });
});
