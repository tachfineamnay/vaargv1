import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { assertRestrictedRole } from '../db/client.js';
import type { StorefrontBinding } from './store-config.js';

const providerSchema = z.enum(['shopify', 'woocommerce', 'wordpress']);
const nameSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const versionSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const configurationSchema = z.strictObject({
  domain: z.string().min(1).max(253).regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/),
  apiVersion: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/).optional(),
  storefrontTokenType: z.enum(['public', 'private']).optional(),
  /** Merchant-managed installation metadata. Public facts only, never secrets. */
  shopId: z.string().regex(/^\d{1,20}$/).optional(),
  status: z.enum(['CONNECTED', 'REAUTH_REQUIRED', 'DISCONNECTED']).optional(),
  adminTokenKind: z.enum(['offline_expiring', 'offline_legacy', 'online']).optional(),
  adminTokenExpiresAt: z.string().max(40).optional(),
  refreshTokenExpiresAt: z.string().max(40).optional(),
  grantedScopes: z.array(z.string().max(80)).max(64).optional(),
  installedAt: z.string().max(40).optional(),
  storefrontConfigured: z.boolean().optional(),
  customerAccountClientId: z.string().max(200).optional(),
  customerAccountConfigured: z.boolean().optional(),
});
export type CommerceProvider = z.infer<typeof providerSchema>;
type SecretRow = { name: string; key_version: string; nonce: Buffer; tag: Buffer; ciphertext: Buffer };

/** Keys are supplied by the operator; old versions must remain available until rotation completes. */
export function createCommerceCredentialVault(activeVersion: string, keys: Readonly<Record<string, Buffer>>) {
  const active = versionSchema.parse(activeVersion);
  const keyring = new Map<string, Buffer>();
  for (const [version, key] of Object.entries(keys)) {
    versionSchema.parse(version);
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('INVALID_COMMERCE_VAULT_KEY');
    keyring.set(version, Buffer.from(key));
  }
  if (!keyring.has(active)) throw new Error('MISSING_COMMERCE_VAULT_KEY');
  const aad = (storeId: string, provider: CommerceProvider, name: string, version: string) =>
    Buffer.from(JSON.stringify(['vaarg-commerce-credential-v1', z.uuid().parse(storeId), providerSchema.parse(provider), nameSchema.parse(name), versionSchema.parse(version)]));
  function encrypt(storeId: string, provider: CommerceProvider, name: string, plaintext: string): SecretRow {
    if (typeof plaintext !== 'string' || !plaintext.length || Buffer.byteLength(plaintext) > 16384) throw new Error('INVALID_COMMERCE_CREDENTIAL');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', keyring.get(active)!, nonce);
    cipher.setAAD(aad(storeId, provider, name, active));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { name, key_version: active, nonce, tag: cipher.getAuthTag(), ciphertext };
  }
  function decrypt(storeId: string, provider: CommerceProvider, row: SecretRow): string {
    try {
      const key = keyring.get(row.key_version);
      if (!key || row.nonce.length !== 12 || row.tag.length !== 16) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', key, row.nonce);
      decipher.setAAD(aad(storeId, provider, row.name, row.key_version));
      decipher.setAuthTag(row.tag);
      return Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString('utf8');
    } catch { throw new Error('COMMERCE_CREDENTIAL_UNREADABLE'); }
  }
  /** Derive a purpose-bound key from the vault keyring (never the raw key). */
  const derive = (purpose: string, key: Buffer) =>
    createHmac('sha256', key).update(`vaarg-commerce-credential-derivation-v1:${purpose}`).digest();
  return {
    activeVersion: active,
    encrypt,
    decrypt,
    deriveKey(purpose: string, version: string = active): Buffer {
      const key = keyring.get(version);
      if (!key) throw new Error('MISSING_COMMERCE_VAULT_KEY');
      return derive(purpose, key);
    },
    /** Every key version, so a value signed before a rotation stays verifiable. */
    deriveKeys(purpose: string): Map<string, Buffer> {
      const out = new Map<string, Buffer>();
      for (const [version, key] of keyring) out.set(version, derive(purpose, key));
      return out;
    },
  };
}
export type CommerceCredentialVault = ReturnType<typeof createCommerceCredentialVault>;

/** COMMERCE_VAULT_KEYS_JSON maps versions to base64-encoded 32-byte keys. */
export function loadCommerceCredentialVault(env: NodeJS.ProcessEnv = process.env): CommerceCredentialVault | null {
  const active = env.COMMERCE_VAULT_ACTIVE_VERSION;
  const raw = env.COMMERCE_VAULT_KEYS_JSON;
  if (!active && !raw) return null;
  if (!active || !raw) throw new Error('INVALID_COMMERCE_VAULT_CONFIG');
  try {
    const entries = z.record(versionSchema, z.string().regex(/^[A-Za-z0-9+/]{43}=$/)).parse(JSON.parse(raw));
    const keys: Record<string, Buffer> = Object.create(null);
    for (const [version, value] of Object.entries(entries)) keys[version] = Buffer.from(value, 'base64');
    return createCommerceCredentialVault(active, keys);
  } catch { throw new Error('INVALID_COMMERCE_VAULT_CONFIG'); }
}

async function scoped<T>(pool: Pool, storeId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  z.uuid().parse(storeId);
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('RESET app.store_id');
    await client.query('BEGIN');
    await assertRestrictedRole(client);
    await client.query("SELECT set_config('app.store_id', $1, true)", [storeId]);
    const result = await fn(client);
    if ((await client.query('COMMIT')).command !== 'COMMIT') throw new Error('TRANSACTION_NOT_COMMITTED');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    try { await client.query('RESET app.store_id'); } catch { discard = true; }
    client.release(discard);
  }
}

