/** FL07-FIX real PostgreSQL gates for FIX01/FIX04/FIX05/FIX07 invariants.
 * Requires a dedicated, local migrated test DB (`FL06_TEST_DATABASE_URL`);
 * absent runtime is NOT_RUN, never substituted with mocked SQL. */
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ROLE_DEFINITIONS, adaptiveCompositionSchema } from '@vaarg/shared';
import { runMigrations } from '../../src/db/migrate.js';
import {
  ProviderPolicyRegistry,
  checkProviderAdmission,
  claimProviderAdmission,
  releaseProviderAdmission,
  admitAbuseOperation,
  importCatalogPage,
  startCatalogSweep,
  markWorkflowLifecycleStatus,
  type CommercePort,
  ingestInteractionEvents,
  loadExperienceContext,
  publishExperienceRevision,
  createProviderAdmissionAllocation,
  createConversationRecord,
  createSearchPort,
  GeminiEmbeddingAdapter,
  createMasterAgentRunRecord,
  getAnonymousConsentState,
  publishActionProposalAtomic,
  recordAnonymousConsent,
  reserveModelCallBudget,
  syncRoleDefinitionsAndProviderPolicies,
} from '../../src/index.js';

const url = process.env.FL06_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) ||
    parsed.pathname !== '/vaarg_fl06_test'
  ) {
    throw new Error('Dedicated local FL06 test database (/vaarg_fl06_test) required');
  }
}

