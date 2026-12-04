import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Pool } from 'pg';
import { scopedStoreTransaction } from './scope.js';
import {
  loadCommerceCredentialVault,
  markShopifyReauthRequired,
  readShopifyAdminCredentials,
  saveShopifyAdminCredentials,
  disconnectShopify,
  type CommerceCredentialVault,
  type ShopifyAdminCredentialRecord,
} from './integration-config.js';
import { createShopifyAdminClient, readShopifyGrantedScopes, readShopifyShopInfo, ShopifyAdminError } from './shopify-admin.js';
import {
  deleteOwnedShopifyWebhooks,
  reconcileShopifyWebhooks,
  shopifyWebhookAddress,
} from './shopify-webhooks.js';
import {
  SHOPIFY_DEFAULT_WEBHOOK_TOPICS,
  SHOPIFY_REQUIRED_SCOPES,
  missingShopifyScopes,
  type ShopifyWebhookTopic,
} from './shopify-api.js';

/**
 * Shopify OAuth (standalone app, authorization code grant).
 *
 * Verified against shopify.dev:
 *  - the merchant is redirected to the authorization URL with a randomly
 *    generated `state` nonce that the app stores and verifies on return;
 *  - the callback query is authenticated with an HMAC-SHA256 over the sorted
 *    query parameters (excluding `hmac`), keyed with the client secret and
 *    compared in constant time;
 *  - the `shop` parameter must match an anchored `*.myshopify.com` pattern;
 *  - the code is exchanged for an offline access token. Apps created on or
 *    after 2026-12-01 must request expiring tokens (`expiring=1`), which
 *    carry a refresh token.
 */

/** Least-privilege scopes requested by the connect flow. */
export const SHOPIFY_OAUTH_SCOPES = SHOPIFY_REQUIRED_SCOPES;
export type ShopifyOAuthScope = (typeof SHOPIFY_REQUIRED_SCOPES)[number];

/** Anchored shop domain pattern (shopify.dev): no trailing host is accepted. */
export const shopifyDomainSchema = z
  .string()
  .max(253)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/);

export interface ShopifyOAuthConfig {
  apiKey: string;
  apiSecret: string;
  scopes: readonly ShopifyOAuthScope[];
  redirectUri: string;
  appUrl: string;
}

export interface ShopifyTokenSet {
  accessToken: string;
  scopes: string[];
  expiresIn: number | null;
  refreshToken: string | null;
  refreshTokenExpiresIn: number | null;
}

export interface ShopifyOAuthDeps {
  fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}

export interface ShopifyInstallationResult {
  shopDomain: string;
  shopId: string;
  scopes: string[];
  expiresAt: string | null;
  refreshTokenExpiresAt: string | null;
  tokenKind: 'offline_expiring' | 'offline_legacy' | 'online';
  webhooks: { created: number; deleted: number; retained: number };
  storeId: string;
}

const STATE_TTL_MS = 10 * 60 * 1000;
const STATE_PURPOSE = 'shopify-oauth-state';

/** Authorization URL for the merchant installation. */
export async function buildInstallUrl(
  config: ShopifyOAuthConfig,
  state: string,
  shopDomain: string,
): Promise<string> {
  const shop = shopifyDomainSchema.parse(shopDomain).toLowerCase();
  const params = new URLSearchParams();
  params.set('client_id', z.string().min(1).parse(config.apiKey));
  params.set('scope', config.scopes.join(','));
  params.set('redirect_uri', z.string().url().parse(config.redirectUri).toString());
  params.set('state', z.string().min(16).max(512).parse(state));
  return `https://${shop}/admin/oauth/authorize?${params.toString()}`;
}

/**
 * Verify the HMAC of an OAuth callback. The `hmac` parameter is removed, the
 * remaining parameters are sorted alphabetically and joined with `&` before
 * the digest is computed with the client secret.
 */