/** Serialize connection changes per store so two providers cannot both become active. */
async function assertNoOtherActiveProvider(client: PoolClient, storeId: string, provider: CommerceProvider): Promise<void> {
  const store = await client.query('SELECT 1 FROM stores WHERE store_id=$1 FOR UPDATE', [storeId]);
  if (!store.rowCount) throw new Error('STORE_NOT_FOUND');
  const other = await client.query('SELECT 1 FROM commerce_integrations WHERE store_id=$1 AND provider<>$2 AND enabled LIMIT 1', [storeId, provider]);
  if (other.rowCount) throw new Error('COMMERCE_PROVIDER_ALREADY_ACTIVE');
}

/** Store only non-secret configuration here; credentials belong in the vault. */
export async function putCommerceIntegration(pool: Pool, storeId: string, provider: CommerceProvider, configuration: Record<string, unknown>, enabled: boolean): Promise<void> {
  providerSchema.parse(provider);
  const publicConfiguration = provider === 'shopify'
    ? configurationSchema.parse(configuration)
    : { website: (await import('./woocommerce.js')).normalizeWooCommerceWebsite(
        z.strictObject({ website: z.string().max(2048) }).parse(configuration).website,
      ) };
  if (typeof enabled !== 'boolean') throw new Error('INVALID_COMMERCE_CONFIGURATION');
  await scoped(pool, storeId, async client => {
    if (enabled) await assertNoOtherActiveProvider(client, storeId, provider);
    await client.query(`INSERT INTO commerce_integrations (store_id, provider, configuration, enabled) VALUES ($1,$2,$3::jsonb,$4)
      ON CONFLICT (store_id, provider) DO UPDATE SET configuration=EXCLUDED.configuration, enabled=EXCLUDED.enabled, updated_at=now()`, [storeId, provider, JSON.stringify(publicConfiguration), enabled]);
  });
}
export async function getCommerceIntegration(pool: Pool, storeId: string, provider: CommerceProvider) {
  providerSchema.parse(provider);
  return scoped(pool, storeId, async client => (await client.query<{ configuration: Record<string, unknown>; enabled: boolean }>('SELECT configuration, enabled FROM commerce_integrations WHERE store_id=$1 AND provider=$2', [storeId, provider])).rows[0] ?? null);
}

/** Atomically replace the Shopify Storefront credential and its public metadata. */
export async function saveShopifyStorefront(pool: Pool, vault: CommerceCredentialVault, storeId: string, domain: string, tokenType: 'public' | 'private', token: string): Promise<void> {
  const shop = z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/).parse(domain);
  const kind = z.enum(['public', 'private']).parse(tokenType);
  z.string().min(1).max(4096).regex(/^[^\s]+$/).parse(token);
  // An Admin access token must never be stored as a Storefront credential.
  if (/^shp(at|ca|a|pa)_/i.test(token)) throw new Error('INVALID_STOREFRONT_TOKEN');
  const secret = vault.encrypt(storeId, 'shopify', 'storefront_token', token);
  await scoped(pool, storeId, async client => {
    await assertNoOtherActiveProvider(client, storeId, 'shopify');
    await client.query(`INSERT INTO commerce_integrations (store_id,provider,configuration,enabled) VALUES ($1,'shopify',$2::jsonb,true)
      ON CONFLICT (store_id,provider) DO UPDATE SET configuration=EXCLUDED.configuration,enabled=true,updated_at=now()`, [storeId, JSON.stringify({ domain: shop, storefrontTokenType: kind })]);
    await client.query(`INSERT INTO commerce_credentials (store_id,provider,name,key_version,nonce,tag,ciphertext) VALUES ($1,'shopify',$2,$3,$4,$5,$6)
      ON CONFLICT (store_id,provider,name) DO UPDATE SET key_version=EXCLUDED.key_version,nonce=EXCLUDED.nonce,tag=EXCLUDED.tag,ciphertext=EXCLUDED.ciphertext,updated_at=now()`, [storeId, secret.name, secret.key_version, secret.nonce, secret.tag, secret.ciphertext]);
  });
}

/**
 * Public Shopify installation metadata. Parsed leniently so rows written by an
 * older release keep resolving while new fields are added.
 */
export const shopifyConfigurationSchema = z.object({
  domain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/),
  storefrontTokenType: z.enum(['public', 'private']).default('public'),
  shopId: z.string().regex(/^\d{1,20}$/).nullish(),
  status: z.enum(['CONNECTED', 'REAUTH_REQUIRED', 'DISCONNECTED']).nullish(),
  adminTokenKind: z.enum(['offline_expiring', 'offline_legacy', 'online']).nullish(),
  adminTokenExpiresAt: z.string().max(40).nullish(),
  refreshTokenExpiresAt: z.string().max(40).nullish(),
  grantedScopes: z.array(z.string().max(80)).max(64).nullish(),
  installedAt: z.string().max(40).nullish(),
  storefrontConfigured: z.boolean().nullish(),
  customerAccountClientId: z.string().max(200).nullish(),
  customerAccountConfigured: z.boolean().nullish(),
});

/** Resolve the configured record and secret in one tenant-scoped transaction. */
export async function readShopifyStorefront(pool: Pool, vault: CommerceCredentialVault, storeId: string) {
  return scoped(pool, storeId, async client => {
    const result = await client.query<SecretRow & { configuration: unknown; enabled: boolean }>(`SELECT i.configuration,i.enabled,c.name,c.key_version,c.nonce,c.tag,c.ciphertext
      FROM commerce_integrations i LEFT JOIN commerce_credentials c ON c.store_id=i.store_id AND c.provider=i.provider AND c.name='storefront_token'
      WHERE i.store_id=$1 AND i.provider='shopify'`, [storeId]);
    const row = result.rows[0];
    if (!row) return null;
    const configuration = shopifyConfigurationSchema.parse(row.configuration);
    if (!row.enabled) return { ...configuration, enabled: false, token: '' };
    // An Admin-only installation has no Storefront credential: the catalog
    // still works through the Admin API, the native cart does not.
    if (!row.name) return { ...configuration, enabled: true, token: '' };
    return { ...configuration, enabled: true, token: vault.decrypt(storeId, 'shopify', row) };
  });
}

