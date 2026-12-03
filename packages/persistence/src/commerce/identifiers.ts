import type { Pool } from 'pg';
import { z } from 'zod';
import { scopedStoreTransaction } from './scope.js';
import type { CommerceProvider } from './integration-config.js';

const entitySchema = z.enum(['product', 'variant', 'collection']);
const identifierSchema = z.string().min(1).max(2048);
export type CommerceEntityType = z.infer<typeof entitySchema>;

/** External IDs are unique only inside their store, provider and entity kind. */
export async function mapCommerceIdentifier(pool: Pool, storeId: string, provider: CommerceProvider, entity: CommerceEntityType, externalId: string, canonicalId: string): Promise<void> {
  z.enum(['shopify', 'woocommerce']).parse(provider);
  entitySchema.parse(entity); identifierSchema.parse(externalId); identifierSchema.parse(canonicalId);
  await scopedStoreTransaction(pool, storeId, async client => {
    await client.query(`INSERT INTO commerce_external_identifiers (store_id, provider, entity_type, external_id, canonical_id)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT (store_id, provider, entity_type, external_id) DO UPDATE
      SET canonical_id=EXCLUDED.canonical_id WHERE commerce_external_identifiers.canonical_id=EXCLUDED.canonical_id`, [storeId, provider, entity, externalId, canonicalId]).then(result => {
        if (!result.rowCount) throw new Error('COMMERCE_IDENTIFIER_CONFLICT');
      });
  });
}
// Historical Shopify identifiers remain their own canonical IDs. The fallback
// also covers installations where an RLS-constrained migration could not
// enumerate all stores; it always executes inside the caller's store scope.
async function legacyShopifyIdentifier(client: import('pg').PoolClient, storeId: string, entity: CommerceEntityType, id: string): Promise<string | null> {
  const lookup = {
    product: { table: 'catalog_products', column: 'product_gid' },
    variant: { table: 'catalog_variants', column: 'variant_gid' },
    collection: { table: 'catalog_collections', column: 'collection_gid' },
  }[entity];
  const result = await client.query(`SELECT 1 FROM ${lookup.table} WHERE store_id=$1 AND ${lookup.column}=$2 LIMIT 1`, [storeId, id]);
  return result.rowCount ? id : null;
}

export async function resolveCommerceIdentifier(pool: Pool, storeId: string, provider: CommerceProvider, entity: CommerceEntityType, externalId: string): Promise<string | null> {
  z.enum(['shopify', 'woocommerce']).parse(provider);
  entitySchema.parse(entity); identifierSchema.parse(externalId);
  return scopedStoreTransaction(pool, storeId, async client => {
    const row = (await client.query<{ canonical_id: string }>(
      'SELECT canonical_id FROM commerce_external_identifiers WHERE store_id=$1 AND provider=$2 AND entity_type=$3 AND external_id=$4',
      [storeId, provider, entity, externalId],
    )).rows[0];
    return row?.canonical_id ?? (provider === 'shopify' ? legacyShopifyIdentifier(client, storeId, entity, externalId) : null);
  });
}

export async function externalCommerceIdentifier(pool: Pool, storeId: string, provider: CommerceProvider, entity: CommerceEntityType, canonicalId: string): Promise<string | null> {
  z.enum(['shopify', 'woocommerce']).parse(provider);
  entitySchema.parse(entity); identifierSchema.parse(canonicalId);
  return scopedStoreTransaction(pool, storeId, async client => {
    const row = (await client.query<{ external_id: string }>(
      'SELECT external_id FROM commerce_external_identifiers WHERE store_id=$1 AND provider=$2 AND entity_type=$3 AND canonical_id=$4',
      [storeId, provider, entity, canonicalId],
    )).rows[0];
    return row?.external_id ?? (provider === 'shopify' ? legacyShopifyIdentifier(client, storeId, entity, canonicalId) : null);
  });
}