export function verifyShopifyOAuthHmac(params: Record<string, string>, secret: string): boolean {
  const provided = params.hmac;
  if (!provided || !/^[a-fA-F0-9]{64}$/.test(provided)) return false;
  const message = Object.keys(params)
    .filter((key) => key !== 'hmac' && key !== 'signature')
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
  const expected = createHmac('sha256', secret).update(message).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(provided.toLowerCase(), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Parse a raw callback query string and verify its HMAC. */
export function verifyShopifyCallbackQuery(rawQuery: string, secret: string): Record<string, string> {
  const params = new URLSearchParams(rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery);
  const entries: Record<string, string> = {};
  for (const [key, value] of params.entries()) entries[key] = value;
  if (!verifyShopifyOAuthHmac(entries, secret)) throw new Error('INVALID_HMAC');
  return entries;
}

/**
 * Build a single-use install state. The value is signed with a key derived
 * from the commerce vault, so the store it belongs to can be trusted before
 * any database read happens.
 */
export function createShopifyInstallState(
  vault: CommerceCredentialVault,
  input: { storeId: string; merchantUserId: string; shopDomain: string; scopes?: readonly string[] },
  now: number = Date.now(),
): { state: string; stateHash: string; expiresAt: string; storeId: string } {
  const storeId = z.uuid().parse(input.storeId);
  z.uuid().parse(input.merchantUserId);
  shopifyDomainSchema.parse(input.shopDomain);
  const nonce = randomBytes(24).toString('base64url');
  const payload = `${storeId}.${nonce}`;
  const mac = createHmac('sha256', vault.deriveKey(STATE_PURPOSE)).update(payload).digest('base64url');
  const state = `v1.${Buffer.from(payload, 'utf8').toString('base64url')}.${mac}`;
  return {
    state,
    stateHash: createHash('sha256').update(state).digest('hex'),
    expiresAt: new Date(now + STATE_TTL_MS).toISOString(),
    storeId,
  };
}

/** Recover the store id carried by a signed state (no database access). */
export function readShopifyInstallState(
  vault: CommerceCredentialVault,
  state: string,
): { storeId: string } {
  const parts = state.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('INVALID_OAUTH_STATE');
  const payload = Buffer.from(parts[1]!, 'base64url').toString('utf8');
  const expected = createHmac('sha256', vault.deriveKey(STATE_PURPOSE)).update(payload).digest('base64url');
  const a = Buffer.from(expected);
  const b = Buffer.from(parts[2]!);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new Error('INVALID_OAUTH_STATE');
  const storeId = payload.split('.')[0] ?? '';
  z.uuid().parse(storeId);
  return { storeId };
}

/** Persist a signed install state (single use, ten minute window). */
export async function persistShopifyInstallState(
  pool: Pool,
  vault: CommerceCredentialVault,
  input: { storeId: string; merchantUserId: string; shopDomain: string; scopes?: readonly string[] },
  now: number = Date.now(),
): Promise<{ state: string; expiresAt: string }> {
  const signed = createShopifyInstallState(vault, input, now);
  await scopedStoreTransaction(pool, input.storeId, async (client) => {
    await client.query(
      `INSERT INTO commerce_oauth_states (state_hash, store_id, merchant_user_id, provider, shop_domain, scope_requested, expires_at)
         VALUES ($1,$2,$3,'shopify',$4,$5,$6)`,
      [
        signed.stateHash,
        input.storeId,
        input.merchantUserId,
        shopifyDomainSchema.parse(input.shopDomain).toLowerCase(),
        input.scopes ?? [],
        signed.expiresAt,
      ],
    );
  });
  return { state: signed.state, expiresAt: signed.expiresAt };
}

/** Consume an install state exactly once. */
export async function consumeShopifyInstallState(
  pool: Pool,
  vault: CommerceCredentialVault,
  state: string,
  now: number = Date.now(),
): Promise<{ storeId: string; merchantUserId: string; shopDomain: string; scopes: string[] }> {
  const { storeId } = readShopifyInstallState(vault, state);
  const stateHash = createHash('sha256').update(state).digest('hex');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const row = (
      await client.query<{
        merchant_user_id: string;
        shop_domain: string;
        scope_requested: string[];
        expires_at: Date;
        consumed_at: Date | null;
      }>(
        `SELECT merchant_user_id, shop_domain, scope_requested, expires_at, consumed_at
           FROM commerce_oauth_states WHERE state_hash=$1 AND store_id=$2 FOR UPDATE`,
        [stateHash, storeId],
      )
    ).rows[0];
    if (!row) throw new Error('INVALID_OAUTH_STATE');
    if (row.consumed_at) throw new Error('OAUTH_STATE_USED');
    if (row.expires_at.getTime() <= now) throw new Error('OAUTH_STATE_EXPIRED');
    await client.query(
      `UPDATE commerce_oauth_states SET consumed_at=now() WHERE state_hash=$1 AND store_id=$2`,
      [stateHash, storeId],
    );
    return {
      storeId,
      merchantUserId: row.merchant_user_id,
      shopDomain: row.shop_domain,
      scopes: row.scope_requested ?? [],
    };
  });
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  scope: z.string().default(''),
  expires_in: z.number().int().positive().optional(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: z.number().int().positive().optional(),
  associated_user_scope: z.string().optional(),
});