export async function disconnectShopifyStorefront(pool: Pool, storeId: string): Promise<void> {
  await scoped(pool, storeId, async client => {
    await client.query("UPDATE commerce_integrations SET enabled=false,updated_at=now() WHERE store_id=$1 AND provider='shopify'", [storeId]);
    await client.query("DELETE FROM commerce_credentials WHERE store_id=$1 AND provider='shopify' AND name='storefront_token'", [storeId]);
  });
}

export interface ShopifyAdminCredentialRecord {
  domain: string;
  shopId: string | null;
  accessToken: string;
  refreshToken: string | null;
  tokenKind: 'offline_expiring' | 'offline_legacy' | 'online';
  expiresAt: string | null;
  refreshTokenExpiresAt: string | null;
  scopes: string[];
  status: 'CONNECTED' | 'REAUTH_REQUIRED' | 'DISCONNECTED';
  installedAt: string | null;
}

/**
 * Store the Admin credentials of a merchant-managed installation. The Admin
 * access token and its refresh token are kept apart from the Storefront token,
 * and the shop domain is bound to exactly one store.
 */
export async function saveShopifyAdminCredentials(
  pool: Pool,
  vault: CommerceCredentialVault,
  storeId: string,
  input: {
    domain: string;
    shopId: string;
    accessToken: string;
    refreshToken?: string | null;
    tokenKind: 'offline_expiring' | 'offline_legacy' | 'online';
    expiresAt?: string | null;
    refreshTokenExpiresAt?: string | null;
    scopes: readonly string[];
    status?: 'CONNECTED' | 'REAUTH_REQUIRED';
  },
): Promise<void> {
  const shop = z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/).parse(input.domain);
  const shopId = z.string().regex(/^\d{1,20}$/).parse(input.shopId);
  z.string().min(1).max(4096).regex(/^[^\s]+$/).parse(input.accessToken);
  const refreshToken = input.refreshToken
    ? z.string().min(1).max(4096).regex(/^[^\s]+$/).parse(input.refreshToken)
    : null;
  const scopes = z.array(z.string().max(80)).max(64).parse([...input.scopes]);
  const access = vault.encrypt(storeId, 'shopify', 'admin_access_token', input.accessToken);
  const refresh = refreshToken
    ? vault.encrypt(storeId, 'shopify', 'admin_refresh_token', refreshToken)
    : null;
  await scoped(pool, storeId, async client => {
    await assertNoOtherActiveProvider(client, storeId, 'shopify');
    // A shop belongs to exactly one store: the lookup crosses the tenant
    // boundary through the SECURITY DEFINER resolver of migration 0037.
    const owner = await client.query<{ store_id: string | null }>(
      'SELECT shopify_domain_owner($1) AS store_id',
      [shop],
    );
    const ownerId = owner.rows[0]?.store_id ?? null;
    if (ownerId && ownerId !== storeId) throw new Error('SHOPIFY_DOMAIN_ALREADY_INSTALLED');
    const existing = (
      await client.query<{ configuration: unknown }>(
        `SELECT configuration FROM commerce_integrations WHERE store_id=$1 AND provider='shopify' FOR UPDATE`,
        [storeId],
      )
    ).rows[0];
    const previous = existing ? shopifyConfigurationSchema.parse(existing.configuration) : null;
    const configuration = {
      ...(previous ?? {}),
      domain: shop,
      shopId,
      status: input.status ?? 'CONNECTED',
      adminTokenKind: input.tokenKind,
      adminTokenExpiresAt: input.expiresAt ?? null,
      refreshTokenExpiresAt: input.refreshTokenExpiresAt ?? null,
      grantedScopes: scopes,
      installedAt: previous?.installedAt ?? new Date().toISOString(),
    };
    await client.query(
      `INSERT INTO commerce_integrations (store_id,provider,configuration,enabled) VALUES ($1,'shopify',$2::jsonb,true)
         ON CONFLICT (store_id,provider) DO UPDATE SET configuration=EXCLUDED.configuration, enabled=true, updated_at=now()`,
      [storeId, JSON.stringify(configuration)],
    );
    await client.query(
      `INSERT INTO commerce_credentials (store_id,provider,name,key_version,nonce,tag,ciphertext) VALUES ($1,'shopify',$2,$3,$4,$5,$6)
         ON CONFLICT (store_id,provider,name) DO UPDATE SET key_version=EXCLUDED.key_version,nonce=EXCLUDED.nonce,tag=EXCLUDED.tag,ciphertext=EXCLUDED.ciphertext,updated_at=now()`,
      [storeId, access.name, access.key_version, access.nonce, access.tag, access.ciphertext],
    );
    if (refresh) {
      await client.query(
        `INSERT INTO commerce_credentials (store_id,provider,name,key_version,nonce,tag,ciphertext) VALUES ($1,'shopify',$2,$3,$4,$5,$6)
           ON CONFLICT (store_id,provider,name) DO UPDATE SET key_version=EXCLUDED.key_version,nonce=EXCLUDED.nonce,tag=EXCLUDED.tag,ciphertext=EXCLUDED.ciphertext,updated_at=now()`,
        [storeId, refresh.name, refresh.key_version, refresh.nonce, refresh.tag, refresh.ciphertext],
      );
    } else {
      await client.query(
        `DELETE FROM commerce_credentials WHERE store_id=$1 AND provider='shopify' AND name='admin_refresh_token'`,
        [storeId],
      );
    }
  });
}

