import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { StorefrontBinding } from '../commerce/store-config.js';

/**
 * FL09 operator configuration resolution. Bindings carry env NAMES only; the
 * secret values are read from the process environment at call time and never
 * logged. Missing pieces degrade to NOT_CONFIGURED instead of failing open.
 */

export const SHOPIFY_ADMIN_API_VERSION = '2026-10' as const;
export const CUSTOMER_ACCOUNT_SCOPES = ['openid', 'email', 'customer-account-api:full'] as const;
export const DEFAULT_ORDER_HISTORY_WINDOW_DAYS = 60;
export const CUSTOMER_ACCOUNT_CALLBACK_PATH = '/account/callback';

export interface CustomerAccountReadyConfig {
  status: 'READY';
  storeId: string;
  shopId: string;
  issuer: string;
  clientId: string;
  clientSecret: string | null;
  discoveryOrigin: string;
  trustedEndpointHosts: readonly string[];
  redirectUri: string;
  storefrontOrigin: string;
}
export type CustomerAccountConfig =
  | { status: 'NOT_CONFIGURED'; reason: string }
  | CustomerAccountReadyConfig;

const clientIdSchema = z.string().min(8).max(200).regex(/^[A-Za-z0-9_-]+$/);

export function customerAccountIssuer(shopId: string): string {
  return `https://shopify.com/authentication/${shopId}`;
}

export function resolveCustomerAccountConfig(
  binding: StorefrontBinding | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): CustomerAccountConfig {
  const settings = binding?.customerAccount;
  if (!binding || !settings) return { status: 'NOT_CONFIGURED', reason: 'CUSTOMER_ACCOUNT_NOT_BOUND' };
  const clientId = clientIdSchema.safeParse(env[settings.clientIdEnv]?.trim());
  if (!clientId.success) return { status: 'NOT_CONFIGURED', reason: 'CUSTOMER_ACCOUNT_CLIENT_ID_MISSING' };
  const secretRaw = settings.clientSecretEnv ? env[settings.clientSecretEnv]?.trim() : undefined;
  if (settings.clientSecretEnv && (!secretRaw || secretRaw.length < 16)) {
    return { status: 'NOT_CONFIGURED', reason: 'CUSTOMER_ACCOUNT_CLIENT_SECRET_MISSING' };
  }
  const scheme = env.NODE_ENV === 'production' ? 'https' : env.CUSTOMER_ACCOUNT_STOREFRONT_SCHEME === 'http' ? 'http' : 'https';
  const storefrontOrigin = `${scheme}://${binding.host}`;
  return {
    status: 'READY',
    storeId: binding.storeId,
    shopId: settings.shopId,
    issuer: customerAccountIssuer(settings.shopId),
    clientId: clientId.data,
    clientSecret: secretRaw ?? null,
    discoveryOrigin: `https://${settings.discoveryHost}`,
    trustedEndpointHosts: [...settings.trustedEndpointHosts],
    redirectUri: `${storefrontOrigin}${CUSTOMER_ACCOUNT_CALLBACK_PATH}`,
    storefrontOrigin,
  };
}

export interface AdminReadyConfig {
  status: 'READY';
  storeId: string;
  shopifyDomain: string;
  accessToken: string;
  readAllOrdersApproved: boolean;
  apiVersion: typeof SHOPIFY_ADMIN_API_VERSION;
}
export type AdminConfig = { status: 'NOT_CONFIGURED'; reason: string } | AdminReadyConfig;

export function resolveAdminConfig(
  binding: StorefrontBinding | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): AdminConfig {
  const settings = binding?.admin;
  if (!binding || !settings) return { status: 'NOT_CONFIGURED', reason: 'ADMIN_NOT_BOUND' };
  const token = env[settings.tokenEnv]?.trim();
  if (!token || token.length < 16 || /\s/.test(token)) return { status: 'NOT_CONFIGURED', reason: 'ADMIN_TOKEN_MISSING' };
  return {
    status: 'READY',
    storeId: binding.storeId,
    shopifyDomain: binding.shopifyDomain!,
    accessToken: token,
    readAllOrdersApproved: settings.readAllOrdersApproved === true,
    apiVersion: SHOPIFY_ADMIN_API_VERSION,
  };
}