async function tokenRequest(
  shopDomain: string,
  body: Record<string, string>,
  deps: ShopifyOAuthDeps,
): Promise<ShopifyTokenSet> {
  const shop = shopifyDomainSchema.parse(shopDomain).toLowerCase();
  const response = await deps.fetcher(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(body).toString(),
  });
  if (!response.ok) throw new Error(`SHOPIFY_TOKEN_EXCHANGE_FAILED:${response.status}`);
  const parsed = tokenResponseSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error('SHOPIFY_INVALID_TOKEN_RESPONSE');
  const data = parsed.data;
  const scopes = data.scope.split(',').map((scope) => scope.trim()).filter(Boolean);
  return {
    accessToken: data.access_token,
    scopes,
    expiresIn: data.expires_in ?? null,
    refreshToken: data.refresh_token ?? null,
    refreshTokenExpiresIn: data.refresh_token_expires_in ?? null,
  };
}

/** Exchange an authorization code for an offline access token. */
export async function exchangeCodeForToken(
  config: ShopifyOAuthConfig,
  code: string,
  shopDomain: string,
  deps: ShopifyOAuthDeps,
): Promise<ShopifyTokenSet> {
  return tokenRequest(
    shopDomain,
    {
      client_id: z.string().min(1).parse(config.apiKey),
      client_secret: z.string().min(1).parse(config.apiSecret),
      code: z.string().min(1).max(512).parse(code),
      expiring: '1',
    },
    deps,
  );
}

/** Refresh an expiring offline access token (rotates both tokens). */
export async function refreshShopifyAccessToken(
  config: ShopifyOAuthConfig,
  shopDomain: string,
  refreshToken: string,
  deps: ShopifyOAuthDeps,
): Promise<ShopifyTokenSet> {
  return tokenRequest(
    shopDomain,
    {
      client_id: z.string().min(1).parse(config.apiKey),
      client_secret: z.string().min(1).parse(config.apiSecret),
      grant_type: 'refresh_token',
      refresh_token: z.string().min(1).max(4096).parse(refreshToken),
    },
    deps,
  );
}

/** Scopes the merchant did not grant. */
export function missingRequiredScopes(
  granted: readonly string[],
  required: readonly string[] = SHOPIFY_REQUIRED_SCOPES,
): string[] {
  return missingShopifyScopes(granted, required);
}

/**
 * Complete an installation: exchange the code, verify the granted scopes,
 * read the shop identity, store the Admin credentials and register the
 * webhooks VAARG owns.
 */