/** Read the Admin credentials of a merchant-managed installation. */
export async function readShopifyAdminCredentials(
  pool: Pool,
  vault: CommerceCredentialVault,
  storeId: string,
): Promise<ShopifyAdminCredentialRecord | null> {
  return scoped(pool, storeId, async client => {
    const row = (
      await client.query<{
        configuration: unknown;
        enabled: boolean;
        access_version: string | null;
        access_nonce: Buffer | null;
        access_tag: Buffer | null;
        access_ciphertext: Buffer | null;
        refresh_version: string | null;
        refresh_nonce: Buffer | null;
        refresh_tag: Buffer | null;
        refresh_ciphertext: Buffer | null;
      }>(
        `SELECT i.configuration, i.enabled,
            a.key_version AS access_version, a.nonce AS access_nonce, a.tag AS access_tag, a.ciphertext AS access_ciphertext,
            r.key_version AS refresh_version, r.nonce AS refresh_nonce, r.tag AS refresh_tag, r.ciphertext AS refresh_ciphertext
           FROM commerce_integrations i
           LEFT JOIN commerce_credentials a ON a.store_id=i.store_id AND a.provider=i.provider AND a.name='admin_access_token'
           LEFT JOIN commerce_credentials r ON r.store_id=i.store_id AND r.provider=i.provider AND r.name='admin_refresh_token'
           WHERE i.store_id=$1 AND i.provider='shopify'`,
        [storeId],
      )
    ).rows[0];
    if (!row || !row.access_version) return null;
    const configuration = shopifyConfigurationSchema.parse(row.configuration);
    const accessToken = vault.decrypt(storeId, 'shopify', {
      name: 'admin_access_token',
      key_version: row.access_version,
      nonce: row.access_nonce!,
      tag: row.access_tag!,
      ciphertext: row.access_ciphertext!,
    });
    const refreshToken = row.refresh_version
      ? vault.decrypt(storeId, 'shopify', {
          name: 'admin_refresh_token',
          key_version: row.refresh_version,
          nonce: row.refresh_nonce!,
          tag: row.refresh_tag!,
          ciphertext: row.refresh_ciphertext!,
        })
      : null;
    return {
      domain: configuration.domain,
      shopId: configuration.shopId ?? null,
      accessToken,
      refreshToken,
      tokenKind: configuration.adminTokenKind ?? 'offline_legacy',
      expiresAt: configuration.adminTokenExpiresAt ?? null,
      refreshTokenExpiresAt: configuration.refreshTokenExpiresAt ?? null,
      scopes: configuration.grantedScopes ?? [],
      status: configuration.status ?? 'CONNECTED',
      installedAt: configuration.installedAt ?? null,
    };
  });
}

/** Flag the installation as needing a fresh merchant authorisation. */
export async function markShopifyReauthRequired(pool: Pool, storeId: string): Promise<void> {
  await scoped(pool, storeId, async client => {
    await client.query(
      `UPDATE commerce_integrations
          SET configuration = jsonb_set(configuration, '{status}', '"REAUTH_REQUIRED"'::jsonb, true), updated_at=now()
        WHERE store_id=$1 AND provider='shopify'`,
      [storeId],
    );
  });
}

/**
 * Disconnect a Shopify installation: the credentials are destroyed and the
 * integration is disabled. Catalog and customer projections are deliberately
 * kept so merchant work is never lost.
 */
export async function disconnectShopify(pool: Pool, storeId: string): Promise<boolean> {
  return scoped(pool, storeId, async client => {
    const result = await client.query(
      `UPDATE commerce_integrations
          SET enabled=false, configuration=jsonb_set(configuration,'{status}','"DISCONNECTED"'::jsonb,true), updated_at=now()
        WHERE store_id=$1 AND provider='shopify' AND enabled RETURNING store_id`,
      [storeId],
    );
    await client.query(`DELETE FROM commerce_credentials WHERE store_id=$1 AND provider='shopify'`, [storeId]);
    await client.query(
      `UPDATE commerce_webhook_subscriptions SET status='DELETED', updated_at=now() WHERE store_id=$1 AND provider='shopify'`,
      [storeId],
    );
    return (result.rowCount ?? 0) > 0;
  });
}

/** Customer Account API credentials (separate from the Admin token). */
export async function saveShopifyCustomerAccountCredentials(
  pool: Pool,
  vault: CommerceCredentialVault,
  storeId: string,
  clientId: string,
  clientSecret: string,
): Promise<void> {
  const id = z.string().min(8).max(200).regex(/^[A-Za-z0-9_-]+$/).parse(clientId);
  const secret = z.string().min(8).max(512).parse(clientSecret);
  const value = vault.encrypt(storeId, 'shopify', 'customer_account_client_secret', secret);
  await scoped(pool, storeId, async client => {
    const existing = (
      await client.query<{ configuration: unknown }>(
        `SELECT configuration FROM commerce_integrations WHERE store_id=$1 AND provider='shopify' FOR UPDATE`,
        [storeId],
      )
    ).rows[0];
    if (!existing) throw new Error('SHOPIFY_NOT_INSTALLED');
    const previous = shopifyConfigurationSchema.parse(existing.configuration);
    const configuration = { ...previous, customerAccountClientId: id, customerAccountConfigured: true };
    await client.query(
      `INSERT INTO commerce_integrations (store_id,provider,configuration,enabled) VALUES ($1,'shopify',$2::jsonb,$3)
         ON CONFLICT (store_id,provider) DO UPDATE SET configuration=EXCLUDED.configuration, updated_at=now()`,
      [storeId, JSON.stringify(configuration), previous.status === 'DISCONNECTED' ? false : true],
    );
    await client.query(
      `INSERT INTO commerce_credentials (store_id,provider,name,key_version,nonce,tag,ciphertext) VALUES ($1,'shopify',$2,$3,$4,$5,$6)
         ON CONFLICT (store_id,provider,name) DO UPDATE SET key_version=EXCLUDED.key_version,nonce=EXCLUDED.nonce,tag=EXCLUDED.tag,ciphertext=EXCLUDED.ciphertext,updated_at=now()`,
      [storeId, value.name, value.key_version, value.nonce, value.tag, value.ciphertext],
    );
  });
}

