import type { Pool } from 'pg';
import { z } from 'zod';
import { storefrontBrandConfigSchema } from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { MerchantAccessError, merchantAudit, requirePermission, type MerchantPrincipal } from './access.js';

/**
 * The merchant-controlled storefront configuration. The contract lives in the
 * shared package so the API, the persistence layer and the storefront validate
 * exactly the same document (logos, typography, palette, imagery, density,
 * messaging, editorial content, navigation and sections).
 */
export const storefrontBrandSchema = storefrontBrandConfigSchema;

type Row = { config_id: string; revision: number; status: string; config: unknown; created_at: Date };
const present = (row: Row) => ({ id: row.config_id, revision: row.revision, status: row.status, config: storefrontBrandSchema.parse(row.config), createdAt: row.created_at.toISOString() });

/**
 * The published configuration of a store. Drafts are never returned: only the
 * active revision can reach a public storefront.
 */
export async function readPublishedStorefront(pool: Pool, storeId: string) {
  return scopedStoreTransaction(pool, storeId, async client => {
    const row = (await client.query<Row>("SELECT config_id,revision,status,config,created_at FROM storefront_configs WHERE store_id=$1 AND market='brand' AND status='active' ORDER BY revision DESC LIMIT 1", [storeId])).rows[0];
    const parsed = row && storefrontBrandSchema.safeParse(row.config);
    return parsed && parsed.success ? parsed.data : null;
  });
}

/**
 * One revision of the storefront configuration, including unpublished drafts.
 * The merchant identity and the permission check keep drafts inside the
 * merchant boundary; the public storefront never reads them.
 */
export async function readStorefrontRevision(pool: Pool, principal: MerchantPrincipal, revision: number) {
  requirePermission(principal, principal.storeId, 'settings:read');
  z.number().int().positive().parse(revision);
  return scopedStoreTransaction(pool, principal.storeId, async client => {
    const row = (await client.query<Row>(
      "SELECT config_id,revision,status,config,created_at FROM storefront_configs WHERE store_id=$1 AND market='brand' AND revision=$2 LIMIT 1",
      [principal.storeId, revision],
    )).rows[0];
    if (!row) throw new MerchantAccessError('NOT_FOUND');
    return present(row);
  });
}

export async function listStorefrontRevisions(pool: Pool, principal: MerchantPrincipal) {
  requirePermission(principal, principal.storeId, 'settings:read');
  return scopedStoreTransaction(pool, principal.storeId, async client => {
    const rows = await client.query<Row>("SELECT config_id,revision,status,config,created_at FROM storefront_configs WHERE store_id=$1 AND market='brand' ORDER BY revision DESC LIMIT 50", [principal.storeId]);
    return { revisions: rows.rows.filter(row => storefrontBrandSchema.safeParse(row.config).success).map(present) };
  });
}

export async function saveStorefrontDraft(pool: Pool, principal: MerchantPrincipal, raw: unknown) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const config = storefrontBrandSchema.parse(raw);
  return scopedStoreTransaction(pool, principal.storeId, async client => {
    await client.query('SELECT 1 FROM stores WHERE store_id=$1 FOR UPDATE', [principal.storeId]);
    const row = (await client.query<Row>(`INSERT INTO storefront_configs(store_id,market,revision,status,config)
      SELECT $1,'brand',COALESCE(MAX(revision),0)+1,'draft',$2 FROM storefront_configs WHERE store_id=$1 AND market='brand'
      RETURNING config_id,revision,status,config,created_at`, [principal.storeId, JSON.stringify(config)])).rows[0]!;
    await merchantAudit(client, principal, 'storefront.draft.created', 'storefront_config', row.config_id, { revision: row.revision });
    return present(row);
  });
}

/** Publish a saved revision atomically; publishing an earlier revision is a rollback. */
export async function publishStorefrontRevision(pool: Pool, principal: MerchantPrincipal, revision: number) {
  requirePermission(principal, principal.storeId, 'settings:write');
  z.number().int().positive().parse(revision);
  return scopedStoreTransaction(pool, principal.storeId, async client => {
    await client.query('SELECT 1 FROM stores WHERE store_id=$1 FOR UPDATE', [principal.storeId]);
    const source = (await client.query<Row>("SELECT config_id,revision,status,config,created_at FROM storefront_configs WHERE store_id=$1 AND market='brand' AND revision=$2 LIMIT 1", [principal.storeId, revision])).rows[0];
    if (!source) throw new MerchantAccessError('NOT_FOUND');
    const config = storefrontBrandSchema.parse(source.config);
    await client.query("UPDATE storefront_configs SET status='archived' WHERE store_id=$1 AND market='brand' AND status='active'", [principal.storeId]);
    const row = (await client.query<Row>(`INSERT INTO storefront_configs(store_id,market,revision,status,config)
      SELECT $1,'brand',COALESCE(MAX(revision),0)+1,'active',$2 FROM storefront_configs WHERE store_id=$1 AND market='brand'
      RETURNING config_id,revision,status,config,created_at`, [principal.storeId, JSON.stringify(config)])).rows[0]!;
    await merchantAudit(client, principal, 'storefront.published', 'storefront_config', row.config_id, { revision: row.revision, sourceRevision: revision });
    return present(row);
  });
}