export async function completeShopifyInstallation(input: {
  pool: Pool;
  vault: CommerceCredentialVault;
  config: ShopifyOAuthConfig;
  code: string;
  shopDomain: string;
  storeId: string;
  webhookBaseUrl: string;
  topics?: readonly ShopifyWebhookTopic[];
  deps: ShopifyOAuthDeps;
  now?: number;
}): Promise<ShopifyInstallationResult> {
  const now = input.now ?? Date.now();
  const shopDomain = shopifyDomainSchema.parse(input.shopDomain).toLowerCase();
  const tokens = await exchangeCodeForToken(input.config, input.code, shopDomain, input.deps);
  const missing = missingRequiredScopes(tokens.scopes, input.config.scopes);
  if (missing.length) throw new Error(`SHOPIFY_SCOPES_MISSING:${missing.join(',')}`);

  const client = createShopifyAdminClient(
    { domain: shopDomain, accessToken: tokens.accessToken },
    { fetcher: input.deps.fetcher },
  );
  const shop = await readShopifyShopInfo(client);
  if (shop.domain !== shopDomain) throw new Error('SHOPIFY_SHOP_MISMATCH');

  const tokenKind = tokens.refreshToken ? 'offline_expiring' : 'offline_legacy';
  const expiresAt = tokens.expiresIn ? new Date(now + tokens.expiresIn * 1000).toISOString() : null;
  const refreshTokenExpiresAt = tokens.refreshTokenExpiresIn
    ? new Date(now + tokens.refreshTokenExpiresIn * 1000).toISOString()
    : null;

  await saveShopifyAdminCredentials(input.pool, input.vault, input.storeId, {
    domain: shopDomain,
    shopId: shop.shopId,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    tokenKind,
    expiresAt,
    refreshTokenExpiresAt,
    scopes: tokens.scopes,
  });

  const address = shopifyWebhookAddress(input.webhookBaseUrl, input.storeId);
  const webhooks = await reconcileShopifyWebhooks(
    input.pool,
    client,
    { storeId: input.storeId, address, topics: input.topics ?? SHOPIFY_DEFAULT_WEBHOOK_TOPICS },
  );

  return {
    shopDomain,
    shopId: shop.shopId,
    scopes: tokens.scopes,
    expiresAt,
    refreshTokenExpiresAt,
    tokenKind,
    webhooks: { created: webhooks.created, deleted: webhooks.deleted, retained: webhooks.retained },
    storeId: input.storeId,
  };
}

/**
 * Disconnect an installation: the webhooks VAARG owns are removed, the
 * credentials are destroyed and the integration is disabled. Catalog and
 * customer projections are kept.
 */
export async function disconnectShopifyInstallation(input: {
  pool: Pool;
  vault: CommerceCredentialVault;
  storeId: string;
  deps: ShopifyOAuthDeps;
}): Promise<{ disconnected: boolean; webhooksDeleted: number }> {
  const credentials = await readShopifyAdminCredentials(input.pool, input.vault, input.storeId);
  let webhooksDeleted = 0;
  if (credentials) {
    const client = createShopifyAdminClient(
      { domain: credentials.domain, accessToken: credentials.accessToken },
      { fetcher: input.deps.fetcher },
    );
    try {
      webhooksDeleted = await deleteOwnedShopifyWebhooks(input.pool, client, input.storeId);
    } catch (error) {
      if (!(error instanceof ShopifyAdminError)) throw error;
      // The shop is unreachable or the token expired: local revocation still runs.
    }
  }
  const disconnected = await disconnectShopify(input.pool, input.storeId);
  return { disconnected, webhooksDeleted };
}

/** Live diagnostics for an installation (identity, scopes, webhooks). */
export async function inspectShopifyInstallation(input: {
  pool: Pool;
  vault: CommerceCredentialVault;
  storeId: string;
  deps: ShopifyOAuthDeps;
}): Promise<{
  connected: boolean;
  domain: string | null;
  shopId: string | null;
  scopes: string[];
  missingScopes: string[];
  webhooks: number;
  error: string | null;
}> {
  const credentials = await readShopifyAdminCredentials(input.pool, input.vault, input.storeId);
  if (!credentials) {
    return { connected: false, domain: null, shopId: null, scopes: [], missingScopes: [], webhooks: 0, error: 'NOT_CONFIGURED' };
  }
  const client = createShopifyAdminClient(
    { domain: credentials.domain, accessToken: credentials.accessToken },
    { fetcher: input.deps.fetcher },
  );
  try {
    const scopes = await readShopifyGrantedScopes(client);
    const remote = await import('./shopify-webhooks.js').then((module) =>
      module.listShopifyWebhookSubscriptions(client),
    );
    return {
      connected: true,
      domain: credentials.domain,
      shopId: credentials.shopId,
      scopes,
      missingScopes: missingRequiredScopes(scopes),
      webhooks: remote.length,
      error: null,
    };
  } catch (error) {
    const code = error instanceof ShopifyAdminError ? error.code : 'UNAVAILABLE';
    return {
      connected: false,
      domain: credentials.domain,
      shopId: credentials.shopId,
      scopes: credentials.scopes,
      missingScopes: missingRequiredScopes(credentials.scopes),
      webhooks: 0,
      error: code,
    };
  }
}