export async function readShopifyCustomerAccountCredentials(
  pool: Pool,
  vault: CommerceCredentialVault,
  storeId: string,
): Promise<{ clientId: string; clientSecret: string } | null> {
  return scoped(pool, storeId, async client => {
    const row = (
      await client.query<{
        configuration: unknown;
        enabled: boolean;
        key_version: string;
        nonce: Buffer;
        tag: Buffer;
        ciphertext: Buffer;
      }>(
        `SELECT i.configuration, i.enabled, c.key_version, c.nonce, c.tag, c.ciphertext
           FROM commerce_integrations i
           JOIN commerce_credentials c ON c.store_id=i.store_id AND c.provider=i.provider AND c.name='customer_account_client_secret'
           WHERE i.store_id=$1 AND i.provider='shopify'`,
        [storeId],
      )
    ).rows[0];
    if (!row) return null;
    const configuration = shopifyConfigurationSchema.parse(row.configuration);
    if (!row.enabled || !configuration.customerAccountClientId) return null;
    return {
      clientId: configuration.customerAccountClientId,
      clientSecret: vault.decrypt(storeId, 'shopify', {
        name: 'customer_account_client_secret',
        key_version: row.key_version,
        nonce: row.nonce,
        tag: row.tag,
        ciphertext: row.ciphertext,
      }),
    };
  });
}

export interface CommerceWebhookSubscription {
  topic: string;
  providerSubscriptionId: string;
  address: string;
  status: string;
  updatedAt: string;
}

/** The complete set of webhooks VAARG owns for one store. */
export async function listCommerceWebhookSubscriptions(
  pool: Pool,
  storeId: string,
  provider: CommerceProvider = 'shopify',
): Promise<CommerceWebhookSubscription[]> {
  return scoped(pool, storeId, async client =>
    (
      await client.query<{
        topic: string;
        provider_subscription_id: string;
        address: string;
        status: string;
        updated_at: Date;
      }>(
        `SELECT topic, provider_subscription_id, address, status, updated_at
           FROM commerce_webhook_subscriptions WHERE store_id=$1 AND provider=$2 ORDER BY topic`,
        [storeId, provider],
      )
    ).rows.map((row) => ({
      topic: row.topic,
      providerSubscriptionId: row.provider_subscription_id,
      address: row.address,
      status: row.status,
      updatedAt: row.updated_at.toISOString(),
    })),
  );
}

export async function upsertCommerceWebhookSubscription(
  pool: Pool,
  storeId: string,
  provider: CommerceProvider,
  subscription: { topic: string; providerSubscriptionId: string; address: string },
): Promise<void> {
  await scoped(pool, storeId, async client => {
    await client.query(
      `INSERT INTO commerce_webhook_subscriptions (store_id,provider,topic,provider_subscription_id,address,status)
         VALUES ($1,$2,$3,$4,$5,'ACTIVE')
         ON CONFLICT (store_id,provider,topic) DO UPDATE SET provider_subscription_id=EXCLUDED.provider_subscription_id,
           address=EXCLUDED.address, status='ACTIVE', updated_at=now()`,
      [storeId, provider, subscription.topic, subscription.providerSubscriptionId, subscription.address],
    );
  });
}

export async function markCommerceWebhookSubscriptionDeleted(
  pool: Pool,
  storeId: string,
  provider: CommerceProvider,
  topic: string,
): Promise<void> {
  await scoped(pool, storeId, async client => {
    await client.query(
      `UPDATE commerce_webhook_subscriptions SET status='DELETED', updated_at=now()
         WHERE store_id=$1 AND provider=$2 AND topic=$3`,
      [storeId, provider, topic],
    );
  });
}

export async function deleteCommerceWebhookSubscriptions(
  pool: Pool,
  storeId: string,
  provider: CommerceProvider,
): Promise<void> {
  await scoped(pool, storeId, async client => {
    await client.query(
      `DELETE FROM commerce_webhook_subscriptions WHERE store_id=$1 AND provider=$2`,
      [storeId, provider],
    );
  });
}

/** Cross-tenant resolution: the shop domain identifies exactly one store. */
export async function resolveShopifyStoreByDomain(
  pool: Pool,
  shopDomain: string,
): Promise<{ storeId: string; shopId: string; domain: string; status: string } | null> {
  const domain = z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/).parse(shopDomain.toLowerCase());
  const row = (
    await pool.query<{ store_id: string; shop_id: string; domain: string; status: string }>(
      'SELECT store_id, shop_id, domain, status FROM resolve_shopify_store_by_domain($1)',
      [domain],
    )
  ).rows[0];
  return row ? { storeId: row.store_id, shopId: row.shop_id, domain: row.domain, status: row.status } : null;
}

/** Installations that need a token refresh or a merchant re-authorisation. */
export async function listShopifyInstallations(
  pool: Pool,
): Promise<
  Array<{
    storeId: string;
    domain: string;
    shopId: string;
    tokenExpiresAt: string | null;
    refreshTokenExpiresAt: string | null;
    status: string;
  }>
> {
  const rows = (
    await pool.query<{
      store_id: string;
      domain: string;
      shop_id: string;
      token_expires_at: Date | null;
      refresh_expires_at: Date | null;
      status: string;
    }>('SELECT * FROM list_shopify_installations()')
  ).rows;
  return rows.map((row) => ({
    storeId: row.store_id,
    domain: row.domain,
    shopId: row.shop_id,
    tokenExpiresAt: row.token_expires_at ? row.token_expires_at.toISOString() : null,
    refreshTokenExpiresAt: row.refresh_expires_at ? row.refresh_expires_at.toISOString() : null,
    status: row.status,
  }));
}

