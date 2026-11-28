import 'reflect-metadata';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkflowOrchestrationPort } from '@vaarg/shared';
import {
  declareCustomerMemory,
  grantCustomerPersonalization,
  hashToken,
  parseStorefrontBindings,
  runMigrations,
  withdrawCustomerPersonalization,
  type StorefrontBinding,
} from '@vaarg/persistence';

const auditMocks = vi.hoisted(() => ({
  beginToolInvocationAudit: vi.fn(async () => ({ kind: 'started', invocationId: '00000000-0000-4000-8000-0000000000aa' })),
  finalizeToolInvocationAudit: vi.fn(async () => undefined),
  recordDeniedToolInvocation: vi.fn(async () => undefined),
}));
// Only run-audit bookkeeping is stubbed (it needs agent_runs fixtures);
// identity, grounding, consent and memory paths hit real PostgreSQL.
vi.mock('@vaarg/persistence', async (original) => ({
  ...(await original<typeof import('@vaarg/persistence')>()),
  ...auditMocks,
}));

const { ToolBrokerService } = await import('../src/intelligence/tool-broker.service.js');
const { CustomerContextService } = await import('../src/customer/customer-context.service.js');
const { ShopifyWebhookController } = await import('../src/customer/shopify-webhook.controller.js');
const { WORKFLOW_ORCHESTRATION_PORT } = await import('../src/intelligence/intelligence.tokens.js');
const { CustomerAccountController } = await import('../src/customer/customer-account.controller.js');
const { CustomerAccountService } = await import('../src/customer/customer-account.service.js');

const url = process.env.FL09_TEST_DATABASE_URL;
if (url) {
  const parsed = new URL(url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/^\/vaarg_fl09_test(?:[0-9]+)?$/.test(parsed.pathname)) {
    throw new Error('A dedicated local FL09 database is required');
  }
}
const run = url ? describe : describe.skip;
const WEBHOOK_SECRET = 'synthetic-api-webhook-secret-01';