(url ? describe : describe.skip)(
  'FL07-FIX real PostgreSQL: atomic publication, provider-call identity, admission, anonymous consent',
  () => {
    let admin: Pool;
    let app: Pool;
    const role = `fl07fix_${randomUUID().replaceAll('-', '')}`;
    const storeA = randomUUID();
    const sessionA = randomUUID();

    beforeAll(async () => {
      await runMigrations(url!);
      admin = new Pool({ connectionString: url });
      await admin.query(
        `CREATE ROLE ${role} LOGIN INHERIT PASSWORD 'synthetic-test-password-only' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
      );
      await admin.query(`GRANT vaarg_app TO ${role}`);
      const runtime = new URL(url!);
      runtime.username = role;
      runtime.password = 'synthetic-test-password-only';
      app = new Pool({ connectionString: runtime.toString() });
      await admin.query(
        `INSERT INTO stores (store_id, slug, name, status)
         VALUES ($1, $2, 'FL07-FIX Store A', 'active')
         ON CONFLICT (store_id) DO NOTHING`,
        [storeA, `fix-${storeA.slice(0, 8)}`],
      );
      await admin.query(
        `INSERT INTO visitor_sessions (session_id, store_id, token_hash, status, context, expires_at)
         VALUES ($1, $2, $1::uuid::text, 'active', 'storefront', now() + interval '1 day')
         ON CONFLICT (session_id) DO NOTHING`,
        [sessionA, storeA],
      );
      const policies = ProviderPolicyRegistry.fromEnv({
        GEMINI_API_KEY: 'synthetic-gemini-api-key-valid',
      }).listPolicies();
      await syncRoleDefinitionsAndProviderPolicies(app, storeA, policies);
    });

    afterAll(async () => {
      await app?.end();
      await admin?.end();
    });

    describe('FIX01 — atomic proposal publication', () => {
      it('replays identical idempotency key and conflicts on a differing payload', async () => {
        const conv = await createConversationRecord(app, {
          storeId: storeA,
          sessionId: sessionA,
          contextVersion: 1,
        });
        const created = await createMasterAgentRunRecord(app, {
          storeId: storeA,
          sessionId: sessionA,
          conversationId: conv.conversationId,
          triggerMessageId: null,
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          promptVersion: ROLE_DEFINITIONS.master.version,
          budgetPolicy: ROLE_DEFINITIONS.master.defaultBudgetPolicy,
          contextVersion: 1,
          correlationId: 'corr-fl07fix-pub',
          payloadForHash: { k: 1 },
        });
        const proposalId = randomUUID();
        const composition = adaptiveCompositionSchema.parse({
          sessionId: sessionA, contextVersion: 1, experienceRevision: 0,
          mode: 'ssr', adaptationReason: 'initial', freshness: new Date().toISOString(),
          sections: [{ id: 'products', component: 'ProductGrid', title: 'Products', products: [] }],
        });
        await admin.query(
          `UPDATE agent_runs SET status='completed', completed_at=now() WHERE store_id=$1 AND run_id=$2`,
          [storeA, created.run.runId],
        );
        await admin.query(
          `INSERT INTO experience_revisions (store_id,session_id,state,context_version,experience_revision,expires_at)
           VALUES ($1,$2,'{}',1,0,now()+interval '1 day')`,
          [storeA, sessionA],
        );
        await admin.query(
          `INSERT INTO action_proposals (store_id,proposal_id,run_id,conversation_id,session_id,
            proposed_by_role,proposal_type,status,context_version,payload,correlation_id,expires_at)
           VALUES ($1,$2,$3,$4,$5,'master','experience_composition','pending_confirmation',
             1,$6,'corr-test',now()+interval '1 day')`,
          [storeA, proposalId, created.run.runId, conv.conversationId, sessionA, JSON.stringify(composition)],
        );
        const request = {
          storeId: storeA, sessionId: sessionA, runId: created.run.runId,
          proposalId, expectedContextVersion: 1, idempotencyKey: 'fl07fix-pub-key-1',
        };
        const parallel = await Promise.all(Array.from({ length: 8 }, () =>
          publishActionProposalAtomic(app, request)));
        expect(parallel.filter((outcome) => !outcome.replayed)).toHaveLength(1);
        expect(parallel.every((outcome) => outcome.experienceRevision === 1)).toBe(true);
        await expect(publishActionProposalAtomic(app, { ...request, expectedContextVersion: 2 }))
          .rejects.toThrow('IDEMPOTENCY_KEY_CONFLICT');
        const events = await admin.query(
          `SELECT event_seq, event_id FROM agent_run_events WHERE store_id=$1 AND run_id=$2`,
          [storeA, request.runId],
        );
        expect(events.rows).toEqual([{ event_seq: '1', event_id: `${request.runId}:1` }]);
      });
    });

    describe('FIX04 — stable provider-call identity', () => {
      it('commits a terminal budget-exceeded state and surfaces it after commit', async () => {
        const conv = await createConversationRecord(app, { storeId: storeA, sessionId: sessionA, contextVersion: 1 });
        const created = await createMasterAgentRunRecord(app, {
          storeId: storeA, sessionId: sessionA, conversationId: conv.conversationId,
          triggerMessageId: null, provider: 'gemini', model: 'gemini-2.5-flash',
          promptVersion: ROLE_DEFINITIONS.master.version, budgetPolicy: ROLE_DEFINITIONS.master.defaultBudgetPolicy,
          contextVersion: 1, correlationId: 'corr-fl07fix-budget', payloadForHash: { budget: true },
        });
        const runId = created.run.runId;

        let thrown: unknown = null;
        await reserveModelCallBudget(app, {
          storeId: storeA,
          rootRunId: runId,
          runId,
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          reservedTokens: 10_000,
          reservedCostUsd: 100,
        }).catch((err: unknown) => {
          thrown = err;
        });
        expect(thrown).not.toBeNull();
        const { rows } = await admin.query<{ status: string }>(
          `SELECT status FROM agent_runs WHERE store_id=$1 AND run_id=$2`,
          [storeA, runId],
        );
        expect(rows[0]!.status).toBe('budget_exceeded');
      });
    });

    describe('FIX05 — provider admission ledger', () => {
      it('fails closed without an allocation and admits with a valid one', async () => {
        const denied = await checkProviderAdmission(app, {
          storeId: storeA,
          purpose: 'query_embedding',
          provider: 'gemini',
          model: 'text-embedding-004',
          scopeKey: `${storeA}:en:en`,
        });
        expect(denied.admitted).toBe(false);
        expect(denied.reason).toBe('NO_ADMISSION_ALLOCATION');

        const allocation = await createProviderAdmissionAllocation(app, {
          storeId: storeA,
          purpose: 'query_embedding',
          provider: 'gemini',
          model: 'text-embedding-004',
          scopeKey: `${storeA}:en:en`,
          maxRequests: 10,
          maxCostUsd: 1,
          expiresAt: new Date(Date.now() + 3600_000),
          authorized: true,
        });
        const admitted = await checkProviderAdmission(app, {
          storeId: storeA,
          purpose: 'query_embedding',
          provider: 'gemini',
          model: 'text-embedding-004',
          scopeKey: `${storeA}:en:en`,
        });
        expect(admitted.admitted).toBe(true);
        expect(admitted.allocationId).toBe(allocation.allocationId);
      });
    });

    it('holds cost globally and per store before transport, and reconciles an unknown call once', async () => {
      const params = {
        storeId: storeA, provider: 'gemini' as const, model: 'explicit-test-model',
        purpose: 'query_embedding', scopeKey: 'fl07-metered',
      };
      await admin.query(`INSERT INTO provider_global_budget (max_cost_usd,max_concurrent,expires_at)
        VALUES (0.01,10,now()+interval '1 day') ON CONFLICT (singleton) DO UPDATE SET
          max_cost_usd=EXCLUDED.max_cost_usd,expires_at=EXCLUDED.expires_at,active_requests=0,
          used_cost_usd=0,reserved_cost_usd=0`);
      const limits = { maxRequests: 20, maxConcurrent: 10, maxCostUsd: 0.02,
        expiresAt: new Date(Date.now() + 600_000), authorized: true };
      await createProviderAdmissionAllocation(app, { ...params, ...limits });
      await createProviderAdmissionAllocation(app, { ...params, ...limits, purpose: 'store_total', scopeKey: '*' });
      const calls = Array.from({ length: 8 }, () => ({
        ...params, providerCallId: randomUUID(), reservedCostUsd: 0.006, timeoutMs: 1000,
      }));
      const admitted = await Promise.all(calls.map((call) => claimProviderAdmission(app, call)));
      const winner = calls[admitted.indexOf(true)]!;
      expect(admitted.filter(Boolean)).toHaveLength(1);
      const settlement = { storeId: storeA, providerCallId: winner.providerCallId, measuredCostUsd: null };
      await Promise.all([releaseProviderAdmission(app, settlement), releaseProviderAdmission(app, settlement)]);
      expect(await claimProviderAdmission(app, { ...winner, providerCallId: randomUUID() })).toBe(false);
      const usage = await admin.query(`SELECT usage_status,measured_cost_usd FROM provider_call_reservations
        WHERE store_id=$1 AND provider_call_id=$2`, [storeA, winner.providerCallId]);
      expect(usage.rows).toEqual([{ usage_status: 'UNKNOWN', measured_cost_usd: null }]);
      expect((await admin.query('SELECT used_cost_usd,active_requests FROM provider_global_budget')).rows)
        .toEqual([{ used_cost_usd: '0.006000', active_requests: 0 }]);
    });

    it('uses lexical retrieval when the real admission ledger denies a configured adapter', async () => {
      await admin.query(`INSERT INTO catalog_imports (store_id,country,language,generation,phase,completed_at)
        VALUES ($1,'DE','DE',$2,'complete',now())`, [storeA, randomUUID()]);
      let attemptedTransport = false;
      const embedding = new GeminiEmbeddingAdapter({
        apiKey: 'synthetic-key', model: 'unallocated-model', modelVersion: 'test',
        dimension: 768, batchSize: 2, timeoutMs: 1000, maxRetries: 0,
        maxCostPerRequestUsd: 0.001, maxRequestBytes: 1024,
      }, {
        admit: (params) => claimProviderAdmission(app, params),
        settle: (params) => releaseProviderAdmission(app, params),
        fetchImpl: async () => { attemptedTransport = true; throw new Error('Provider transport must never be reached'); },
      });
      const search = createSearchPort({ pool: app, embedding });
      const result = await search.hybridSearch({
        scope: { storeId: storeA, country: 'DE', language: 'DE' }, mode: 'hybrid', q: 'silver',
      });
      expect(attemptedTransport).toBe(false);
      expect(result.status).toBe('DEGRADED_LEXICAL');
      expect(result.provenance.channels).toEqual(['fts', 'trigram']);
    });

    it('atomically serializes identity and aggregate admission under rotating identities', async () => {
      const aggregate = { key: `${storeA}:aggregate`, limit: 4, windowSeconds: 60 };
      const decisions = await Promise.all(Array.from({ length: 16 }, (_, index) => admitAbuseOperation(app, {
        storeId: storeA, purpose: 'run_create', aggregate, deniedByValkey: false,
        identity: { ...aggregate, key: `${storeA}:identity:${index}` },
      })));
      expect(decisions.filter(Boolean)).toHaveLength(4);
      const rows = await admin.query(`SELECT outcome,count(*)::int AS count FROM abuse_limit_events
        WHERE store_id=$1 AND bucket_key=$2 GROUP BY outcome ORDER BY outcome`, [storeA, aggregate.key]);
      expect(rows.rows).toEqual([{ outcome: 'allowed', count: 4 }, { outcome: 'denied', count: 12 }]);
    });

    it('keeps a delayed catalog continuation from claiming the newer generation', async () => {
      const scope = { storeId: storeA, country: 'FR', language: 'FR' };
      const first = await startCatalogSweep(app, scope);
      await admin.query(`UPDATE catalog_imports SET phase='complete', completed_at=now()
        WHERE store_id=$1 AND country='FR' AND language='FR'`, [storeA]);
      expect(await startCatalogSweep(app, scope)).not.toBe(first);
      const commerce = { products: () => { throw new Error('Unexpected provider call'); } } as unknown as CommercePort;
      await expect(importCatalogPage(app, commerce, scope, undefined, randomUUID(), first))
        .rejects.toThrow('CATALOG_GENERATION_MISMATCH');
    });

    it('persists authorization_expired on the correlated root workflow', async () => {
      const id = randomUUID();
      await admin.query(`INSERT INTO workflow_executions (store_id,execution_id,workflow_name,idempotency_key,
        correlation_id,status,payload_hash) VALUES ($1,$2,'vaarg.catalog.sync','catalog-root','corr-root',
          'continuation_required',repeat('a',64))`, [storeA, id]);
      const recorded = await markWorkflowLifecycleStatus(app, {
        storeId: storeA, catalogRoot: { idempotencyKey: 'catalog-root', correlationId: 'corr-root' },
        status: 'authorization_expired',
      });
      expect(recorded?.status).toBe('authorization_expired');
      expect(recorded?.completedAt).not.toBeNull();
    });

    describe('FIX07 — anonymous session consent', () => {
      it('authorizes anonymous event reduction, clears it on withdrawal and never revives older grants', async () => {
        const scope = { storeId: storeA, country: 'FR', language: 'FR', currency: 'EUR' };
        const session = { sessionId: sessionA, status: 'active' as const, customerId: null };
        const base = { storeId: storeA, sessionId: sessionA, purpose: 'personalization' as const,
          source: 'user_action' as const };
        const expiresAt = new Date(Date.now() + 60_000);
        await recordAnonymousConsent(app, { ...base, granted: true, expiresAt });
        const viewed = await ingestInteractionEvents(app, scope, session, [{
          eventId: randomUUID(), type: 'product_viewed', productRef: 'gid://shopify/Product/1',
        }], { personalizationGranted: false });
        expect(viewed.accepted).toBe(1);
        expect(viewed.context.recentlyViewed).toHaveLength(1);
        await recordAnonymousConsent(app, { ...base, granted: false, expiresAt: new Date(Date.now() - 1000) });
        expect((await getAnonymousConsentState(app, base)).personalization).toBeNull();
        const cleared = await loadExperienceContext(app, scope, session);
        expect(cleared.recentlyViewed).toEqual([]);
        expect(await publishExperienceRevision(app, scope, sessionA, cleared.contextVersion, true)).toBeNull();
        expect(cleared.contextVersion).toBeGreaterThan(viewed.contextVersion);
        expect((await admin.query('SELECT count(*)::int AS count FROM intent_signals WHERE store_id=$1 AND session_id=$2',
          [storeA, sessionA])).rows).toEqual([{ count: 0 }]);
      });

      it('records grants and tombstones personalization withdrawal atomically', async () => {
        const before = await getAnonymousConsentState(app, { storeId: storeA, sessionId: sessionA });
        expect(before.personalization).toBeNull();

        await recordAnonymousConsent(app, {
          storeId: storeA,
          sessionId: sessionA,
          purpose: 'personalization',
          granted: true,
          source: 'user_action',
          expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        });
        const granted = await getAnonymousConsentState(app, { storeId: storeA, sessionId: sessionA });
        expect(granted.personalization).toBe(true);

        await recordAnonymousConsent(app, {
          storeId: storeA,
          sessionId: sessionA,
          purpose: 'personalization',
          granted: false,
          source: 'user_action',
          expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        });
        const withdrawn = await getAnonymousConsentState(app, { storeId: storeA, sessionId: sessionA });
        expect(withdrawn.personalization).toBe(false);
      });
    });
  },
);