/**
 * Admin configuration for a merchant-managed installation. The token comes
 * from the commerce vault, never from the environment.
 */
export function resolveDynamicAdminConfig(input: {
  storeId: string;
  shopifyDomain: string;
  accessToken: string;
  grantedScopes: readonly string[];
  readAllOrdersApproved?: boolean;
}): AdminConfig {
  const domain = z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/).safeParse(input.shopifyDomain);
  const token = z.string().min(1).max(4096).safeParse(input.accessToken);
  if (!domain.success || !token.success) return { status: 'NOT_CONFIGURED', reason: 'ADMIN_TOKEN_MISSING' };
  const approved = input.readAllOrdersApproved === true && input.grantedScopes.includes('read_all_orders');
  return {
    status: 'READY',
    storeId: z.uuid().parse(input.storeId),
    shopifyDomain: domain.data,
    accessToken: token.data,
    readAllOrdersApproved: approved,
    apiVersion: SHOPIFY_ADMIN_API_VERSION,
  };
}

/** Customer Account configuration for a merchant-managed installation. */
export function resolveDynamicCustomerAccountConfig(input: {
  storeId: string;
  shopId: string;
  shopifyDomain: string;
  clientId: string | null;
  clientSecret: string | null;
  storefrontHost: string;
}): CustomerAccountConfig {
  if (!input.clientId || !input.clientSecret) {
    return { status: 'NOT_CONFIGURED', reason: 'CUSTOMER_ACCOUNT_NOT_CONFIGURED' };
  }
  const clientId = clientIdSchema.safeParse(input.clientId);
  if (!clientId.success) return { status: 'NOT_CONFIGURED', reason: 'CUSTOMER_ACCOUNT_CLIENT_ID_MISSING' };
  const shopId = z.string().regex(/^\d{1,20}$/).safeParse(input.shopId);
  if (!shopId.success) return { status: 'NOT_CONFIGURED', reason: 'CUSTOMER_ACCOUNT_SHOP_ID_MISSING' };
  const domain = z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/).safeParse(input.shopifyDomain);
  const host = z.string().min(1).max(253).regex(/^[a-z0-9.-]+$/).safeParse(input.storefrontHost);
  if (!domain.success || !host.success) return { status: 'NOT_CONFIGURED', reason: 'CUSTOMER_ACCOUNT_DOMAIN_MISSING' };
  const storefrontOrigin = `https://${host.data}`;
  return {
    status: 'READY',
    storeId: z.uuid().parse(input.storeId),
    shopId: shopId.data,
    issuer: customerAccountIssuer(shopId.data),
    clientId: clientId.data,
    clientSecret: input.clientSecret,
    discoveryOrigin: `https://${domain.data}`,
    trustedEndpointHosts: [domain.data],
    redirectUri: `${storefrontOrigin}${CUSTOMER_ACCOUNT_CALLBACK_PATH}`,
    storefrontOrigin,
  };
}

export function resolveWebhookSecret(
  binding: StorefrontBinding | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const name = binding?.admin?.webhookSecretEnv;
  const secret = name ? env[name]?.trim() : undefined;
  return secret && secret.length >= 16 ? secret : null;
}

/**
 * Webhook HMAC secret. Shopify signs HTTPS deliveries with the app client
 * secret, so a merchant-managed store uses that secret; an operator-configured
 * store may still declare a dedicated one.
 */
export function resolveShopifyWebhookSecret(
  binding: StorefrontBinding | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const scoped = resolveWebhookSecret(binding, env);
  if (scoped) return scoped;
  const appSecret = env.SHOPIFY_API_SECRET?.trim();
  return appSecret && appSecret.length >= 16 ? appSecret : null;
}

// ---------------------------------------------------------------------------
// Token vault (AES-256-GCM with AAD bound to store + purpose + owner row)
// ---------------------------------------------------------------------------

export interface EncryptedSecret {
  keyVersion: string;
  nonce: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}
export type SecretPurpose = 'pkce_verifier' | 'access_token' | 'refresh_token' | 'id_token';

export interface CustomerTokenVault {
  readonly keyVersion: string;
  encrypt(storeId: string, purpose: SecretPurpose, ownerRef: string, plaintext: string): EncryptedSecret;
  decrypt(storeId: string, purpose: SecretPurpose, ownerRef: string, value: EncryptedSecret): string;
}