run('FL09 API: agent memory authorization (ToolBroker) and raw-body webhook receiver (real PostgreSQL)', () => {
  let admin: Pool;
  let app: Pool;
  const role = `fl09api_${randomUUID().replaceAll('-', '')}`;
  const storeId = randomUUID();
  let binding: StorefrontBinding;
  const submitted: unknown[] = [];
  const workflows = {
    submitWorkflow: vi.fn(async (name: string, input: unknown) => {
      submitted.push({ name, input });
      return { executionId: randomUUID() };
    }),
  } as unknown as WorkflowOrchestrationPort;

  async function session(customerId: string | null, accountStatus: 'ACTIVE' | 'REAUTH_REQUIRED' | null) {
    const r = await admin.query<{ session_id: string }>(
      `INSERT INTO visitor_sessions(store_id, token_hash, status, expires_at, customer_id) VALUES ($1,$2,'active',now()+interval '1 hour',$3) RETURNING session_id`,
      [storeId, hashToken(randomBytes(32).toString('base64url')), customerId],
    );
    const sessionId = r.rows[0]!.session_id;
    if (customerId && accountStatus) {
      await admin.query(
        `INSERT INTO customer_account_sessions (store_id, session_id, customer_id, issuer, subject, access_ciphertext, access_nonce, access_tag,
           id_token_ciphertext, id_token_nonce, id_token_tag, key_version, access_expires_at, status)
         VALUES ($1,$2,$3,'https://shopify.com/authentication/90000009',$4,$5,$6,$7,$5,$6,$7,'v1',now()+interval '1 hour',$8)`,
        [storeId, sessionId, customerId, `sub-${customerId}`, randomBytes(32), randomBytes(12), randomBytes(16), accountStatus],
      );
    }
    return sessionId;
  }

  async function customer(n: number) {
    const gid = `gid://shopify/Customer/${8000 + n}`;
    const c = await admin.query<{ customer_id: string }>(
      `INSERT INTO customers (store_id, external_id, status) VALUES ($1,$2,'active') RETURNING customer_id`, [storeId, gid],
    );
    const id = c.rows[0]!.customer_id;
    await admin.query(`INSERT INTO customer_profiles (store_id, customer_id, shopify_customer_gid) VALUES ($1,$2,$3)`, [storeId, id, gid]);
    return id;
  }

  async function conversation(sessionId: string, content: string) {
    const conversationId = randomUUID();
    const messageId = randomUUID();
    await admin.query(
      `INSERT INTO conversations (store_id, conversation_id, session_id, hermes_session_id, retention_expires_at) VALUES ($1,$2,$3,$4,now()+interval '1 day')`,
      [storeId, conversationId, sessionId, `hermes-${conversationId}`],
    );
    await admin.query(
      `INSERT INTO messages (store_id, message_id, conversation_id, session_id, sequence, role, content, context_version, correlation_id, retention_expires_at)
       VALUES ($1,$2,$3,$4,1,'user',$5,0,'corr-fl09',now()+interval '1 day')`,
      [storeId, messageId, conversationId, sessionId, content],
    );
    return { conversationId, messageId };
  }

  function broker(bindings: StorefrontBinding[] = [binding]) {
    const database = { getPool: () => app } as never;
    const valkey = { getClient: () => ({ get: async () => null, set: async () => 'OK', del: async () => 1, eval: async () => null }) } as never;
    const customers = new CustomerContextService(database, valkey, bindings, fetch);
    const experience = { capabilitiesForServerVerifiedSession: () => ({}) } as never;
    return new ToolBrokerService(database, bindings, experience, undefined, customers, workflows);
  }

  function invocation(over: Record<string, unknown>) {
    return {
      storeId, rootRunId: randomUUID(), runId: randomUUID(), conversationId: randomUUID(), sessionId: randomUUID(),
      customerId: null, role: 'memory', roleVerified: true, contextVersion: 0, correlationId: 'corr-fl09',
      capability: 'get_customer_context', rawArguments: {}, ...over,
    } as never;
  }

  beforeAll(async () => {
    if (!url) throw new Error('test URL required');
    await runMigrations(url);
    admin = new Pool({ connectionString: url });
    await admin.query(`CREATE ROLE ${role} LOGIN INHERIT PASSWORD 'synthetic_test_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await admin.query(`GRANT vaarg_app TO ${role}`);
    await admin.query('INSERT INTO stores(store_id, slug, name) VALUES ($1,$2,$3)', [storeId, `fl09api-${storeId}`, 'Synthetic API']);
    const appUrl = new URL(url);
    appUrl.username = role;
    appUrl.password = 'synthetic_test_password';
    app = new Pool({ connectionString: appUrl.toString(), max: 4 });
    [binding] = parseStorefrontBindings([{
      host: 'api.synthetic.test', storeId, country: 'FR', language: 'FR', currency: 'EUR',
      shopifyDomain: 'synthetic-api-90000009.myshopify.com', tokenEnv: 'SHOPIFY_SYNTHETIC_API_STOREFRONT',
      admin: { tokenEnv: 'SHOPIFY_SYNTHETIC_API_ADMIN', webhookSecretEnv: 'SHOPIFY_SYNTHETIC_API_WEBHOOK', readAllOrdersApproved: false },
    }]) as [StorefrontBinding];
    process.env.SHOPIFY_SYNTHETIC_API_WEBHOOK = WEBHOOK_SECRET;
  }, 60_000);

  afterAll(async () => {
    delete process.env.SHOPIFY_SYNTHETIC_API_WEBHOOK;
    await app?.end();
    if (admin) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      await admin.end();
    }
  });

  it('denies unauthorized agent memory access and keeps proposals grounded, consent-gated and customer-bound', async () => {
    const a = await customer(1);
    const b = await customer(2);
    const sA = await session(a, 'ACTIVE');
    const sB = await session(b, 'ACTIVE');
    const sAnon = await session(null, null);
    const sStale = await session(a, 'REAUTH_REQUIRED');
    await grantCustomerPersonalization(app, storeId, a);
    await declareCustomerMemory(app, storeId, a, {
      key: 'material', value: 'wool', scope: 'AVERSION', subject: 'SELF', polarity: 'NEGATIVE', provenance: 'DECLARED',
      confidence: 1, purpose: 'PERSONALIZATION', observedAt: new Date().toISOString(), expiresAt: null,
      evidence: { kind: 'ACCOUNT_FORM', ref: 'form-1', excerpt: 'private note never exposed' }, correctsMemoryId: null,
    });
    const convA = await conversation(sA, 'I am looking for a gift for my brother, he loves leather.');
    const convB = await conversation(sB, 'I prefer silver jewellery.');
    const tb = broker();

    // Verified owner: minimal summary only (no evidence/excerpt, no PII).
    const own = await tb.invoke(invocation({ sessionId: sA, customerId: a, conversationId: convA.conversationId }));
    expect(own).toMatchObject({ authenticated: true, personalizationGranted: true });
    expect(JSON.stringify(own)).toContain('wool');
    expect(JSON.stringify(own)).not.toContain('private note');
    expect(JSON.stringify(own)).not.toContain('form-1');

    // Anonymous and REAUTH sessions: no memory; proposals refused.
    expect(await tb.invoke(invocation({ sessionId: sAnon }))).toEqual({ authenticated: false, personalizationGranted: false, memory: null });
    expect(await tb.invoke(invocation({ sessionId: sStale, customerId: a }))).toMatchObject({ authenticated: false, memory: null });
    const proposal = (messageId: string, extra: Record<string, unknown> = {}) => ({
      proposals: [{ key: 'material', value: 'leather', scope: 'PREFERENCE', subject: 'GIFT', polarity: 'POSITIVE',
        provenance: 'OBSERVED', confidence: 0.8, sourceMessageId: messageId, ...extra }],
    });
    await expect(tb.invoke(invocation({ sessionId: sAnon, capability: 'propose_memory_update', rawArguments: proposal(convA.messageId) })))
      .rejects.toThrow(/MEMORY_REQUIRES_VERIFIED_CUSTOMER/);

    // Stale/forged run identity: run says B, session verifies A → denied.
    await expect(tb.invoke(invocation({ sessionId: sA, customerId: b }))).rejects.toThrow(/CUSTOMER_BINDING_MISMATCH/);

    // Authority injection and role policy.
    await expect(tb.invoke(invocation({ sessionId: sA, rawArguments: { customerId: b } }))).rejects.toThrow(/AUTHORITY_FIELD_FORBIDDEN/);
    await expect(tb.invoke(invocation({ sessionId: sA, role: 'discovery', capability: 'propose_memory_update', rawArguments: proposal(convA.messageId) })))
      .rejects.toThrow(/ROLE_CAPABILITY_DENIED/);
    await expect(tb.invoke(invocation({ sessionId: sA, roleVerified: false })))
      .rejects.toThrow(/UNVERIFIED_CHILD_ROLE_DENIED/);

    // Cross-conversation grounding: B's message cannot ground a proposal for A.
    const before = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM customer_memory_candidates WHERE store_id=$1`, [storeId]);
    const ungrounded = await tb.invoke(invocation({
      sessionId: sA, customerId: a, conversationId: convA.conversationId, capability: 'propose_memory_update', rawArguments: proposal(convB.messageId),
    }));
    expect(ungrounded).toEqual({ accepted: 0, rejected: [{ index: 0, reason: 'UNGROUNDED_SOURCE_MESSAGE' }], consolidation: 'NOT_APPLICABLE' });
    expect((await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM customer_memory_candidates WHERE store_id=$1`, [storeId])).rows[0]!.n)
      .toBe(before.rows[0]!.n);

    // Grounded gift proposal accepted as a candidate only; sensitive inference rejected.
    const grounded = await tb.invoke(invocation({
      sessionId: sA, customerId: a, conversationId: convA.conversationId, capability: 'propose_memory_update',
      rawArguments: {
        proposals: [
          proposal(convA.messageId).proposals[0],
          { key: 'health', value: 'pregnant', scope: 'PREFERENCE', subject: 'SELF', polarity: 'NEUTRAL', provenance: 'INFERRED', confidence: 0.4, sourceMessageId: convA.messageId },
        ],
      },
    }));
    expect(grounded).toMatchObject({ accepted: 1, consolidation: 'QUEUED' });
    expect((grounded as { rejected: { index: number; reason: string }[] }).rejected).toEqual([{ index: 1, reason: 'SENSITIVE_CATEGORY_REJECTED' }]);
    expect(submitted.at(-1)).toMatchObject({
      name: 'vaarg.memory.consolidation',
      input: { storeId, customerId: a, trigger: 'AGENT_PROPOSAL', concurrencyKey: `store:${storeId}:customer:${a}` },
    });
    const candidates = await admin.query(`SELECT customer_id, source_kind, status FROM customer_memory_candidates WHERE store_id=$1 AND source_kind='AGENT_PROPOSAL'`, [storeId]);
    expect(candidates.rows).toEqual([{ customer_id: a, source_kind: 'AGENT_PROPOSAL', status: 'PENDING' }]);
    // No memory record was written directly by the agent.
    expect((await admin.query(`SELECT count(*)::int AS n FROM customer_memory_records WHERE store_id=$1 AND value='leather'`, [storeId])).rows[0].n).toBe(0);

    // B's agent never sees A's memory.
    const other = await tb.invoke(invocation({ sessionId: sB, customerId: b }));
    expect(JSON.stringify(other)).not.toContain('wool');

    // Withdrawal: summary disappears for agents immediately.
    await withdrawCustomerPersonalization(app, storeId, a, { client: null });
    expect(await tb.invoke(invocation({ sessionId: sA, customerId: a }))).toMatchObject({ authenticated: true, personalizationGranted: false, memory: null });

    // Order status without Customer Account configuration degrades honestly.
    expect(await tb.invoke(invocation({ sessionId: sA, customerId: a, role: 'support', capability: 'get_order_status', rawArguments: {} })))
      .toEqual({ status: 'NOT_CONFIGURED', authenticated: false, orders: [] });
  });

  it('verifies the webhook HMAC over the raw bytes, stores before ack, dedups and dispatches Hatchet', async () => {
    const context = { pool: () => app, storefrontBindings: () => [binding] };
    @Module({
      controllers: [ShopifyWebhookController],
      providers: [
        { provide: CustomerContextService, useValue: context },
        { provide: WORKFLOW_ORCHESTRATION_PORT, useValue: workflows },
      ],
    })
    class WebhookTestModule {}
    const nest = await NestFactory.create<NestFastifyApplication>(WebhookTestModule, new FastifyAdapter({ logger: false }), {
      logger: false, abortOnError: false, rawBody: true,
    });
    await nest.init();
    await nest.getHttpAdapter().getInstance().ready();
    try {
      // Deliberately non-canonical JSON spacing: re-serialization would break the HMAC.
      const raw = `{ "id": 5551,  "admin_graphql_api_id": "gid://shopify/Order/5551", "updated_at": "2026-11-20T10:00:00Z", "customer": null }`;
      const sign = (body: string, secret = WEBHOOK_SECRET) => createHmac('sha256', secret).update(Buffer.from(body)).digest('base64');
      const webhookId = randomUUID();
      const headers = (body: string, secret?: string) => ({
        'content-type': 'application/json',
        'x-shopify-topic': 'orders/create',
        'x-shopify-hmac-sha256': sign(body, secret),
        'x-shopify-shop-domain': binding.shopifyDomain,
        'x-shopify-webhook-id': webhookId,
        'x-shopify-api-version': '2026-10',
      });
      const inject = (body: string, h: Record<string, string>) =>
        nest.getHttpAdapter().getInstance().inject({ method: 'POST', url: '/v1/webhooks/shopify', payload: body, headers: h });

      const bad = await inject(raw, headers(raw, 'wrong-secret-wrong-secret'));
      expect(bad.statusCode).toBe(401);
      expect((await admin.query(`SELECT count(*)::int AS n FROM webhook_inbox WHERE store_id=$1`, [storeId])).rows[0].n).toBe(0);

      const ok = await inject(raw, headers(raw));
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({ ok: true, status: 'ACCEPTED' });
      const inbox = await admin.query(`SELECT inbox_id, status::text, payload FROM webhook_inbox WHERE store_id=$1`, [storeId]);
      expect(inbox.rows).toHaveLength(1);
      expect(inbox.rows[0].status).toBe('received');
      expect(submitted.at(-1)).toMatchObject({
        name: 'vaarg.shopify.webhook_reconciliation',
        input: { storeId, webhookInboxId: inbox.rows[0].inbox_id, idempotencyKey: `webhook:${inbox.rows[0].inbox_id}` },
      });

      const dup = await inject(raw, headers(raw));
      expect(dup.statusCode).toBe(200);
      expect(dup.json()).toEqual({ ok: true, status: 'DUPLICATE' });
      expect((await admin.query(`SELECT count(*)::int AS n FROM webhook_inbox WHERE store_id=$1`, [storeId])).rows[0].n).toBe(1);

      // Signed for a different body → tamper detected on the raw bytes.
      const tampered = raw.replace('5551', '5552');
      expect((await inject(tampered, headers(raw))).statusCode).toBe(401);
      // Unknown shop domain → 401 (no store resolution from request data).
      expect((await inject(raw, { ...headers(raw), 'x-shopify-shop-domain': 'evil-shop.myshopify.com' })).statusCode).toBe(401);
    } finally {
      await nest.close();
    }
  });

  it('authorizes every private account route from the verified account session only (anonymous, REAUTH, expired, revoked, erased, cross-customer)', async () => {
    const a = await customer(21);
    const b = await customer(22);
    const tokens = new Map<string, string>();
    const bearer = (sessionId: string) => {
      const token = randomBytes(32).toString('base64url').slice(0, 43);
      tokens.set(token, sessionId);
      return { headers: { host: 'api.synthetic.test', authorization: `Bearer ${token}`, 'x-correlation-id': 'corr-fl09-acct' } } as never;
    };
    const tenant = { storeId, host: 'api.synthetic.test', country: 'FR', language: 'FR', currency: 'EUR', storeStatus: 'active', correlationId: 'corr-fl09-acct' };
    const database = { getPool: () => app } as never;
    const valkey = { getClient: () => ({ get: async () => null, set: async () => 'OK', del: async () => 1, eval: async () => null }) } as never;
    const customers = new CustomerContextService(database, valkey, [binding], fetch);
    const sessions = {
      current: async (_t: unknown, token: string) => {
        const sessionId = tokens.get(token);
        return sessionId ? { sessionId, storeId, customerId: null, context: 'default', status: 'active', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), createdAt: new Date().toISOString() } : null;
      },
      forget: async () => undefined,
    } as never;
    const controller = new CustomerAccountController(new CustomerAccountService(customers, workflows), customers, sessions, { resolve: async () => tenant } as never);

    await declareCustomerMemory(app, storeId, a, {
      key: 'color', value: 'navy', scope: 'PREFERENCE', subject: 'SELF', polarity: 'POSITIVE', provenance: 'DECLARED',
      confidence: 1, purpose: 'PERSONALIZATION', observedAt: new Date().toISOString(), expiresAt: null,
      evidence: { kind: 'ACCOUNT_FORM', ref: 'form-21', excerpt: null }, correctsMemoryId: null,
    });
    const sA = await session(a, 'ACTIVE');
    const sB = await session(b, 'ACTIVE');

    // Verified owner sees only their own memory; B sees none of A's.
    const own = await controller.memory({}, bearer(sA));
    expect(own.records.map((r) => r.value)).toEqual(['navy']);
    expect((await controller.memory({}, bearer(sB))).records).toEqual([]);
    // B cannot correct/delete A's memory by id (404, not leaked).
    const memoryId = own.records[0]!.memoryId;
    await expect(controller.deleteMemory(memoryId, bearer(sB))).rejects.toMatchObject({ status: 404 });
    await expect(controller.correct(memoryId, { value: 'red', polarity: 'POSITIVE' }, bearer(sB))).rejects.toMatchObject({ status: 404 });

    const denied = async (req: never, code: string) => {
      for (const call of [
        () => controller.memory({}, req),
        () => controller.exportData({}, req),
        () => controller.privacyRequests({}, req),
        () => controller.personalization({ granted: false }, req),
        () => controller.declare({ key: 'size', value: 'M', scope: 'SIZE' }, req),
        () => controller.createPrivacyRequest({ type: 'objection' }, req),
      ]) {
        await expect(call()).rejects.toMatchObject({ status: 401, message: code });
      }
    };
    // No visitor session at all.
    await expect(controller.memory({}, { headers: { host: 'api.synthetic.test' } } as never)).rejects.toMatchObject({ status: 401, message: 'SESSION_REQUIRED' });
    // Anonymous visitor session.
    await denied(bearer(await session(null, null)), 'ANONYMOUS');
    // REAUTH_REQUIRED account session.
    await denied(bearer(await session(a, 'REAUTH_REQUIRED')), 'REAUTH_REQUIRED');
    // Expired access token without a refresh token → REAUTH_REQUIRED.
    const sExpired = await session(a, 'ACTIVE');
    await admin.query(`UPDATE customer_account_sessions SET access_expires_at=now()-interval '1 minute' WHERE store_id=$1 AND session_id=$2`, [storeId, sExpired]);
    await denied(bearer(sExpired), 'REAUTH_REQUIRED');
    // Revoked (logged out) account session → anonymous.
    const sRevoked = await session(a, 'ACTIVE');
    await admin.query(`UPDATE customer_account_sessions SET status='REVOKED' WHERE store_id=$1 AND session_id=$2`, [storeId, sRevoked]);
    await denied(bearer(sRevoked), 'ANONYMOUS');
    // Visitor session bound to another customer than the account session → anonymous.
    const sMismatch = await session(a, 'ACTIVE');
    await admin.query(`UPDATE visitor_sessions SET customer_id=$3 WHERE store_id=$1 AND session_id=$2`, [storeId, sMismatch, b]);
    await denied(bearer(sMismatch), 'ANONYMOUS');
    // Erased customer → anonymous, even with a still-ACTIVE account session row.
    await admin.query(`UPDATE customers SET status='deleted', erased_at=now() WHERE store_id=$1 AND customer_id=$2`, [storeId, a]);
    await denied(bearer(sA), 'ANONYMOUS');
    // Overview degrades without credentials/key (fail closed, no private data).
    expect(await controller.overview({}, bearer(sB))).toMatchObject({ state: 'NOT_CONFIGURED', customer: null });
  });
});
