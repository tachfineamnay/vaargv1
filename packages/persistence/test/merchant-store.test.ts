import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { readMerchantStore, updateMerchantStore } from '../src/merchant/store.js';

const query = vi.hoisted(() => vi.fn());
vi.mock('../src/commerce/scope.js', () => ({
  scopedStoreTransaction: async (_pool: unknown, _storeId: string, action: (client: unknown) => unknown) => action({ query }),
}));

const storeId = '00000000-0000-4000-8000-000000000001';
const owner = { storeId, merchantUserId: '00000000-0000-4000-8000-000000000002', role: 'owner' as const };
const pool = {} as Pool;

beforeEach(() => {
  query.mockReset();
  query.mockResolvedValue({ rows: [{ store_id: storeId, name: 'New name', slug: 'shop', status: 'active' }] });
});

describe('merchant store profile', () => {
  it('reads and updates the authenticated store and records an audit event', async () => {
    expect(await readMerchantStore(pool, owner)).toEqual({ storeId, name: 'New name', slug: 'shop', status: 'active' });
    expect(await updateMerchantStore(pool, owner, { name: '  New name  ' })).toMatchObject({ storeId, name: 'New name' });
    expect(query.mock.calls[1]?.[1]).toEqual([storeId, 'New name']);
    expect(query.mock.calls[2]?.[1]).toContain('store.profile.updated');
  });

  it('rejects invalid input and roles without settings access before querying', async () => {
    await expect(updateMerchantStore(pool, owner, { name: '  ' })).rejects.toThrow();
    await expect(updateMerchantStore(pool, owner, { name: 'Name\nInjected' })).rejects.toThrow();
    await expect(updateMerchantStore(pool, { ...owner, role: 'support' }, { name: 'Valid' })).rejects.toThrow('missing settings:write');
    expect(query).not.toHaveBeenCalled();
  });
});
