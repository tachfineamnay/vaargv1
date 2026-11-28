import type { Pool } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowOrchestrationPort } from '@vaarg/shared';

const persistence = vi.hoisted(() => ({
  runCustomerRecoverySweep: vi.fn(),
  syncOrderHistory: vi.fn(),
  processWebhookInboxEvent: vi.fn(),
}));
vi.mock('@vaarg/persistence', async (original) => ({
  ...(await original<typeof import('@vaarg/persistence')>()),
  ...persistence,
}));

const { createCustomerRecoveryScheduler, resolveRecoveryIntervalMs, DEFAULT_RECOVERY_INTERVAL_SECONDS } = await import(
  '../src/hatchet/customer-recovery-scheduler.js'
);
const { runOrderHistorySyncWorkflowHandler, runWebhookReconciliationWorkflowHandler } = await import('../src/hatchet/hatchet-workflows.js');

const storeA = '00000000-0000-4000-8000-0000000000a1';
const storeB = '00000000-0000-4000-8000-0000000000b2';
const logger = { info: vi.fn(), warn: vi.fn() };
const emptyRecovery = {
  leasesDeadLettered: 0,
  webhooks: { attempted: 2, processed: 2, retryScheduled: 0, deadLettered: 0, rejected: 0, skipped: 0 },
  erasures: { attempted: 1, completed: 1, inProgress: 0, failed: 0 },
  memory: { customers: 0, consolidated: 0 },
};

