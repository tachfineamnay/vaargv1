import { beforeEach, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

const query = vi.hoisted(() => vi.fn());
vi.mock('../src/commerce/scope.js', () => ({
  scopedStoreTransaction: async (_pool: unknown, _store: string, action: (client: unknown) => unknown) => action({ query }),
}));

const { listStaleWorkflowExecutions, reconcileStaleWorkflowExecutions } = await import('../src/orchestration/workflow-recovery.js');

const storeId = '00000000-0000-4000-8000-000000000001';
const pool = {} as Pool;
const stale = {
  store_id: storeId,
  execution_id: '00000000-0000-4000-8000-000000000009',
  workflow_name: 'vaarg.catalog.sync',
  idempotency_key: 'catalog:store:1',
  status: 'running',
  attempts: 2,
  updated_at: new Date('2026-05-01T10:00:00.000Z'),
};

beforeEach(() => { query.mockReset(); });

it('lists only the stale receipts of this tenant', async () => {
  query.mockResolvedValueOnce({ rows: [stale] });
  const executions = await listStaleWorkflowExecutions(pool, storeId, { olderThanSeconds: 900 });
  expect(executions).toHaveLength(1);
  expect(executions[0]).toMatchObject({ storeId, workflowName: 'vaarg.catalog.sync', idempotencyKey: 'catalog:store:1' });
  const sql = String(query.mock.calls[0]![0]);
  expect(sql).toContain('store_id = $1');
  expect(sql).toContain("status IN ('pending_submission','submitted','running','submission_unknown')");
});

it('closes a stale receipt but keeps its idempotency key for a safe resubmission', async () => {
  query.mockResolvedValueOnce({ rows: [stale] }).mockResolvedValueOnce({ rows: [] });
  const result = await reconcileStaleWorkflowExecutions(pool, storeId);
  expect(result.reconciled).toBe(1);
  const update = String(query.mock.calls[1]![0]);
  expect(update).toContain("SET status = 'failed'");
  expect(update).toContain('execution_id = ANY($2::uuid[])');
});

it('does nothing when there is no stale receipt', async () => {
  query.mockResolvedValueOnce({ rows: [] });
  expect(await reconcileStaleWorkflowExecutions(pool, storeId)).toEqual({ reconciled: 0, executions: [] });
  expect(query).toHaveBeenCalledTimes(1);
});
