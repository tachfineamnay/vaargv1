import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AG_UI_PROTOCOL_VERSION,
  EventType,
  ROLE_DEFINITIONS,
  type AGUIEvent,
} from '@vaarg/shared';
import {
  ProviderPolicyRegistry,
  appendAgentRunStreamEvent,
  createConversationRecord,
  createMasterAgentRunRecord,
  listAgentRunStreamEvents,
  runMigrations,
  syncRoleDefinitionsAndProviderPolicies,
} from '../../src/index.js';

const DATABASE_URL = process.env.FL06_TEST_DATABASE_URL;
if (DATABASE_URL) {
  const parsed = new URL(DATABASE_URL);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) ||
    parsed.pathname !== '/vaarg_fl06_test') throw new Error('Dedicated local FL06 database required');
}

describe.skipIf(!DATABASE_URL)('FL07 PostgreSQL Integration — RLS Stream Events, Dedup & Resync', () => {
  let pool: Pool;
  let admin: Pool;
  const storeA = randomUUID();
  const storeB = randomUUID();
  const sessionA = randomUUID();
  const sessionB = randomUUID();

  beforeAll(async () => {
    await runMigrations(DATABASE_URL!);
    admin = new Pool({ connectionString: DATABASE_URL });
    const role = `fl07sse_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'synthetic-test-password-only'`);
    await admin.query(`GRANT vaarg_app TO ${role}`);
    const runtime = new URL(DATABASE_URL!);
    runtime.username = role;
    runtime.password = 'synthetic-test-password-only';
    pool = new Pool({ connectionString: runtime.toString() });
  });

  afterAll(async () => {
    await pool?.end();
    await admin?.end();
  });

  it('enforces idempotent sourceKey append, bounded retention resync flag, and cross-store RLS isolation on agent_run_events', async () => {
    await admin.query(
      `INSERT INTO stores (store_id, slug, name, status)
       VALUES ($1, $1::uuid::text, 'FL07 Store A', 'active'),
              ($2, $2::uuid::text, 'FL07 Store B', 'active')
       ON CONFLICT (store_id) DO NOTHING`,
      [storeA, storeB],
    );
    await admin.query(
      `INSERT INTO visitor_sessions (session_id, store_id, token_hash, status, context, expires_at)
       VALUES ($1, $2, $1::uuid::text, 'active', 'storefront', now() + interval '1 day'),
              ($3, $4, $3::uuid::text, 'active', 'storefront', now() + interval '1 day')
       ON CONFLICT (session_id) DO NOTHING`,
      [sessionA, storeA, sessionB, storeB],
    );

    const policies = ProviderPolicyRegistry.fromEnv({}).listPolicies();
    await syncRoleDefinitionsAndProviderPolicies(pool, storeA, policies);
    const conv = await createConversationRecord(pool, {
      storeId: storeA,
      sessionId: sessionA,
      contextVersion: 1,
    });
    const created = await createMasterAgentRunRecord(pool, {
      storeId: storeA,
      sessionId: sessionA,
      conversationId: conv.conversationId,
      triggerMessageId: null,
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      promptVersion: ROLE_DEFINITIONS.master.version,
      budgetPolicy: ROLE_DEFINITIONS.master.defaultBudgetPolicy,
      contextVersion: 1,
      correlationId: 'corr-pg-fl07',
      payloadForHash: { k: 1 },
    });

    const startedEvent = {
      type: EventType.RUN_STARTED,
      threadId: conv.conversationId,
      runId: created.run.runId,
      protocolVersion: AG_UI_PROTOCOL_VERSION,
      timestamp: Date.now(),
    } as unknown as AGUIEvent;

    const events = await Promise.all(Array.from({ length: 8 }, () => appendAgentRunStreamEvent(pool, {
      storeId: storeA,
      runId: created.run.runId,
      event: startedEvent,
      sourceKey: 'lifecycle:start',
    })));
    expect(events.map((event) => event.eventSeq)).toEqual(Array(8).fill(1));

    const listedA = await listAgentRunStreamEvents(pool, {
      storeId: storeA,
      sessionId: sessionA,
      runId: created.run.runId,
      afterSeq: 0,
    });
    expect(listedA.events).toHaveLength(1);
    expect(listedA.resyncRequired).toBe(false);

    // Cross-store session B cannot read Store A's run events
    await expect(
      listAgentRunStreamEvents(pool, {
        storeId: storeB,
        sessionId: sessionB,
        runId: created.run.runId,
        afterSeq: 0,
      }),
    ).rejects.toThrow();
    await admin.query("UPDATE visitor_sessions SET status='revoked' WHERE session_id=$1", [sessionA]);
    await expect(listAgentRunStreamEvents(pool, {
      storeId: storeA, sessionId: sessionA, runId: created.run.runId, afterSeq: 1,
    })).rejects.toThrow('revoked');
  });
});