export function createCustomerTokenVault(rawVersion: string, key: Buffer): CustomerTokenVault {
  const keyVersion = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).parse(rawVersion);
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('INVALID_CUSTOMER_TOKEN_KEY');
  const secretKey = Buffer.from(key);
  const aad = (storeId: string, purpose: SecretPurpose, ownerRef: string) =>
    Buffer.from(`vaarg-customer-secret-v1:${z.uuid().parse(storeId)}:${purpose}:${ownerRef}:${keyVersion}`, 'utf8');
  return {
    keyVersion,
    encrypt(storeId, purpose, ownerRef, plaintext) {
      if (plaintext.length === 0 || plaintext.length > 16_384) throw new Error('INVALID_SECRET_LENGTH');
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', secretKey, nonce);
      cipher.setAAD(aad(storeId, purpose, ownerRef));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return { keyVersion, nonce, tag: cipher.getAuthTag(), ciphertext };
    },
    decrypt(storeId, purpose, ownerRef, value) {
      if (value.keyVersion !== keyVersion || value.nonce.length !== 12 || value.tag.length !== 16) {
        throw new Error('CUSTOMER_SECRET_UNREADABLE');
      }
      try {
        const decipher = createDecipheriv('aes-256-gcm', secretKey, value.nonce);
        decipher.setAAD(aad(storeId, purpose, ownerRef));
        decipher.setAuthTag(value.tag);
        return Buffer.concat([decipher.update(value.ciphertext), decipher.final()]).toString('utf8');
      } catch {
        throw new Error('CUSTOMER_SECRET_UNREADABLE');
      }
    },
  };
}

/** Reads CUSTOMER_TOKEN_KEY (base64, 32 bytes) + CUSTOMER_TOKEN_KEY_VERSION. */
export function loadCustomerTokenVault(env: NodeJS.ProcessEnv = process.env): CustomerTokenVault | null {
  const raw = env.CUSTOMER_TOKEN_KEY?.trim();
  const version = env.CUSTOMER_TOKEN_KEY_VERSION?.trim();
  if (!raw || !version) return null;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(version) || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return null;
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) return null;
  return createCustomerTokenVault(version, key);
}

/**
 * Operator diagnostics (codes only, never values): why each bound store's
 * customer integrations are or are not READY. Missing/malformed config
 * always degrades to NOT_CONFIGURED; it never crashes the storefront.
 */
export interface CustomerConfigDiagnostic {
  storeId: string;
  tokenKey: 'READY' | 'MISSING' | 'INVALID';
  customerAccount: 'READY' | string;
  admin: 'READY' | string;
  webhooks: 'READY' | 'NOT_BOUND' | 'SECRET_MISSING';
}

export function diagnoseCustomerConfig(
  bindings: readonly StorefrontBinding[],
  env: NodeJS.ProcessEnv = process.env,
): CustomerConfigDiagnostic[] {
  const tokenKey: CustomerConfigDiagnostic['tokenKey'] =
    !env.CUSTOMER_TOKEN_KEY?.trim() || !env.CUSTOMER_TOKEN_KEY_VERSION?.trim()
      ? 'MISSING'
      : loadCustomerTokenVault(env) ? 'READY' : 'INVALID';
  const seen = new Set<string>();
  const out: CustomerConfigDiagnostic[] = [];
  for (const binding of bindings) {
    if (seen.has(binding.storeId)) continue;
    seen.add(binding.storeId);
    const account = resolveCustomerAccountConfig(binding, env);
    const admin = resolveAdminConfig(binding, env);
    out.push({
      storeId: binding.storeId,
      tokenKey,
      customerAccount: account.status === 'READY' ? (tokenKey === 'READY' ? 'READY' : 'CUSTOMER_TOKEN_KEY_' + tokenKey) : account.reason,
      admin: admin.status === 'READY' ? 'READY' : admin.reason,
      webhooks: !binding.admin ? 'NOT_BOUND' : resolveWebhookSecret(binding, env) ? 'READY' : 'SECRET_MISSING',
    });
  }
  return out;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Store-scoped hash for tombstones/privacy refs (no raw identifiers kept). */
export function subjectHash(storeId: string, kind: string, ref: string): string {
  return sha256Hex(`vaarg-subject-v1:${storeId}:${kind}:${ref}`);
}