/** Store runtime context (primary host + default market) for a dynamic store. */
export async function resolveStoreRuntimeContext(
  pool: Pool,
  storeId: string,
): Promise<{ storeId: string; host: string; country: string; language: string; currency: string } | null> {
  return scoped(pool, storeId, async client => {
    const domain = (
      await client.query<{ domain: string }>(
        `SELECT domain FROM store_domains
           WHERE store_id=$1 AND is_primary AND verification_status='verified' ORDER BY created_at LIMIT 1`,
        [storeId],
      )
    ).rows[0];
    const market = (
      await client.query<{ country: string; language: string; currency: string }>(
        `SELECT country, language, currency FROM store_markets
           WHERE store_id=$1 AND is_default AND status='active' LIMIT 1`,
        [storeId],
      )
    ).rows[0];
    if (!domain || !market) return null;
    return {
      storeId,
      host: domain.domain,
      country: market.country,
      language: market.language,
      currency: market.currency,
    };
  });
}

export async function resolveShopifyStorefront(
  pool: Pool,
  binding: { storeId: string; shopifyDomain: string; tokenEnv?: string },
  env: NodeJS.ProcessEnv = process.env,
) {
  const vault = loadCommerceCredentialVault(env);
  if (vault) {
    const stored = await readShopifyStorefront(pool, vault, binding.storeId);
    if (stored) {
      if (!stored.enabled || stored.domain !== binding.shopifyDomain) return null;
      // A merchant-managed installation without a Storefront token must never
      // fall back to an operator environment token.
      return stored.token ? stored : null;
    }
  }
  if (!binding.tokenEnv) return null;
  const token = env[binding.tokenEnv];
  return token ? { domain: binding.shopifyDomain, token, storefrontTokenType: 'public' as const, enabled: true } : null;
}

/** Atomically store a WooCommerce connection and its separately encrypted key pair. */
export async function saveWooCommerceCredentials(pool: Pool, vault: CommerceCredentialVault, storeId: string, website: string, consumerKey: string, consumerSecret: string): Promise<void> {
  const { normalizeWooCommerceWebsite } = await import('./woocommerce.js');
  const url = normalizeWooCommerceWebsite(website);
  z.string().regex(/^ck_[A-Za-z0-9]+$/).max(256).parse(consumerKey);
  z.string().regex(/^cs_[A-Za-z0-9]+$/).max(256).parse(consumerSecret);
  const values = [vault.encrypt(storeId, 'woocommerce', 'consumer_key', consumerKey), vault.encrypt(storeId, 'woocommerce', 'consumer_secret', consumerSecret)];
  await scoped(pool, storeId, async client => {
    await assertNoOtherActiveProvider(client, storeId, 'woocommerce');
    await client.query(`INSERT INTO commerce_integrations (store_id,provider,configuration,enabled) VALUES ($1,'woocommerce',$2::jsonb,true)
      ON CONFLICT (store_id,provider) DO UPDATE SET configuration=EXCLUDED.configuration,enabled=true,updated_at=now()`, [storeId, JSON.stringify({ website: url })]);
    for (const value of values) await client.query(`INSERT INTO commerce_credentials (store_id,provider,name,key_version,nonce,tag,ciphertext) VALUES ($1,'woocommerce',$2,$3,$4,$5,$6)
      ON CONFLICT (store_id,provider,name) DO UPDATE SET key_version=EXCLUDED.key_version,nonce=EXCLUDED.nonce,tag=EXCLUDED.tag,ciphertext=EXCLUDED.ciphertext,updated_at=now()`, [storeId, value.name, value.key_version, value.nonce, value.tag, value.ciphertext]);
  });
}

/** Public WooCommerce installation metadata (never a secret). */
export const wooCommerceConfigurationSchema = z.object({
  website: z.string().max(2048),
  bridge: z
    .object({
      readiness: z.enum(['READY', 'OUTDATED', 'INCOMPATIBLE', 'ABSENT', 'UNAUTHORIZED', 'UNREACHABLE']),
      bridgeVersion: z.string().nullable(),
      wooCommerceVersion: z.string().nullable(),
      minWooCommerceVersion: z.string(),
      cartLinkSupported: z.boolean(),
      checkedAt: z.string(),
      detail: z.string().nullable(),
    })
    .nullish(),
  permissions: z
    .object({
      resources: z.record(z.string(), z.enum(['READ', 'FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND', 'UNKNOWN'])),
      writable: z.enum(['UNKNOWN', 'LIKELY', 'NO']),
      checkedAt: z.string(),
    })
    .nullish(),
});

/** Store the latest verified diagnostics (bridge readiness and permissions). */
export async function saveWooCommerceDiagnostics(
  pool: Pool,
  storeId: string,
  diagnostics: {
    bridge?: z.infer<typeof wooCommerceConfigurationSchema>['bridge'];
    permissions?: z.infer<typeof wooCommerceConfigurationSchema>['permissions'];
  },
): Promise<void> {
  await scoped(pool, storeId, async client => {
    const row = (
      await client.query<{ configuration: unknown }>(
        `SELECT configuration FROM commerce_integrations WHERE store_id=$1 AND provider='woocommerce' FOR UPDATE`,
        [storeId],
      )
    ).rows[0];
    if (!row) throw new Error('WOOCOMMERCE_NOT_CONFIGURED');
    const configuration = wooCommerceConfigurationSchema.parse(row.configuration);
    await client.query(
      `UPDATE commerce_integrations SET configuration=$2::jsonb, updated_at=now() WHERE store_id=$1 AND provider='woocommerce'`,
      [
        storeId,
        JSON.stringify({
          ...configuration,
          ...(diagnostics.bridge !== undefined ? { bridge: diagnostics.bridge } : {}),
          ...(diagnostics.permissions !== undefined ? { permissions: diagnostics.permissions } : {}),
        }),
      ],
    );
  });
}

