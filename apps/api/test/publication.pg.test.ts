import 'reflect-metadata';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { EventType, ROLE_DEFINITIONS, emptyConsentState, type AgentPort, type VisitorSession } from '@vaarg/shared';
import { ProviderPolicyRegistry, createConversationRecord, createMasterAgentRunRecord, loadExperienceContext, listAgentRunStreamEvents, runMigrations } from '@vaarg/persistence';
import { ConversationController } from '../src/intelligence/conversation.controller.js';
import { ConversationService } from '../src/intelligence/conversation.service.js';
import { WORKFLOW_ORCHESTRATION_PORT } from '../src/intelligence/intelligence.tokens.js';
import { ApiExceptionFilter } from '../src/common/exception.filter.js';
import { TenantContextResolver } from '../src/tenant/tenant-context.resolver.js';
import { VisitorSessionService } from '../src/sessions/visitor-session.service.js';
import { ConsentService } from '../src/privacy/consent.service.js';
import { MerchantAuthService } from '../src/identity/merchant-auth.service.js';
import type { DatabaseClient } from '../src/infra/database-client.js';
import { AbuseLimitService } from '../src/infra/abuse-limit.service.js';
import type { ExperienceService } from '../src/experience/experience.service.js';

import { ValkeyClient } from '../src/infra/valkey-client.js';

const url = process.env.FL06_TEST_DATABASE_URL;
if (url && (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname) ||
  new URL(url).pathname !== '/vaarg_fl06_test')) throw new Error('Dedicated local FL06 database required');