/**
 * Read the Admin credentials and refresh the access token when it is about to
 * expire. A refresh failure flags the installation as needing a merchant
 * re-authorisation instead of failing silently.
 */
export async function readFreshShopifyAdminCredentials(input: {
  pool: Pool;
  vault: CommerceCredentialVault;
  storeId: string;
  env?: NodeJS.ProcessEnv;
  deps?: ShopifyOAuthDeps;
  now?: number;
  thresholdMs?: number;
}): Promise<ShopifyAdminCredentialRecord | null> {
  const credentials = await readShopifyAdminCredentials(input.pool, input.vault, input.storeId);
  if (!credentials) return null;
  const now = input.now ?? Date.now();
  const expiresAt = credentials.expiresAt ? Date.parse(credentials.expiresAt) : Number.NaN;
  if (!Number.isFinite(expiresAt)) return credentials;
  if (expiresAt - now > (input.thresholdMs ?? 5 * 60 * 1000)) return credentials;
  if (!credentials.refreshToken || !credentials.shopId) {
    await markShopifyReauthRequired(input.pool, input.storeId);
    return credentials;
  }
  let config: ShopifyOAuthConfig;
  try {
    config = createShopifyOAuthConfigFromEnv(input.env ?? process.env);
  } catch {
    return credentials;
  }
  const deps = input.deps ?? { fetcher: fetch };
  try {
    const tokens = await refreshShopifyAccessToken(config, credentials.domain, credentials.refreshToken, deps);
    await saveShopifyAdminCredentials(input.pool, input.vault, input.storeId, {
      domain: credentials.domain,
      shopId: credentials.shopId,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      tokenKind: 'offline_expiring',
      expiresAt: tokens.expiresIn ? new Date(now + tokens.expiresIn * 1000).toISOString() : null,
      refreshTokenExpiresAt: tokens.refreshTokenExpiresIn
        ? new Date(now + tokens.refreshTokenExpiresIn * 1000).toISOString()
        : null,
      scopes: tokens.scopes.length ? tokens.scopes : credentials.scopes,
    });
    return await readShopifyAdminCredentials(input.pool, input.vault, input.storeId);
  } catch {
    await markShopifyReauthRequired(input.pool, input.storeId);
    return credentials;
  }
}

/** Environment configuration of the Shopify app (operator owned). */
export function createShopifyOAuthConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ShopifyOAuthConfig {
  const apiKey = z.string().min(1).parse(env.SHOPIFY_API_KEY);
  const apiSecret = z.string().min(1).parse(env.SHOPIFY_API_SECRET);
  const redirectUri = z.string().url().parse(env.SHOPIFY_OAUTH_REDIRECT_URI);
  const appUrl = z.string().url().parse(env.SHOPIFY_APP_URL);
  const scopes = env.SHOPIFY_OAUTH_SCOPES
    ? z.array(z.string().max(80)).min(1).parse(env.SHOPIFY_OAUTH_SCOPES.split(',').map((scope) => scope.trim()))
    : [...SHOPIFY_REQUIRED_SCOPES];
  return { apiKey, apiSecret, scopes: scopes as readonly ShopifyOAuthScope[], redirectUri, appUrl };
}

/** The commerce vault is required for every Shopify operation. */
export function requireCommerceVault(env: NodeJS.ProcessEnv = process.env): CommerceCredentialVault {
  const vault = loadCommerceCredentialVault(env);
  if (!vault) throw new Error('COMMERCE_VAULT_NOT_CONFIGURED');
  return vault;
}
