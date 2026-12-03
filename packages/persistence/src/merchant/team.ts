import type { Pool } from 'pg';
import { z } from 'zod';
import { merchantTeamResponseSchema, type MerchantRole } from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { MerchantAccessError, can, merchantAudit, requirePermission, type MerchantPrincipal } from './access.js';

/** Active store members (no emails): for case assignment and the settings view. */
export async function listMerchantTeam(pool: Pool, principal: MerchantPrincipal, storeId: string) {
  if (principal.storeId !== storeId) throw new MerchantAccessError('CROSS_STORE');
  if (!can(principal, 'settings:read') && !can(principal, 'support:assign')) throw new MerchantAccessError('FORBIDDEN');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rows = await client.query<{ merchant_user_id: string; display_name: string | null; role: MerchantRole }>(
      `SELECT u.merchant_user_id, u.display_name, m.role FROM merchant_users u
       JOIN store_memberships m ON m.store_id = u.store_id AND m.merchant_user_id = u.merchant_user_id
       WHERE u.store_id = $1 AND u.status = 'active' AND m.status = 'active' ORDER BY m.role, u.display_name NULLS LAST LIMIT 200`,
      [storeId],
    );
    return merchantTeamResponseSchema.parse({
      members: rows.rows.map((r) => ({ merchantUserId: r.merchant_user_id, displayName: r.display_name, role: r.role })),
    });
  });
}

/** Team administration is kept separate from the support-assignment list. */
export async function manageMerchantTeam(pool: Pool, principal: MerchantPrincipal) {
  requirePermission(principal, principal.storeId, 'settings:write');
  return scopedStoreTransaction(pool, principal.storeId, async client => {
    const rows = await client.query<{ merchant_user_id: string; display_name: string | null; role: MerchantRole; status: 'active' | 'revoked' }>(
      `SELECT u.merchant_user_id, u.display_name, m.role, m.status FROM merchant_users u
       JOIN store_memberships m ON m.store_id=u.store_id AND m.merchant_user_id=u.merchant_user_id
       WHERE u.store_id=$1 AND u.status='active' ORDER BY u.display_name NULLS LAST, u.merchant_user_id LIMIT 200`, [principal.storeId]);
    return { members: rows.rows.map(r => ({ merchantUserId: r.merchant_user_id, displayName: r.display_name, role: r.role, status: r.status })) };
  });
}

export async function setMerchantTeamStatus(pool: Pool, principal: MerchantPrincipal, memberId: string, raw: unknown) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const userId = z.uuid().parse(memberId);
  const { status } = z.strictObject({ status: z.enum(['active', 'revoked']) }).parse(raw);
  return scopedStoreTransaction(pool, principal.storeId, async client => {
    // Serialize administrative changes and re-check the acting owner within the lock.
    await client.query('SELECT 1 FROM stores WHERE store_id=$1 FOR UPDATE', [principal.storeId]);
    const actor = await client.query(`SELECT 1 FROM store_memberships m JOIN merchant_users u USING (store_id,merchant_user_id)
      WHERE m.store_id=$1 AND m.merchant_user_id=$2 AND m.role='owner' AND m.status='active' AND u.status='active'`, [principal.storeId, principal.merchantUserId]);
    if (!actor.rowCount) throw new MerchantAccessError('FORBIDDEN');
    const target = (await client.query<{ role: MerchantRole; status: 'active' | 'revoked' }>(
      `SELECT m.role, m.status FROM store_memberships m JOIN merchant_users u USING (store_id,merchant_user_id)
       WHERE m.store_id=$1 AND m.merchant_user_id=$2 AND u.status='active' FOR UPDATE OF m`, [principal.storeId, userId])).rows[0];
    if (!target) throw new MerchantAccessError('NOT_FOUND');
    if (target.role === 'owner' && status === 'revoked') throw new MerchantAccessError('FORBIDDEN', 'OWNER_REVOCATION_NOT_ALLOWED');
    if (target.status !== status) {
      await client.query('UPDATE store_memberships SET status=$3, updated_at=now() WHERE store_id=$1 AND merchant_user_id=$2', [principal.storeId, userId, status]);
      if (status === 'revoked') await client.query("UPDATE merchant_sessions SET status='revoked' WHERE store_id=$1 AND merchant_user_id=$2 AND status='active'", [principal.storeId, userId]);
      await merchantAudit(client, principal, 'merchant.membership.status_changed', 'merchant_user', userId, { status });
    }
    return { merchantUserId: userId, status };
  });
}