function port(status: 'READY' | 'NOT_CONFIGURED' = 'READY', fail = false) {
  const submitted: { name: string; input: Record<string, unknown> }[] = [];
  const orchestration = {
    readiness: () => ({ status, detail: status }),
    submitWorkflow: vi.fn(async (name: string, input: Record<string, unknown>) => {
      if (fail) throw new Error('HATCHET_UNAVAILABLE');
      submitted.push({ name, input });
      return { executionId: 'e', status: 'queued' };
    }),
    getWorkflowExecution: vi.fn(),
    cancelWorkflowExecution: vi.fn(),
  } as unknown as WorkflowOrchestrationPort;
  return { orchestration, submitted };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FL09 worker: bounded scheduled recovery', () => {
  it('resolves the interval fail-safe (default, disable, clamp, invalid)', () => {
    expect(resolveRecoveryIntervalMs({})).toBe(DEFAULT_RECOVERY_INTERVAL_SECONDS * 1000);
    expect(resolveRecoveryIntervalMs({ CUSTOMER_RECOVERY_INTERVAL_SECONDS: '0' })).toBeNull();
    expect(resolveRecoveryIntervalMs({ CUSTOMER_RECOVERY_INTERVAL_SECONDS: '5' })).toBe(60_000);
    expect(resolveRecoveryIntervalMs({ CUSTOMER_RECOVERY_INTERVAL_SECONDS: '99999' })).toBe(3_600_000);
    expect(() => resolveRecoveryIntervalMs({ CUSTOMER_RECOVERY_INTERVAL_SECONDS: 'abc' })).toThrow('INVALID_CUSTOMER_RECOVERY_INTERVAL_SECONDS');
  });

  it('submits one RECOVERY run per store per interval bucket through the orchestration port (replica-safe idempotency)', async () => {
    const { orchestration, submitted } = port();
    let now = 1_800_000_000_000;
    const scheduler = createCustomerRecoveryScheduler({ storeIds: [storeA, storeB, storeA], orchestration, intervalMs: 300_000, logger, now: () => now });
    expect(await scheduler.tick()).toEqual({ submitted: 2, failed: 0 });
    const bucket = Math.floor(now / 300_000);
    expect(submitted).toEqual([
      { name: 'vaarg.shopify.order_history_sync', input: expect.objectContaining({ storeId: storeA, idempotencyKey: `recovery:${storeA}:${bucket}`, concurrencyKey: `store:${storeA}:customer-sync`, mode: 'RECOVERY', maxPages: 1, restart: false }) },
      { name: 'vaarg.shopify.order_history_sync', input: expect.objectContaining({ storeId: storeB, idempotencyKey: `recovery:${storeB}:${bucket}`, mode: 'RECOVERY' }) },
    ]);
    // A second replica in the same bucket produces the same keys (deduplicated by workflow_executions).
    const replica = createCustomerRecoveryScheduler({ storeIds: [storeA], orchestration, intervalMs: 300_000, logger, now: () => now + 1000 });
    await replica.tick();
    expect(submitted[2]!.input.idempotencyKey).toBe(`recovery:${storeA}:${bucket}`);
    now += 300_000;
    await scheduler.tick();
    expect(submitted[3]!.input.idempotencyKey).toBe(`recovery:${storeA}:${bucket + 1}`);
  });

  it('fails closed without orchestration, counts failed submissions and does nothing when disabled', async () => {
    const notReady = port('NOT_CONFIGURED');
    expect(await createCustomerRecoveryScheduler({ storeIds: [storeA], orchestration: notReady.orchestration, intervalMs: 300_000, logger }).tick()).toEqual({ submitted: 0, failed: 0 });
    expect(notReady.orchestration.submitWorkflow).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith({ event: 'customer_recovery_not_scheduled', reason: 'ORCHESTRATION_NOT_READY' });

    const failing = port('READY', true);
    expect(await createCustomerRecoveryScheduler({ storeIds: [storeA, storeB], orchestration: failing.orchestration, intervalMs: 300_000, logger }).tick()).toEqual({ submitted: 0, failed: 2 });

    const disabled = port();
    const scheduler = createCustomerRecoveryScheduler({ storeIds: [storeA], orchestration: disabled.orchestration, intervalMs: null, logger });
    scheduler.start();
    expect(await scheduler.tick()).toEqual({ submitted: 0, failed: 0 });
    scheduler.stop();
  });

  it('order_history_sync RECOVERY runs only the bounded sweep; FULL also syncs order pages; both report recovery counters', async () => {
    const deps = { pool: {} as Pool, env: {}, bindings: [] };
    const envelope = { storeId: storeA, idempotencyKey: 'recovery:x:1', correlationId: 'corr-recovery', concurrencyKey: `store:${storeA}:customer-sync` };
    persistence.runCustomerRecoverySweep.mockResolvedValue(emptyRecovery);
    persistence.syncOrderHistory.mockResolvedValue({ status: 'NOT_CONFIGURED', pagesProcessed: 0, ordersProjected: 0, windowDays: null, cursor: null });

    const recovery = await runOrderHistorySyncWorkflowHandler(deps, { ...envelope, mode: 'RECOVERY', maxPages: 1 });
    expect(recovery).toMatchObject({ status: 'RECOVERY_ONLY', pagesProcessed: 0, recovery: emptyRecovery });
    expect(persistence.syncOrderHistory).not.toHaveBeenCalled();
    expect(persistence.runCustomerRecoverySweep).toHaveBeenCalledWith(deps.pool, storeA, 'recovery:x:1', expect.objectContaining({ admin: null, cacheClient: null }));

    const full = await runOrderHistorySyncWorkflowHandler(deps, { ...envelope, idempotencyKey: 'operator:ohs-1' });
    expect(full).toMatchObject({ status: 'NOT_CONFIGURED', recovery: emptyRecovery });
    expect(persistence.syncOrderHistory).toHaveBeenCalledTimes(1);
  });

  it('maps a lost inbox lease to SKIPPED (the fenced holder is authoritative) without throwing for a Hatchet retry', async () => {
    persistence.processWebhookInboxEvent.mockResolvedValue({ status: 'LEASE_LOST', outcome: 'LEASE_LOST', affectedCustomerIds: [] });
    const out = await runWebhookReconciliationWorkflowHandler(
      { pool: {} as Pool, env: {}, bindings: [] },
      {
        storeId: storeA, idempotencyKey: 'webhook:1', correlationId: 'corr-webhook', concurrencyKey: `store:${storeA}:shopify-webhooks`,
        webhookInboxId: '00000000-0000-4000-8000-0000000000c3', topic: 'orders/create', shopifyWebhookId: '00000000-0000-4000-8000-0000000000c3',
      },
    );
    expect(out.status).toBe('SKIPPED');
  });
});
