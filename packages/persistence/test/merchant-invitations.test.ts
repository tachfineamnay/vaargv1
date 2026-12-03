import { beforeEach, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { acceptMerchantInvitation, createMerchantInvitation, revokeMerchantInvitation } from '../src/merchant/invitations.js';

const query = vi.hoisted(() => vi.fn());
vi.mock('../src/commerce/scope.js', () => ({ scopedStoreTransaction: async (_pool: unknown, _storeId: string, run: (client: unknown) => unknown) => run({ query }) }));
vi.mock('../src/auth/passwords.js', () => ({ createArgon2Hash: async () => 'argon2-hash' }));
const storeId = '00000000-0000-4000-8000-000000000001';
const owner = { storeId, merchantUserId: '00000000-0000-4000-8000-000000000002', role: 'owner' as const };
const pool = {} as Pool;
beforeEach(() => query.mockReset());

it('creates a store-scoped one-time invitation without storing its token', async () => {
  query.mockResolvedValueOnce({ rowCount: 1, rows: [{}] }).mockResolvedValueOnce({ rowCount: 1, rows: [{}] })
    .mockResolvedValueOnce({ rowCount: 0, rows: [] }).mockResolvedValueOnce({ rowCount: 0, rows: [] })
    .mockResolvedValueOnce({ rows: [{ invitation_id: owner.merchantUserId, expires_at: new Date('2030-01-01') }] })
    .mockResolvedValueOnce({ rowCount: 1, rows: [] });
  const invitation = await createMerchantInvitation(pool, owner, { email: 'Member@example.com', role: 'support' });
  const args = query.mock.calls[4]![1] as unknown[];
  expect(args[2]).toBe('member@example.com');
  expect(args[4]).not.toBe(invitation.token);
  expect(String(args[4])).toHaveLength(64);
  await expect(createMerchantInvitation(pool, { ...owner, role: 'support' }, { email: 'a@example.com', role: 'support' })).rejects.toThrow();
});

it('rejects reused invitations and creates a membership only after claiming a valid token', async () => {
  const token = 'A'.repeat(43);
  query.mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [] });
  await expect(acceptMerchantInvitation(pool, storeId, { token, password: 'password123', displayName: 'Member' })).rejects.toThrow('INVALID_INVITATION');
  query.mockReset();
  query.mockResolvedValueOnce({ rows: [{}] }).mockResolvedValueOnce({ rows: [{ invitation_id: owner.merchantUserId, email: 'a@example.com', role: 'support' }] })
    .mockResolvedValueOnce({ rows: [{ merchant_user_id: owner.merchantUserId }] }).mockResolvedValueOnce({ rows: [] });
  await expect(acceptMerchantInvitation(pool, storeId, { token, password: 'password123', displayName: 'Member' })).resolves.toEqual({ status: 'accepted' });
  expect(query.mock.calls[3]![1]).toEqual([storeId, owner.merchantUserId, 'support']);
});

it('revokes only a pending invitation in the owner store', async () => {
  query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 1 })
    .mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 1 });
  await expect(revokeMerchantInvitation(pool, owner, owner.merchantUserId)).resolves.toEqual({ status: 'revoked' });
  expect(query.mock.calls[2]![1]).toEqual([storeId, owner.merchantUserId]);
});