it.runIf(!!url)('publishes once via concurrent HTTP calls using session-scoped header keys', async () => {
  await runMigrations(url!);
  const admin = new Pool({ connectionString: url });
  const runtime = new URL(url!);
  const role = `fl07pub_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'synthetic-test-password-only'`);
  await admin.query(`GRANT vaarg_app TO ${role}`);
  runtime.username = role;
  runtime.password = 'synthetic-test-password-only';
  const pool = new Pool({ connectionString: runtime.toString() });
  let app: NestFastifyApplication | undefined;
  try {
    const storeId = randomUUID();
    const host = `http-${storeId.slice(0, 8)}.example.test`;
    const tenant = { storeId, host, country: 'FR', language: 'FR', currency: 'EUR', correlationId: 'pub-test' };
    await admin.query(`INSERT INTO stores (store_id,slug,name,status)
      VALUES ($1,$2,'Test','active')`, [storeId, `http-${storeId.slice(0, 8)}`]);
    const sessions = new Map<string, VisitorSession>();
    const targets = [];
    for (const token of ['a'.repeat(43), 'b'.repeat(43)]) {
      const sessionId = randomUUID();
      const session: VisitorSession = {
        storeId, sessionId, status: 'active', customerId: null, context: 'storefront',
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
      };
      sessions.set(token, session);
      await admin.query(`INSERT INTO visitor_sessions (store_id,session_id,token_hash,status,context,expires_at)
        VALUES ($1,$2,$2::uuid::text,'active','storefront',$3)`, [storeId, sessionId, session.expiresAt]);
      const conversation = await createConversationRecord(pool, { storeId, sessionId, contextVersion: 0 });
      const { run } = await createMasterAgentRunRecord(pool, {
        storeId, sessionId, conversationId: conversation.conversationId, triggerMessageId: null,
        provider: 'gemini', model: 'gemini-2.5-flash', promptVersion: ROLE_DEFINITIONS.master.version,
        budgetPolicy: ROLE_DEFINITIONS.master.defaultBudgetPolicy, contextVersion: 0,
        correlationId: 'pub-test', payloadForHash: {},
      });
      await admin.query(`UPDATE agent_runs SET status='completed',completed_at=now() WHERE store_id=$1 AND run_id=$2`,
        [storeId, run.runId]);
      const proposalId = randomUUID();
      const proposal = {
        sessionId, contextVersion: 0, experienceRevision: 0, mode: 'ssr', adaptationReason: 'initial',
        freshness: new Date().toISOString(),
        sections: [{ id: 'products', component: 'ProductGrid', title: 'Products', products: [] }],
      };
      await admin.query(`INSERT INTO action_proposals
        (store_id,proposal_id,run_id,conversation_id,session_id,proposed_by_role,proposal_type,status,
         context_version,payload,correlation_id,expires_at)
        VALUES ($1,$2,$3,$4,$5,'master','experience_composition','proposed',0,$6,'pub-test',
          now()+interval '1 hour')`,
        [storeId, proposalId, run.runId, conversation.conversationId, sessionId, JSON.stringify(proposal)]);
      targets.push({ token, sessionId, runId: run.runId, proposalId, threadId: conversation.conversationId });
    }
    const service = new ConversationService({ getPool: () => pool } as DatabaseClient,
      { getContext: (_tenant: unknown, session: VisitorSession) => loadExperienceContext(pool, tenant, session) } as ExperienceService, {} as AgentPort, ProviderPolicyRegistry.fromEnv({}), undefined, {} as AbuseLimitService);
    @Module({
      controllers: [ConversationController],
      providers: [
        { provide: ConversationService, useValue: service },
        { provide: TenantContextResolver, useValue: { resolve: async () => tenant } },
        { provide: 'STOREFRONT_BINDINGS', useValue: [] },
        { provide: VisitorSessionService, useValue: { current: async (_tenant: unknown, token: string) => sessions.get(token) } },
        { provide: ConsentService, useValue: { get: async () => ({ consents: emptyConsentState() }) } },
        { provide: MerchantAuthService, useValue: {} },
        { provide: WORKFLOW_ORCHESTRATION_PORT, useValue: {} },
      ],
    })
    class PublicationTestModule {}

    app = await NestFactory.create<NestFastifyApplication>(PublicationTestModule, new FastifyAdapter(),
      { logger: false, abortOnError: false });
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.listen(0, '127.0.0.1');
    const http = await app.getUrl();
    const fastify = app.getHttpAdapter().getInstance();
    await fastify.ready();
    const [a, b] = targets as [typeof targets[number], typeof targets[number]];
    const publish = (target: typeof a, token = target.token, expectedContextVersion = 0) => fastify.inject({
      method: 'POST', url: `/v1/agent/runs/${target.runId}/publish`,
      headers: { host, origin: `https://${host}`, cookie: `vaarg_visitor_session=${token}`,
        'idempotency-key': 'same-key-in-each-session' },
      payload: { proposalId: target.proposalId, expectedContextVersion },
    });
    const responses = await Promise.all(Array.from({ length: 6 }, () => publish(a)));
    expect(responses.map((response) => response.statusCode)).toEqual(Array(6).fill(201));
    expect(responses.filter((response) => !response.json().replayed)).toHaveLength(1);
    expect((await publish(a, a.token, 1)).statusCode).toBe(409);
    expect((await publish(a, b.token)).statusCode).toBe(404);
    expect((await publish(b)).statusCode).toBe(201);
    const ledger = await admin.query(`SELECT count(*)::int AS events FROM agent_run_events
      WHERE store_id=$1 AND source_key LIKE 'publish:%'`, [storeId]);
    expect(ledger.rows).toEqual([{ events: 2 }]);
    expect((await pool.query('SELECT count(*)::int AS count FROM proposal_publications')).rows).toEqual([{ count: 0 }]);

    // A separate connection writes the tail of a backlog while HTTP catch-up is open.
    await admin.query("UPDATE agent_runs SET status='running',event_seq=451 WHERE store_id=$1 AND run_id=$2",
      [storeId, b.runId]);
    await admin.query(`INSERT INTO agent_run_events (store_id,run_id,event_seq,event_id,ag_ui_type,payload,retention_expires_at)
      SELECT $1,$2,n,$2::uuid::text||':'||n,'TEXT_MESSAGE_CONTENT',
        jsonb_build_object('type','TEXT_MESSAGE_CONTENT','messageId','msg-test','delta','x'),
        now()+interval '1 hour' FROM generate_series(2,451) n`, [storeId, b.runId]);
    const firstPage = await listAgentRunStreamEvents(pool, {
      storeId, sessionId: b.sessionId, runId: b.runId, afterSeq: 1, limit: 128,
    });
    expect(firstPage.events).toHaveLength(128);
    expect(firstPage.events[0]?.eventSeq).toBe(2);
    const stream = (after: number) => fetch(`${http}/v1/agent/runs/${b.runId}/events`, {
      headers: { host, cookie: `vaarg_visitor_session=${b.token}`, 'last-event-id': `${b.runId}:${after}` },
      signal: AbortSignal.timeout(12_000),
    });
    const inflight = stream(1);
    await delay(400);
    // Settle the run while the stream is open. The reader recovers the missing terminal event.
    await admin.query("UPDATE agent_runs SET status='completed',completed_at=now() WHERE store_id=$1 AND run_id=$2",
      [storeId, b.runId]);
    const result = await inflight;
    expect(result.status).toBe(200);
    const body = await result.text();
    const eventIds = [...body.matchAll(/id: [0-9a-f-]+:(\d+)/g)].map((match) => Number(match[1]));
    expect(eventIds.length, body.slice(0, 240)).toBe(451);
    expect(eventIds).toEqual(Array.from({ length: 451 }, (_, i) => i + 2));
    expect(body).toContain(EventType.RUN_FINISHED);
    const resumed = await (await stream(452)).text();
    expect(resumed).toContain(EventType.RUN_FINISHED);
    expect(resumed).not.toContain(EventType.TEXT_MESSAGE_CONTENT);

    const valkeyUrl = process.env.FL07_TEST_VALKEY_URL;
    if (valkeyUrl) {
      const parsed = new URL(valkeyUrl);
      if (parsed.hostname !== '127.0.0.1' || parsed.port !== '56588') {
        throw new Error('Dedicated local FL07 Valkey required');
      }
      const realValkey = new ValkeyClient(valkeyUrl, 'fl07-test:');
      try {
        await realValkey.ping(1000);
        const limiter = new AbuseLimitService({ getPool: () => pool } as DatabaseClient, realValkey);
        const admitted = await Promise.allSettled(Array.from({ length: 9 }, () =>
          limiter.enforce(storeId, 'merchant_login', 'synthetic@example.test')));
        expect(admitted.filter(({ status }) => status === 'fulfilled')).toHaveLength(5);
        expect(admitted.filter(({ status }) => status === 'rejected')).toHaveLength(4);
        const keyCount = await realValkey.getRateClient().keys(`*${storeId}*`);
        expect(keyCount.length).toBeGreaterThan(0);
      } finally {
        await realValkey.close();
      }
    }
  } finally {
    await app?.close();
    await pool.end();
    await admin.end();
  }
}, 30_000);
