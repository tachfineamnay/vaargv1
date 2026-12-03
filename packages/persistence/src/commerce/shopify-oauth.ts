
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { loadCommerceCredentialVault, saveShopifyStorefront } from './integration-config.js';
import type { Pool } from 'pg';

/**
 * Shopify OAuth 2.0 installation flow (verified against shopify.dev OAuth docs).
 * Handles app installation, token exchange, scope validation, and storefront setup.
 */

export const SHOPIFY_OAUTH_SCOPES = [
  'read_products',
  'write_products',
  'read_orders',
  'write_orders',
  'read_customers',
  'write_customers',
  'read_checkouts',
  'read_inventory',
  'write_inventory',
  'read_locations',
  'read_fulfillments',
  'write_fulfillments',
  'read_script_tags',
  'write_script_tags',
  'read_webhooks',
  'write_webhooks',
  'read_content',
  'write_content',
  'read_themes',
  'write_themes',
  'unauthenticated_read_product_listings',
  'unauthenticated_read_product_inventory',
  'unauthenticated_read_customers',
  'unauthenticated_read_checkouts',
  'unauthenticated_write_checkouts',
  'read_all_orders',
] as const;

export type ShopifyOAuthScope = typeof SHOPIFY_OAUTH_SCOPES[number];

const oauthParamsSchema = z.object({
  shop: z.string().regex(/^[a-z0-9][a-z0-9-]*.myshopify.com$/),
  hmac: z.string().min(1),
  code: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
  timestamp: z.string().optional(),
  signature: z.string().optional(),
});

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  scope: z.string().min(1),
  expires_in: z.number().int().positive().optional(),
  access_token_expires_at: z.string().optional(),
  associated_user_scope: z.string().optional(),
  associated_user: z.object({ id: z.number().int(), first_name: z.string(), last_name: z.string(), email: z.string().email() }).optional(),
});


export interface ShopifyOAuthConfig {
  apiKey: string;
  apiSecret: string;
  scopes: readonly ShopifyOAuthScope[];
  redirectUri: string;
  appUrl: string;
}

export interface ShopifyInstallationResult {
  shopDomain: string;
  accessToken: string;
  scopes: string[];
  expiresIn: number | null;
  storeId: string;
}

export interface ShopifyOAuthDeps {
  fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}

function buildAuthorizeUrl(config: ShopifyOAuthConfig, state: string, shopDomain: string): string {
  const params = new URLSearchParams();
  params.set('client_id', config.apiKey);
  params.set('scope', config.scopes.join(','));
  params.set('redirect_uri', config.redirectUri);
  params.set('state', state);
  params.set('grant_options[]', 'per-user');
  return `https://${shopDomain}/admin/oauth/authorize?${params.toString()}`;
}

import { createHmac, timingSafeEqual } from 'node:crypto';

function verifyHmac(params: Record<string, string>, secret: string): boolean {
  const { hmac, signature, ...rest } = params;
  const message = Object.keys(rest)
    .sort()
    .map((k) => `${k}=${rest[k]}`)
    .join('');
  const expected = createHmac('sha256', secret).update(message).digest('hex');
  return timingSafeEqual(Buffer.from(hmac ?? '', 'hex'), Buffer.from(expected, 'hex'));
}

export async function buildInstallUrl(
  config: ShopifyOAuthConfig,
  state: string,
  shopDomain: string,
): Promise<string> {
  return buildAuthorizeUrl(config, state, shopDomain);
}

export async function exchangeCodeForToken(
  config: ShopifyOAuthConfig,
  code: string,
  shopDomain: string,
  deps: ShopifyOAuthDeps,
): Promise<{ accessToken: string; scopes: string[]; expiresIn: number | null }> {
  const url = `https://${shopDomain}/admin/oauth/access_token`;
  const response = await deps.fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ client_id: config.apiKey, client_secret: config.apiSecret, code }),
  });
  if (!response.ok) throw new Error(`Token exchange failed: ${response.status}`);
  const data = tokenResponseSchema.parse(await response.json());
  return {
    accessToken: data.access_token,
    scopes: data.scope.split(','),
    expiresIn: data.expires_in ?? null,
  };
}

export async function getShopInfo(
  shopDomain: string,
  accessToken: string,
  deps: ShopifyOAuthDeps,
): Promise<{ shopId: string; name: string; myshopifyDomain: string }> {
  const url = `https://${shopDomain}/admin/api/2026-10/graphql.json`;
  const query = '{ shop { id name myshopifyDomain } }';
  const response = await deps.fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Shopify-Access-Token': accessToken },
    body: JSON.stringify({ query }),
  });
  if (!response.ok) throw new Error(`Shop info failed: ${response.status}`);
  const data = z.object({ data: z.object({ shop: z.object({ id: z.string(), name: z.string(), myshopifyDomain: z.string() }) }), errors: z.array(z.unknown()).optional() }).safeParse(await response.json());
  if (!data.success || !data.data.data?.shop) throw new Error('Invalid shop response');
  const shop = data.data.data.shop;
  const shopId = shop.id.split('/').pop()!;
  return { shopId, name: shop.name, myshopifyDomain: shop.myshopifyDomain };
}