/** The last verified diagnostics of a WooCommerce installation. */
export async function readWooCommerceDiagnostics(pool: Pool, storeId: string) {
  return scoped(pool, storeId, async client => {
    const row = (
      await client.query<{ configuration: unknown }>(
        `SELECT configuration FROM commerce_integrations WHERE store_id=$1 AND provider='woocommerce'`,
        [storeId],
      )
    ).rows[0];
    if (!row) return null;
    return wooCommerceConfigurationSchema.parse(row.configuration);
  });
}

export async function readWooCommerceCredentials(pool: Pool, vault: CommerceCredentialVault, storeId: string) {
  return scoped(pool, storeId, async client => {
    const row = (await client.query<{ configuration: unknown; key_version: string; key_nonce: Buffer; key_tag: Buffer; key_ciphertext: Buffer; secret_version: string; secret_nonce: Buffer; secret_tag: Buffer; secret_ciphertext: Buffer }>(`SELECT i.configuration,k.key_version,k.nonce AS key_nonce,k.tag AS key_tag,k.ciphertext AS key_ciphertext,
      s.key_version AS secret_version,s.nonce AS secret_nonce,s.tag AS secret_tag,s.ciphertext AS secret_ciphertext
      FROM commerce_integrations i JOIN commerce_credentials k ON k.store_id=i.store_id AND k.provider=i.provider AND k.name='consumer_key'
      JOIN commerce_credentials s ON s.store_id=i.store_id AND s.provider=i.provider AND s.name='consumer_secret'
      WHERE i.store_id=$1 AND i.provider='woocommerce' AND i.enabled`, [storeId])).rows[0];
    if (!row) return null;
    const { website } = wooCommerceConfigurationSchema.parse(row.configuration);
    const key: SecretRow = { name: 'consumer_key', key_version: row.key_version, nonce: row.key_nonce, tag: row.key_tag, ciphertext: row.key_ciphertext };
    const secret: SecretRow = { name: 'consumer_secret', key_version: row.secret_version, nonce: row.secret_nonce, tag: row.secret_tag, ciphertext: row.secret_ciphertext };
    return { website, consumerKey: vault.decrypt(storeId, 'woocommerce', key), consumerSecret: vault.decrypt(storeId, 'woocommerce', secret) };
  });
}

/** Disable the integration and remove its credentials in one transaction. */
export async function disconnectWooCommerce(pool: Pool, storeId: string): Promise<boolean> {
  return scoped(pool, storeId, async client => {
    const result = await client.query("UPDATE commerce_integrations SET enabled=false,updated_at=now() WHERE store_id=$1 AND provider='woocommerce' AND enabled RETURNING store_id", [storeId]);
    if (!result.rowCount) return false;
    await client.query("DELETE FROM commerce_credentials WHERE store_id=$1 AND provider='woocommerce'", [storeId]);
    return true;
  });
}
export async function putCommerceCredential(pool: Pool, vault: CommerceCredentialVault, storeId: string, provider: CommerceProvider, name: string, plaintext: string): Promise<void> {
  const row = vault.encrypt(storeId, provider, name, plaintext);
  await scoped(pool, storeId, async client => {
    await client.query(`INSERT INTO commerce_credentials (store_id,provider,name,key_version,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (store_id,provider,name) DO UPDATE SET key_version=EXCLUDED.key_version, nonce=EXCLUDED.nonce, tag=EXCLUDED.tag, ciphertext=EXCLUDED.ciphertext, updated_at=now()`, [storeId, provider, row.name, row.key_version, row.nonce, row.tag, row.ciphertext]);
  });
}
export async function getCommerceCredential(pool: Pool, vault: CommerceCredentialVault, storeId: string, provider: CommerceProvider, name: string): Promise<string | null> {
  providerSchema.parse(provider); nameSchema.parse(name);
  return scoped(pool, storeId, async client => {
    const row = (await client.query<SecretRow>('SELECT name,key_version,nonce,tag,ciphertext FROM commerce_credentials WHERE store_id=$1 AND provider=$2 AND name=$3', [storeId, provider, name])).rows[0];
    return row ? vault.decrypt(storeId, provider, row) : null;
  });
}
/** Re-encrypt all credentials for one integration atomically, locking against concurrent updates. */
export async function rotateCommerceCredentials(pool: Pool, vault: CommerceCredentialVault, storeId: string, provider: CommerceProvider): Promise<number> {
  providerSchema.parse(provider);
  return scoped(pool, storeId, async client => {
    await client.query('SELECT 1 FROM commerce_integrations WHERE store_id=$1 AND provider=$2 FOR UPDATE', [storeId, provider]);
    const rows = (await client.query<SecretRow>('SELECT name,key_version,nonce,tag,ciphertext FROM commerce_credentials WHERE store_id=$1 AND provider=$2 FOR UPDATE', [storeId, provider])).rows;
    let count = 0;
    for (const row of rows) {
      if (row.key_version === vault.activeVersion) continue;
      const next = vault.encrypt(storeId, provider, row.name, vault.decrypt(storeId, provider, row));
      await client.query('UPDATE commerce_credentials SET key_version=$4,nonce=$5,tag=$6,ciphertext=$7,updated_at=now() WHERE store_id=$1 AND provider=$2 AND name=$3', [storeId, provider, row.name, next.key_version, next.nonce, next.tag, next.ciphertext]);
      count++;
    }
    return count;
  });
}

/** Return configured integrations without exposing credentials. */


