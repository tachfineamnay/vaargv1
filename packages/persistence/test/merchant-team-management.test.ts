import { beforeEach, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { setMerchantTeamStatus } from '../src/merchant/team.js';

const query = vi.hoisted(() => vi.fn());
vi.mock('../src/commerce/scope.js', () => ({
  scopedStoreTransaction: async (_pool: unknown, _storeId: string, action: (client: unknown) => unknown) => action({ query }),
}));
const storeId = '00000000-0000-4000-8000-000000000001';
const userId = '00000000-0000-4000-8000-000000000002';
const owner = { storeId, merchantUserId: '00000000-0000-4000-8000-000000000003', role: 'owner' as const };
const pool = {} as Pool;
beforeEach(() => query.mockReset());

it('revokes the membership and its sessions and records the change', async () => {
  query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 1 })
    .mockResolvedValueOnce({ rows: [{ role: 'support', status: 'active' }] }).mockResolvedValue({ rowCount: 1 });
  await expect(setMerchantTeamStatus(pool, owner, userId, { status: 'revoked' })).resolves.toEqual({ merchantUserId: userId, status: 'revoked' });
  expect(query.mock.calls[3]?.[1]).toEqual([storeId, userId, 'revoked']);
  expect(query.mock.calls[4]?.[0]).toContain('UPDATE merchant_sessions');
  expect(query.mock.calls[5]?.[1]).toContain('merchant.membership.status_changed');
});

it('prevents revoking an owner and refuses a stale or unprivileged actor', async () => {
  query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rows: [{ role: 'owner', status: 'active' }] });
  await expect(setMerchantTeamStatus(pool, owner, userId, { status: 'revoked' })).rejects.toThrow('OWNER_REVOCATION_NOT_ALLOWED');
  query.mockReset().mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rowCount: 0 });
  await expect(setMerchantTeamStatus(pool, owner, userId, { status: 'revoked' })).rejects.toThrow('FORBIDDEN');
  await expect(setMerchantTeamStatus(pool, { ...owner, role: 'support' }, userId, { status: 'revoked' })).rejects.toThrow('missing settings:write');
});
