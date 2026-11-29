import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { VisitorSessionCache, visitorSessionCacheKey } from '../src/sessions/visitor-session-cache.js';

const url = process.env.P02B_VALKEY_TEST_URL;
if (url) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || parsed.pathname !== '/15') throw new Error('Dedicated local Valkey test DB required');
}
(url ? describe : describe.skip)('visitor session cache with real Valkey', () => {
  const redis = new Redis(url ?? 'redis://127.0.0.1:1/15', { lazyConnect: true, maxRetriesPerRequest: 0 });
  const store = randomUUID();
  const otherStore = randomUUID();
  const hash = randomBytes(32).toString('hex');
  const cache = new VisitorSessionCache(redis);
  afterAll(async () => { await cache.del(store, hash); await redis.quit(); });
  it('isolates stores, bounds expiry and invalidates the exact session', async () => {
    const session = { sessionId: randomUUID(), storeId: store, customerId: null, status: 'active', context: 'default', expiresAt: new Date(Date.now() + 60_000), createdAt: new Date() };
    await cache.set(store, hash, session);
    expect((await cache.get(store, hash))?.sessionId).toBe(session.sessionId);
    expect(await cache.get(otherStore, hash)).toBeNull();
    const ttl = await redis.ttl(visitorSessionCacheKey(store, hash));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    await cache.del(store, hash);
    expect(await cache.get(store, hash)).toBeNull();
  });
});
