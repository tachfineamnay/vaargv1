import type { Pool } from 'pg';
import { scopedStoreTransaction } from '../commerce/scope.js';

/**
 * VAARG 08 — durable job recovery.
 *
 * A Hatchet execution can be lost between submission and completion (a
 * restarted worker, a lost lease, a provider outage). The execution row is
 * the durable receipt: it stays in PostgreSQL with its idempotency key, so the
 * work is never silently lost and a resubmission is deduplicated by
 * (workflow_name, idempotency_key).
 *
 * This sweep closes executions that have been in a non-terminal state for
 * longer than the lease. It never guesses an outcome: the execution is marked
 * failed with an explicit reason, and the operator (or the merchant) can
 * resubmit the same idempotency key safely.
 */

export interface StaleWorkflowExecution {
  storeId: string;
  executionId: string;
  workflowName: string;
  idempotencyKey: string;
  status: string;
  attempts: number;
  updatedAt: string;
}

export async function listStaleWorkflowExecutions(
  pool: Pool,
  storeId: string,
  options: { olderThanSeconds?: number; limit?: number } = {},
): Promise<StaleWorkflowExecution[]> {
  const olderThan = Math.max(60, Math.min(86_400, options.olderThanSeconds ?? 900));
  const limit = Math.max(1, Math.min(500, options.limit ?? 100));
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const { rows } = await client.query<{
      store_id: string;
      execution_id: string;
      workflow_name: string;
      idempotency_key: string;
      status: string;
      attempts: number;
      updated_at: Date;
    }>(
      `SELECT store_id, execution_id, workflow_name, idempotency_key, status, attempts, updated_at
         FROM workflow_executions
        WHERE store_id = $1
          AND status IN ('pending_submission','submitted','running','submission_unknown')
          AND updated_at < now() - make_interval(secs => $2)
        ORDER BY updated_at ASC
        LIMIT $3`,
      [storeId, olderThan, limit],
    );
    return rows.map((row) => ({
      storeId: row.store_id,
      executionId: row.execution_id,
      workflowName: row.workflow_name,
      idempotencyKey: row.idempotency_key,
      status: row.status,
      attempts: row.attempts,
      updatedAt: row.updated_at.toISOString(),
    }));
  });
}

/**
 * Close stale executions. The receipt keeps its idempotency key, so the same
 * work resubmitted later is deduplicated instead of duplicated.
 */
export async function reconcileStaleWorkflowExecutions(
  pool: Pool,
  storeId: string,
  options: { olderThanSeconds?: number; limit?: number; reason?: string } = {},
): Promise<{ reconciled: number; executions: StaleWorkflowExecution[] }> {
  const reason = (options.reason ?? 'RECONCILED: Execution lease expired without a terminal state').slice(0, 500);
  const stale = await listStaleWorkflowExecutions(pool, storeId, options);
  if (stale.length === 0) return { reconciled: 0, executions: [] };
  await scopedStoreTransaction(pool, storeId, async (client) => {
    await client.query(
      `UPDATE workflow_executions
          SET status = 'failed',
              last_error = $3,
              completed_at = COALESCE(completed_at, now()),
              updated_at = now()
        WHERE store_id = $1
          AND execution_id = ANY($2::uuid[])
          AND status IN ('pending_submission','submitted','running','submission_unknown')`,
      [storeId, stale.map((item) => item.executionId), reason],
    );
  });
  return { reconciled: stale.length, executions: stale };
}
