import type { Pool } from 'pg';
import { z } from 'zod';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { MerchantAccessError, merchantAudit, requirePermission, type MerchantPrincipal } from './access.js';

const nameSchema = z.string().trim().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/);
type StoreRow = { store_id: string; name: string; slug: string; status: 'active' | 'suspended' | 'archived' };

function view(row: StoreRow | undefined) {
  if (!row) throw new MerchantAccessError('NOT_FOUND');
  return { storeId: row.store_id, name: row.name, slug: row.slug, status: row.status };
}

export async function readMerchantStore(pool: Pool, principal: MerchantPrincipal) {
  requirePermission(principal, principal.storeId, 'settings:read');
  return scopedStoreTransaction(pool, principal.storeId, async client =>
    view((await client.query<StoreRow>('SELECT store_id, name, slug, status FROM stores WHERE store_id=$1', [principal.storeId])).rows[0]));
}

export async function updateMerchantStore(pool: Pool, principal: MerchantPrincipal, raw: unknown) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const { name } = z.strictObject({ name: nameSchema }).parse(raw);
  return scopedStoreTransaction(pool, principal.storeId, async client => {
    const store = view((await client.query<StoreRow>(
      'UPDATE stores SET name=$2, updated_at=now() WHERE store_id=$1 RETURNING store_id, name, slug, status',
      [principal.storeId, name],
    )).rows[0]);
    await merchantAudit(client, principal, 'store.profile.updated', 'store', principal.storeId);
    return store;
  });
}
