import type { Pool } from 'pg';
import { merchantTeamResponseSchema, type MerchantRole } from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { MerchantAccessError, can, type MerchantPrincipal } from './access.js';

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
