import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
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
  return { activeVersion: active, encrypt, decrypt };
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
  const secret = vault.encrypt(storeId, 'shopify', 'storefront_token', token);
  await scoped(pool, storeId, async client => {
    await assertNoOtherActiveProvider(client, storeId, 'shopify');
    await client.query(`INSERT INTO commerce_integrations (store_id,provider,configuration,enabled) VALUES ($1,'shopify',$2::jsonb,true)
      ON CONFLICT (store_id,provider) DO UPDATE SET configuration=EXCLUDED.configuration,enabled=true,updated_at=now()`, [storeId, JSON.stringify({ domain: shop, storefrontTokenType: kind })]);
    await client.query(`INSERT INTO commerce_credentials (store_id,provider,name,key_version,nonce,tag,ciphertext) VALUES ($1,'shopify',$2,$3,$4,$5,$6)
      ON CONFLICT (store_id,provider,name) DO UPDATE SET key_version=EXCLUDED.key_version,nonce=EXCLUDED.nonce,tag=EXCLUDED.tag,ciphertext=EXCLUDED.ciphertext,updated_at=now()`, [storeId, secret.name, secret.key_version, secret.nonce, secret.tag, secret.ciphertext]);
  });
}

/** Resolve the configured record and secret in one tenant-scoped transaction. */
export async function readShopifyStorefront(pool: Pool, vault: CommerceCredentialVault, storeId: string) {
  return scoped(pool, storeId, async client => {
    const result = await client.query<SecretRow & { configuration: unknown; enabled: boolean }>(`SELECT i.configuration,i.enabled,c.name,c.key_version,c.nonce,c.tag,c.ciphertext
      FROM commerce_integrations i LEFT JOIN commerce_credentials c ON c.store_id=i.store_id AND c.provider=i.provider AND c.name='storefront_token'
      WHERE i.store_id=$1 AND i.provider='shopify'`, [storeId]);
    const row = result.rows[0];
    if (!row) return null;
    const configuration = z.strictObject({ domain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/), storefrontTokenType: z.enum(['public', 'private']) }).parse(row.configuration);
    if (!row.enabled) return { ...configuration, enabled: false, token: '' };
    if (!row.name) throw new Error('COMMERCE_CREDENTIAL_UNREADABLE');
    return { ...configuration, enabled: true, token: vault.decrypt(storeId, 'shopify', row) };
  });
}

export async function disconnectShopifyStorefront(pool: Pool, storeId: string): Promise<void> {
  await scoped(pool, storeId, async client => {
    await client.query("UPDATE commerce_integrations SET enabled=false,updated_at=now() WHERE store_id=$1 AND provider='shopify'", [storeId]);
    await client.query("DELETE FROM commerce_credentials WHERE store_id=$1 AND provider='shopify' AND name='storefront_token'", [storeId]);
  });
}

export async function resolveShopifyStorefront(pool: Pool, binding: { storeId: string; shopifyDomain: string; tokenEnv: string }, env: NodeJS.ProcessEnv = process.env) {
  const vault = loadCommerceCredentialVault(env);
  if (vault) {
    const stored = await readShopifyStorefront(pool, vault, binding.storeId);
    if (stored) {
      if (!stored.enabled || stored.domain !== binding.shopifyDomain) return null;
      return stored;
    }
  }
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

export async function readWooCommerceCredentials(pool: Pool, vault: CommerceCredentialVault, storeId: string) {
  return scoped(pool, storeId, async client => {
    const row = (await client.query<{ configuration: unknown; key_version: string; key_nonce: Buffer; key_tag: Buffer; key_ciphertext: Buffer; secret_version: string; secret_nonce: Buffer; secret_tag: Buffer; secret_ciphertext: Buffer }>(`SELECT i.configuration,k.key_version,k.nonce AS key_nonce,k.tag AS key_tag,k.ciphertext AS key_ciphertext,
      s.key_version AS secret_version,s.nonce AS secret_nonce,s.tag AS secret_tag,s.ciphertext AS secret_ciphertext
      FROM commerce_integrations i JOIN commerce_credentials k ON k.store_id=i.store_id AND k.provider=i.provider AND k.name='consumer_key'
      JOIN commerce_credentials s ON s.store_id=i.store_id AND s.provider=i.provider AND s.name='consumer_secret'
      WHERE i.store_id=$1 AND i.provider='woocommerce' AND i.enabled`, [storeId])).rows[0];
    if (!row) return null;
    const { website } = z.strictObject({ website: z.string().max(2048) }).parse(row.configuration);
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
    const configuration = z
      .strictObject({
        domain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/),
        storefrontTokenType: z.enum(['public', 'private']).optional(),
      })
      .parse(record.configuration);
    return {
      ...base,
      shopifyDomain: configuration.domain,
      tokenEnv: 'SHOPIFY_STOREFRONT_TOKEN',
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
