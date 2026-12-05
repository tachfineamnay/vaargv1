import type { Pool } from 'pg';
import { z } from 'zod';
import { createArgon2Hash } from '../auth/passwords.js';
import { generateSessionToken, hashToken } from '../auth/merchant-auth.js';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { MerchantAccessError, merchantAudit, requirePermission, type MerchantPrincipal } from './access.js';

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const inviteSchema = z.strictObject({ email: z.string().trim().toLowerCase().pipe(z.email().max(320)), role: z.enum(['marketing', 'support']) });
const displayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) => [...value].every((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f;
    }),
    'Control characters are not allowed',
  );
const acceptSchema = z.strictObject({ token: tokenSchema, password: z.string().min(8).max(200), displayName: displayNameSchema });

export async function listMerchantInvitations(pool: Pool, principal: MerchantPrincipal) {
  requirePermission(principal, principal.storeId, 'settings:write');
  return scopedStoreTransaction(pool, principal.storeId, async client => {
    const result = await client.query<{ invitation_id: string; email: string; role: 'marketing' | 'support'; expires_at: Date }>(`SELECT invitation_id,email,role,expires_at FROM merchant_invitations
      WHERE store_id=$1 AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at>now() ORDER BY created_at DESC LIMIT 200`, [principal.storeId]);
    return { invitations: result.rows.map(row => ({ invitationId: row.invitation_id, email: row.email, role: row.role, expiresAt: row.expires_at.toISOString() })) };
  });
}

export async function revokeMerchantInvitation(pool: Pool, principal: MerchantPrincipal, rawId: string) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const id = z.uuid().parse(rawId);
  return scopedStoreTransaction(pool, principal.storeId, async client => {
    await client.query('SELECT 1 FROM stores WHERE store_id=$1 FOR UPDATE', [principal.storeId]);
    const owner = await client.query(`SELECT 1 FROM store_memberships m JOIN merchant_users u USING (store_id,merchant_user_id)
      WHERE m.store_id=$1 AND m.merchant_user_id=$2 AND m.role='owner' AND m.status='active' AND u.status='active'`, [principal.storeId, principal.merchantUserId]);
    if (!owner.rowCount) throw new MerchantAccessError('FORBIDDEN');
    const result = await client.query(`UPDATE merchant_invitations SET revoked_at=now() WHERE store_id=$1 AND invitation_id=$2 AND consumed_at IS NULL AND revoked_at IS NULL RETURNING invitation_id`, [principal.storeId, id]);
    if (!result.rowCount) throw new MerchantAccessError('NOT_FOUND');
    await merchantAudit(client, principal, 'merchant.invitation.revoked', 'merchant_invitation', id);
    return { status: 'revoked' as const };
  });
}

export async function createMerchantInvitation(pool: Pool, principal: MerchantPrincipal, raw: unknown) {
  requirePermission(principal, principal.storeId, 'settings:write');
  const input = inviteSchema.parse(raw);
  const token = generateSessionToken();
  return scopedStoreTransaction(pool, principal.storeId, async client => {
    await client.query('SELECT 1 FROM stores WHERE store_id=$1 FOR UPDATE', [principal.storeId]);
    const owner = await client.query(`SELECT 1 FROM store_memberships m JOIN merchant_users u USING (store_id,merchant_user_id)
      WHERE m.store_id=$1 AND m.merchant_user_id=$2 AND m.role='owner' AND m.status='active' AND u.status='active'`, [principal.storeId, principal.merchantUserId]);
    if (!owner.rowCount) throw new MerchantAccessError('FORBIDDEN');
    const existing = await client.query('SELECT 1 FROM merchant_users WHERE store_id=$1 AND lower(email)=$2', [principal.storeId, input.email]);
    if (existing.rowCount) throw new MerchantAccessError('CONFLICT');
    await client.query('UPDATE merchant_invitations SET revoked_at=now() WHERE store_id=$1 AND email=$2 AND consumed_at IS NULL AND revoked_at IS NULL', [principal.storeId, input.email]);
    const row = (await client.query<{ invitation_id: string; expires_at: Date }>(`INSERT INTO merchant_invitations(store_id,inviter_id,email,role,token_hash,expires_at)
      VALUES ($1,$2,$3,$4,$5,now()+interval '48 hours') RETURNING invitation_id,expires_at`, [principal.storeId, principal.merchantUserId, input.email, input.role, hashToken(token)])).rows[0]!;
    await merchantAudit(client, principal, 'merchant.invitation.created', 'merchant_invitation', row.invitation_id, { role: input.role });
    return { token, expiresAt: row.expires_at.toISOString() };
  });
}

export async function acceptMerchantInvitation(pool: Pool, storeId: string, raw: unknown) {
  const input = acceptSchema.parse(raw);
  const passwordHash = await createArgon2Hash(input.password);
  return scopedStoreTransaction(pool, storeId, async client => {
    await client.query('SELECT 1 FROM stores WHERE store_id=$1 AND status=\'active\' FOR UPDATE', [storeId]);
    const invite = (await client.query<{ invitation_id: string; email: string; role: 'marketing' | 'support' }>(`UPDATE merchant_invitations i SET consumed_at=now()
      WHERE i.store_id=$1 AND i.token_hash=$2 AND i.consumed_at IS NULL AND i.revoked_at IS NULL AND i.expires_at>now()
      AND EXISTS (SELECT 1 FROM stores s WHERE s.store_id=i.store_id AND s.status='active')
      AND EXISTS (SELECT 1 FROM merchant_users u JOIN store_memberships m USING (store_id,merchant_user_id)
        WHERE u.store_id=i.store_id AND u.merchant_user_id=i.inviter_id AND u.status='active' AND m.status='active' AND m.role='owner')
      RETURNING invitation_id,email,role`, [storeId, hashToken(input.token)])).rows[0];
    if (!invite) throw new MerchantAccessError('INVALID', 'INVALID_INVITATION');
    const created = await client.query<{ merchant_user_id: string }>(`INSERT INTO merchant_users(store_id,email,password_hash,display_name)
      VALUES ($1,$2,$3,$4) ON CONFLICT (store_id,email) DO NOTHING RETURNING merchant_user_id`, [storeId, invite.email, passwordHash, input.displayName]);
    const user = created.rows[0];
    if (!user) throw new MerchantAccessError('CONFLICT');
    await client.query('INSERT INTO store_memberships(store_id,merchant_user_id,role) VALUES ($1,$2,$3)', [storeId, user.merchant_user_id, invite.role]);
    await merchantAudit(client, { storeId, merchantUserId: user.merchant_user_id, role: invite.role }, 'merchant.invitation.accepted', 'merchant_invitation', invite.invitation_id);
    return { status: 'accepted' as const };
  });
}
