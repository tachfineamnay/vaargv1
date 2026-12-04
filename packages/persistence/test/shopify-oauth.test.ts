import { describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  buildInstallUrl,
  createShopifyInstallState,
  exchangeCodeForToken,
  missingRequiredScopes,
  readShopifyInstallState,
  refreshShopifyAccessToken,
  shopifyDomainSchema,
  verifyShopifyCallbackQuery,
  verifyShopifyOAuthHmac,
} from '../src/commerce/shopify-oauth.js';
import { createCommerceCredentialVault } from '../src/commerce/integration-config.js';

const clientSecret = 'synthetic-client-secret';
const config = {
  apiKey: 'client-key',
  apiSecret: clientSecret,
  scopes: ['read_products', 'read_orders'] as const,
  redirectUri: 'https://shop.example.com/v1/merchant/settings/shopify/oauth/callback',
  appUrl: 'https://shop.example.com',
};
const storeId = '11111111-1111-4111-8111-111111111111';
const merchantUserId = '22222222-2222-4222-8222-222222222222';
const vault = createCommerceCredentialVault('v1', { v1: Buffer.alloc(32, 7) });

/** The HMAC Shopify sends: sorted parameters joined with "&", hmac excluded. */
function sign(params: Record<string, string>): string {
  const { hmac: _ignored, ...rest } = params;
  const message = Object.keys(rest)
    .sort()
    .map((key) => `${key}=${rest[key]}`)
    .join('&');
  return createHmac('sha256', clientSecret).update(message).digest('hex');
}

describe('Shopify OAuth callback verification', () => {
  it('accepts a correctly signed callback', () => {
    const params = { code: 'code-1', shop: 'acme.myshopify.com', state: 'state-1', timestamp: '1700000000', hmac: sign({ code: 'code-1', shop: 'acme.myshopify.com', state: 'state-1', timestamp: '1700000000' }) };
    expect(verifyShopifyOAuthHmac(params, clientSecret)).toBe(true);
  });

  it('rejects a tampered callback without throwing', () => {
    const params = { code: 'code-1', shop: 'acme.myshopify.com', state: 'state-1', hmac: sign({ code: 'code-1', shop: 'acme.myshopify.com', state: 'state-1' }) };
    expect(verifyShopifyOAuthHmac({ ...params, code: 'code-2' }, clientSecret)).toBe(false);
    expect(verifyShopifyOAuthHmac({ ...params, hmac: 'abcd' }, clientSecret)).toBe(false);
    expect(verifyShopifyOAuthHmac({ ...params, hmac: '' }, clientSecret)).toBe(false);
  });

  it('verifies a raw callback query string', () => {
    const query = `code=code-1&hmac=${sign({ code: 'code-1', shop: 'acme.myshopify.com', state: 'state-1' })}&shop=acme.myshopify.com&state=state-1`;
    const parsed = verifyShopifyCallbackQuery(query, clientSecret);
    expect(parsed.shop).toBe('acme.myshopify.com');
    expect(() => verifyShopifyCallbackQuery('code=code-1&shop=acme.myshopify.com&state=state-1', clientSecret)).toThrow('INVALID_HMAC');
  });

  it('anchors the shop domain pattern', () => {
    expect(shopifyDomainSchema.safeParse('acme.myshopify.com').success).toBe(true);
    expect(shopifyDomainSchema.safeParse('acme.myshopify.com.attacker.example').success).toBe(false);
    expect(shopifyDomainSchema.safeParse('acme.myshopify.com.evil.test').success).toBe(false);
    expect(shopifyDomainSchema.safeParse('https://acme.myshopify.com').success).toBe(false);
  });
});

describe('Shopify install state', () => {
  it('round-trips the signed state and rejects tampering', () => {
    const signed = createShopifyInstallState(vault, { storeId, merchantUserId, shopDomain: 'acme.myshopify.com' });
    expect(readShopifyInstallState(vault, signed.state).storeId).toBe(storeId);
    expect(signed.expiresAt).toBeTruthy();
    expect(() => readShopifyInstallState(vault, `${signed.state}x`)).toThrow('INVALID_OAUTH_STATE');
    const other = createCommerceCredentialVault('v1', { v1: Buffer.alloc(32, 9) });
    expect(() => readShopifyInstallState(other, signed.state)).toThrow('INVALID_OAUTH_STATE');
  });

  it('never stores the usable state, only its hash', () => {
    const signed = createShopifyInstallState(vault, { storeId, merchantUserId, shopDomain: 'acme.myshopify.com' });
    expect(signed.stateHash).toMatch(/^[a-f0-9]{64}$/);
    expect(signed.stateHash).not.toBe(signed.state);
  });
});

describe('Shopify scopes', () => {
  it('accepts a write scope for a read requirement', () => {
    expect(missingRequiredScopes(['write_products', 'read_orders'], ['read_products', 'read_orders'])).toEqual([]);
  });

  it('reports the missing scopes explicitly', () => {
    expect(missingRequiredScopes(['read_products'], ['read_products', 'read_orders', 'write_inventory'])).toEqual([
      'read_orders',
      'write_inventory',
    ]);
  });
});

describe('Shopify authorization URL', () => {
  it('carries the client, scopes, redirect and server state', async () => {
    const url = new URL(await buildInstallUrl(config, 'server-generated-state', 'acme.myshopify.com'));
    expect(url.origin).toBe('https://acme.myshopify.com');
    expect(url.pathname).toBe('/admin/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('client-key');
    expect(url.searchParams.get('scope')).toBe('read_products,read_orders');
    expect(url.searchParams.get('state')).toBe('server-generated-state');
    expect(url.searchParams.get('redirect_uri')).toBe(config.redirectUri);
  });
});

describe('Shopify token exchange', () => {
  it('requests an expiring offline token with form encoded data', async () => {
    const fetcher = vi.fn(async () =>
      new Response(
        JSON.stringify({ access_token: 'shpat_token', scope: 'read_products,read_orders', expires_in: 3600, refresh_token: 'shprt_refresh', refresh_token_expires_in: 7776000 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const tokens = await exchangeCodeForToken(config, 'code-1', 'acme.myshopify.com', { fetcher });
    expect(tokens.accessToken).toBe('shpat_token');
    expect(tokens.refreshToken).toBe('shprt_refresh');
    expect(tokens.scopes).toEqual(['read_products', 'read_orders']);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('https://acme.myshopify.com/admin/oauth/access_token');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('content-type')).toContain('application/x-www-form-urlencoded');
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('client_id')).toBe('client-key');
    expect(body.get('client_secret')).toBe(clientSecret);
    expect(body.get('code')).toBe('code-1');
    expect(body.get('expiring')).toBe('1');
  });

  it('refreshes with the stored refresh token', async () => {
    const fetcher = vi.fn(async () =>
      new Response(JSON.stringify({ access_token: 'shpat_new', scope: 'read_products', expires_in: 3600, refresh_token: 'shprt_new', refresh_token_expires_in: 7776000 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const tokens = await refreshShopifyAccessToken(config, 'acme.myshopify.com', 'shprt_old', { fetcher });
    expect(tokens.accessToken).toBe('shpat_new');
    const body = new URLSearchParams(String(fetcher.mock.calls[0]![1]?.body));
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('shprt_old');
  });

  it('fails closed on a rejected exchange', async () => {
    const fetcher = vi.fn(async () => new Response('nope', { status: 401 }));
    await expect(exchangeCodeForToken(config, 'code-1', 'acme.myshopify.com', { fetcher })).rejects.toThrow('SHOPIFY_TOKEN_EXCHANGE_FAILED');
  });
});
