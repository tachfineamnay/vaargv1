import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { Pool } from 'pg';

const query = vi.hoisted(() => vi.fn());
vi.mock('../src/commerce/scope.js', () => ({
  scopedStoreTransaction: async (_pool: unknown, _storeId: string, fn: (client: unknown) => unknown) =>
    fn({ query, release: () => {} }),
}));

import { registerStoreOwner, resolveStorefrontByDomain } from '../src/commerce/../services/store-lifecycle.js';

beforeEach(() => {
  query.mockReset();
  query.mockImplementation(async (sql: string) => {
    if (sql.includes('INSERT INTO merchant_users')) return { rows: [{ merchant_user_id: 'merchant-user-1' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
});

describe('dynamic store lifecycle', () => {
  it('registers a store with its owner, marketplace and verified subdomain', async () => {
    const pool = {} as Pool;
    const result = await registerStoreOwner(pool, {
      email: 'owner@vaarg.test',
      password: 'correct horse battery staple',
      name: 'Atelier Test',
      slug: 'atelier-test',
      platformDomain: 'vaarg.app',
      defaultMarket: { country: 'FR', language: 'FR', currency: 'EUR' },
    });
    expect(result).toMatchObject({ slug: 'atelier-test', host: 'atelier-test.vaarg.app', email: 'owner@vaarg.test' });
    const statements = query.mock.calls.map((call) => String(call[0]));
    expect(statements.some((sql) => sql.includes('INSERT INTO stores'))).toBe(true);
    expect(statements.some((sql) => sql.includes('INSERT INTO merchant_users'))).toBe(true);
    expect(statements.some((sql) => sql.includes('INSERT INTO store_memberships'))).toBe(true);
    expect(statements.some((sql) => sql.includes('INSERT INTO store_onboarding_sessions'))).toBe(true);
    expect(statements.some((sql) => sql.includes('INSERT INTO store_domains'))).toBe(true);
    expect(statements.some((sql) => sql.includes('INSERT INTO store_markets'))).toBe(true);
  });

  it('rejects a malformed registration before touching the database', async () => {
    await expect(registerStoreOwner({} as Pool, { email: 'nope', password: 'x', name: '', slug: 'Bad Slug', platformDomain: 'vaarg.app' })).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });

  it('resolves a storefront host through the database resolver', async () => {
    const pool = {
      connect: async () => ({
        query: async () => ({ rows: [{ store_id: 'store-1', country: 'FR', language: 'FR', currency: 'EUR', status: 'active' }] }),
        release: () => {},
      }),
    } as unknown as Pool;
    expect(await resolveStorefrontByDomain(pool, 'atelier-test.vaarg.app')).toEqual({
      storeId: 'store-1',
      country: 'FR',
      language: 'FR',
      currency: 'EUR',
      status: 'active',
    });
  });
});