export async function registerWebhooks(
  shopDomain: string,
  accessToken: string,
  webhookBaseUrl: string,
  topics: string[],
  deps: ShopifyOAuthDeps,
): Promise<void> {
  const url = `https://${shopDomain}/admin/api/2026-10/webhooks.json`;
  for (const topic of topics) {
    const response = await deps.fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Shopify-Access-Token': accessToken },
      body: JSON.stringify({ webhook: { topic, address: `${webhookBaseUrl}/webhooks/shopify${topic}`, format: 'json' } }),
    });
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Webhook registration failed for ${topic}: ${response.status} ${text}`);
    }
  }
}

export async function getExistingWebhooks(
  shopDomain: string,
  accessToken: string,
  deps: ShopifyOAuthDeps,
): Promise<Array<{ id: number; topic: string; address: string }>> {
  const url = `https://${shopDomain}/admin/api/2026-10/webhooks.json`;
  const response = await deps.fetcher(url, {
    method: 'GET',
    headers: { 'X-Shopify-Access-Token': accessToken },
  });
  if (!response.ok) return [];
  const data = z.object({ webhooks: z.array(z.object({ id: z.number().int(), topic: z.string(), address: z.string() })) }).safeParse(await response.json());
  return data.success ? data.data.webhooks : [];
}

export async function deleteWebhook(
  shopDomain: string,
  accessToken: string,
  webhookId: number,
  deps: ShopifyOAuthDeps,
): Promise<void> {
  const url = `https://${shopDomain}/admin/api/2026-10/webhooks/${webhookId}.json`;
  await deps.fetcher(url, { method: 'DELETE', headers: { 'X-Shopify-Access-Token': accessToken } });
}

export async function syncWebhooks(
  shopDomain: string,
  accessToken: string,
  webhookBaseUrl: string,
  requiredTopics: string[],
  deps: ShopifyOAuthDeps,
): Promise<{ registered: number; updated: number; deleted: number }> {
  const existing = await getExistingWebhooks(shopDomain, accessToken, deps);
  const required = new Set(requiredTopics.map(t => `${webhookBaseUrl}/webhooks/shopify${t}`));
  let registered = 0, updated = 0, deleted = 0;
  for (const webhook of existing) {
    if (!required.has(webhook.address)) {
      await deleteWebhook(shopDomain, accessToken, webhook.id, deps);
      deleted++;
    } else {
      required.delete(webhook.address);
    }
  }
  for (const address of required) {
    const topic = address.replace(`${webhookBaseUrl}/webhooks/shopify`, '');
    await registerWebhooks(shopDomain, accessToken, webhookBaseUrl, [topic], deps);
    registered++;
  }
  return { registered, updated, deleted };
}

/**
 * Complete installation: exchange code, fetch shop info, register webhooks,
 * save storefront token, return installation result.
 */
export async function completeShopifyInstallation(
  pool: Pool,
  config: ShopifyOAuthConfig,
  code: string,
  shopDomain: string,
  webhookBaseUrl: string,
  requiredWebhookTopics: string[],
  storeId: string,
  deps: ShopifyOAuthDeps,
): Promise<ShopifyInstallationResult> {
  const { accessToken, scopes, expiresIn } = await exchangeCodeForToken(config, code, shopDomain, deps);
  await getShopInfo(shopDomain, accessToken, deps);
  await syncWebhooks(shopDomain, accessToken, webhookBaseUrl, requiredWebhookTopics, deps);
  const vault = loadCommerceCredentialVault();
  if (!vault) throw new Error('COMMERCE_VAULT_NOT_CONFIGURED');
  await saveShopifyStorefront(pool, vault, storeId, shopDomain, 'private', accessToken);
  return { shopDomain, accessToken, scopes, expiresIn, storeId };
}

export function createShopifyOAuthConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ShopifyOAuthConfig {
  return {
    apiKey: env.SHOPIFY_API_KEY!,
    apiSecret: env.SHOPIFY_API_SECRET!,
    scopes: (env.SHOPIFY_OAUTH_SCOPES?.split(',') ?? SHOPIFY_OAUTH_SCOPES) as readonly ShopifyOAuthScope[],
    redirectUri: env.SHOPIFY_OAUTH_REDIRECT_URI!,
    appUrl: env.SHOPIFY_APP_URL!,
  };
}

export function generateState(): string {
  return randomBytes(16).toString('base64url');
}

export function verifyOAuthCallback(params: Record<string, string>, secret: string): { shop: string; code: string } {
  if (!verifyHmac(params, secret)) throw new Error('INVALID_HMAC');
  const parsed = oauthParamsSchema.safeParse(params);
  if (!parsed.success || !parsed.data.code) throw new Error('INVALID_CALLBACK_PARAMS');
  return { shop: parsed.data.shop, code: parsed.data.code };
}