/** WordPress connection with application password. */
export async function saveWordPressCredentials(pool: Pool, vault: CommerceCredentialVault, storeId: string, website: string, username: string, password: string): Promise<void> {
  const { normalizeWooCommerceWebsite } = await import('./woocommerce.js');
  const url = normalizeWooCommerceWebsite(website);
  z.string().min(1).max(256).parse(username);
  z.string().min(1).max(256).parse(password);
  const values = [vault.encrypt(storeId, 'wordpress', 'username', username), vault.encrypt(storeId, 'wordpress', 'password', password)];
  await scoped(pool, storeId, async client => {
    await assertNoOtherActiveProvider(client, storeId, 'wordpress');
    await client.query(`INSERT INTO commerce_integrations (store_id,provider,configuration,enabled) VALUES ($1,'wordpress',$2::jsonb,true)
      ON CONFLICT (store_id,provider) DO UPDATE SET configuration=EXCLUDED.configuration,enabled=true,updated_at=now()`, [storeId, JSON.stringify({ website: url })]);
    for (const value of values) await client.query(`INSERT INTO commerce_credentials (store_id,provider,name,key_version,nonce,tag,ciphertext) VALUES ($1,'wordpress',$2,$3,$4,$5,$6)
      ON CONFLICT (store_id,provider,name) DO UPDATE SET key_version=EXCLUDED.key_version,nonce=EXCLUDED.nonce,tag=EXCLUDED.tag,ciphertext=EXCLUDED.ciphertext,updated_at=now()`, [storeId, value.name, value.key_version, value.nonce, value.tag, value.ciphertext]);
  });
}

export async function readWordPressCredentials(pool: Pool, vault: CommerceCredentialVault, storeId: string) {
  return scoped(pool, storeId, async client => {
    const row = (await client.query<{ configuration: unknown; user_version: string; user_nonce: Buffer; user_tag: Buffer; user_ciphertext: Buffer; pass_version: string; pass_nonce: Buffer; pass_tag: Buffer; pass_ciphertext: Buffer }>(`SELECT i.configuration,u.key_version AS user_version,u.nonce AS user_nonce,u.tag AS user_tag,u.ciphertext AS user_ciphertext,
      p.key_version AS pass_version,p.nonce AS pass_nonce,p.tag AS pass_tag,p.ciphertext AS pass_ciphertext
      FROM commerce_integrations i JOIN commerce_credentials u ON u.store_id=i.store_id AND u.provider=i.provider AND u.name='username'
      JOIN commerce_credentials p ON p.store_id=i.store_id AND p.provider=i.provider AND p.name='password'
      WHERE i.store_id=$1 AND i.provider='wordpress' AND i.enabled`, [storeId])).rows[0];
    if (!row) return null;
    const { website } = z.strictObject({ website: z.string().max(2048) }).parse(row.configuration);
    const user: SecretRow = { name: 'username', key_version: row.user_version, nonce: row.user_nonce, tag: row.user_tag, ciphertext: row.user_ciphertext };
    const pass: SecretRow = { name: 'password', key_version: row.pass_version, nonce: row.pass_nonce, tag: row.pass_tag, ciphertext: row.pass_ciphertext };
    return { website, username: vault.decrypt(storeId, 'wordpress', user), password: vault.decrypt(storeId, 'wordpress', pass) };
  });
}

export async function disconnectWordPress(pool: Pool, storeId: string): Promise<boolean> {
  return scoped(pool, storeId, async client => {
    const result = await client.query("UPDATE commerce_integrations SET enabled=false,updated_at=now() WHERE store_id=$1 AND provider='wordpress' AND enabled RETURNING store_id", [storeId]);
    if (!result.rowCount) return false;
    await client.query("DELETE FROM commerce_credentials WHERE store_id=$1 AND provider='wordpress'", [storeId]);
    return true;
  });
}

/**
 * Resolve the commerce binding of a database-driven tenant. The storefront host
 * and market come from the tenant registry; the provider configuration comes
 * from the store's own commerce integration record.
 */
export async function resolveStoreCommerceBinding(
  pool: Pool,
  input: { storeId: string; host: string; country: string; language: string; currency: string },
): Promise<StorefrontBinding | null> {
  z.uuid().parse(input.storeId);
  const integrations = await listCommerceIntegrations(pool, input.storeId);
  const enabled = integrations.filter((item) => item.enabled);
  if (enabled.length !== 1) return null;
  const provider = enabled[0]!.provider;
  const record = await getCommerceIntegration(pool, input.storeId, provider);
  if (!record?.enabled) return null;
  const base = {
    host: input.host,
    storeId: input.storeId,
    country: input.country,
    language: input.language,
    currency: input.currency,
  };
  if (provider === 'shopify') {
    const configuration = shopifyConfigurationSchema.parse(record.configuration);
    return {
      ...base,
      shopifyDomain: configuration.domain,
      // No environment token: a merchant-managed store uses its own
      // credential from the vault.
      checkoutHosts: [configuration.domain],
    };
  }
  if (provider === 'woocommerce') {
    const configuration = z.strictObject({ website: z.string().max(2048) }).parse(record.configuration);
    const { normalizeWooCommerceWebsite } = await import('./woocommerce.js');
    return {
      ...base,
      wooCommerce: {
        website: normalizeWooCommerceWebsite(configuration.website),
        consumerKeyEnv: 'WOOCOMMERCE_CONSUMER_KEY',
        consumerSecretEnv: 'WOOCOMMERCE_CONSUMER_SECRET',
      },
    };
  }
  return null;
}

export async function listCommerceIntegrations(pool: Pool, storeId: string) {
  return scoped(pool, storeId, async client => (await client.query<{ provider: CommerceProvider; enabled: boolean }>(
    'SELECT provider, enabled FROM commerce_integrations WHERE store_id=$1 ORDER BY provider', [storeId],
  )).rows);
}
