import { HttpException, Inject, Injectable } from '@nestjs/common';
import {
  abuseBucketKey,
  abuseLimitPolicySchema,
  abusePurposeSchema,
  type AbuseLimitPolicy,
  type AbusePurpose,
} from '@vaarg/shared';
import {
  assertEnforcementAvailable,
  admitAbuseOperation,
} from '@vaarg/persistence';
import { DatabaseClient } from './database-client.js';
import { ValkeyClient } from './valkey-client.js';

/**
 * FL07-FIX — distributed abuse protection enforcement.
 *
 * Every sensitive/paid execution path calls `enforce()` BEFORE performing
 * the operation. Enforcement uses the Valkey fixed-window counter as the
 * fast path and the PostgreSQL `abuse_limit_events` durable ledger as the
 * fallback authority. Both a per-identity limit and a store-wide aggregate
 * limit are enforced; the aggregate bucket is fixed (not per-identity) so
 * rotating identities cannot bypass it.
 *
 * Fail-closed: if BOTH Valkey and PostgreSQL are unavailable, sensitive
 * and paid operations refuse to proceed.
 */

/** Atomic fixed-window INCR + EXPIRE; returns the new count. */
const WINDOW_INCR_SCRIPT = `
local counts = {}
for i, key in ipairs(KEYS) do
  local n = redis.call('INCR', key)
  if n == 1 then redis.call('EXPIRE', key, ARGV[i]) end
  counts[i] = n
end
return counts
`;

const DEFAULT_ABUSE_LIMIT_POLICY: AbuseLimitPolicy = abuseLimitPolicySchema.parse({
  merchant_login: {
    identity: { maxEvents: 5, windowSeconds: 300 },
    aggregate: { maxEvents: 30, windowSeconds: 300 },
  },
  anonymous_session: {
    aggregate: { maxEvents: 60, windowSeconds: 300 },
  },
  conversation_create: {
    identity: { maxEvents: 10, windowSeconds: 300 },
    aggregate: { maxEvents: 120, windowSeconds: 300 },
  },
  run_create: {
    identity: { maxEvents: 5, windowSeconds: 600 },
    aggregate: { maxEvents: 30, windowSeconds: 600 },
  },
  public_retrieval: {
    identity: { maxEvents: 30, windowSeconds: 60 },
    aggregate: { maxEvents: 300, windowSeconds: 60 },
  },
});

@Injectable()
export class AbuseLimitService {
  private readonly policy: AbuseLimitPolicy;

  constructor(
    @Inject(DatabaseClient) private readonly database: DatabaseClient,
    @Inject(ValkeyClient) private readonly valkey: ValkeyClient,
  ) {
    this.policy = DEFAULT_ABUSE_LIMIT_POLICY;
  }

  /**
   * Enforce abuse limits for one operation. Throws 429 when either the
   * identity or aggregate cap is exceeded, and fails closed (503) when
   * enforcement is entirely unavailable.
   */
  async enforce(
    storeId: string,
    purpose: AbusePurpose,
    identityKey: string | null,
  ): Promise<void> {
    const parsedPurpose = abusePurposeSchema.parse(purpose);
    const policy = this.policy[parsedPurpose]!;

    const aggregate = {
      key: abuseBucketKey({ storeId, purpose: parsedPurpose, scope: 'aggregate' }),
      limit: policy.aggregate.maxEvents,
      windowSeconds: policy.aggregate.windowSeconds,
    };
    const identity = policy.identity ? {
      key: abuseBucketKey({ storeId, purpose: parsedPurpose, scope: 'identity', identityKey }),
      limit: policy.identity.maxEvents,
      windowSeconds: policy.identity.windowSeconds,
    } : undefined;
    const buckets = identity ? [aggregate, identity] : [aggregate];
    let deniedByValkey = false;
    try {
      const reply = await this.valkey.getRateClient().eval(
        WINDOW_INCR_SCRIPT, buckets.length, ...buckets.map(({ key }) => key),
        ...buckets.map(({ windowSeconds }) => windowSeconds),
      );
      if (Array.isArray(reply) && reply.length === buckets.length &&
          reply.every((count) => Number.isSafeInteger(count) && count > 0)) {
        deniedByValkey = buckets.some(({ limit }, index) => Number(reply[index]) > limit);
      }
    } catch {
      // The durable transaction remains authoritative while Valkey is offline.
    }

    let admitted: boolean;
    try {
      admitted = await admitAbuseOperation(this.database.getPool(), {
        storeId, purpose: parsedPurpose, identity, aggregate, deniedByValkey,
      });
    } catch (error) {
      if (deniedByValkey) throw new HttpException('Too many requests', 429);
      assertEnforcementAvailable(false);
      throw error;
    }
    if (!admitted) throw new HttpException('Too many requests', 429);
  }
}
