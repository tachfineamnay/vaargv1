import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { buildCrmConcurrencyKey, buildCustomerSyncConcurrencyKey, type WorkflowOrchestrationPort } from '@vaarg/shared';
import { reconcileStaleWorkflowExecutions } from '@vaarg/persistence';

/**
 * FL09 bounded scheduled recovery. Each tick submits one
 * `vaarg.shopify.order_history_sync` RECOVERY run per configured store
 * through the durable orchestration port. The idempotency key is
 * time-bucketed (`recovery:{storeId}:{bucket}`), so several worker replicas
 * produce at most one run per store per interval (workflow_executions dedup)
 * and Hatchet owns execution, retries and per-store concurrency.
 *
 * Fail closed: without a READY orchestration port nothing is scheduled and
 * the condition is logged (codes only). A failed submission is retried at
 * the next tick; the work itself stays durable in PostgreSQL.
 */

export const DEFAULT_RECOVERY_INTERVAL_SECONDS = 300;
const MIN_RECOVERY_INTERVAL_SECONDS = 60;
const MAX_RECOVERY_INTERVAL_SECONDS = 3600;

export interface CustomerRecoveryScheduler {
  readonly intervalMs: number | null;
  start(): void;
  stop(): void;
  /** One bounded scheduling pass (exposed for tests and operational CLIs). */
  tick(): Promise<{ submitted: number; failed: number }>;
}

/** CUSTOMER_RECOVERY_INTERVAL_SECONDS: 0 disables; otherwise clamped to [60, 3600]; default 300. */
export function resolveRecoveryIntervalMs(env: NodeJS.ProcessEnv): number | null {
  const raw = env.CUSTOMER_RECOVERY_INTERVAL_SECONDS?.trim();
  if (raw === undefined || raw === '') return DEFAULT_RECOVERY_INTERVAL_SECONDS * 1000;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error('INVALID_CUSTOMER_RECOVERY_INTERVAL_SECONDS');
  if (value === 0) return null;
  return Math.min(Math.max(value, MIN_RECOVERY_INTERVAL_SECONDS), MAX_RECOVERY_INTERVAL_SECONDS) * 1000;
}

export function createCustomerRecoveryScheduler(options: {
  storeIds: readonly string[];
  orchestration: WorkflowOrchestrationPort;
  intervalMs: number | null;
  logger: Pick<Logger, 'info' | 'warn'>;
  now?: () => number;
  /** FL11: optional PostgreSQL pool for due marketing campaign dispatch discovery. */
  marketingPool?: Pool | null;
  /** VAARG 08: optional PostgreSQL pool for stale job receipt reconciliation. */
  pool?: Pool | null;
}): CustomerRecoveryScheduler {
  const storeIds = [...new Set(options.storeIds)];
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;

  const tick = async () => {
    const counts = { submitted: 0, failed: 0 };
    if (!options.intervalMs || running) return counts;
    if (options.orchestration.readiness().status !== 'READY') {
      options.logger.warn({ event: 'customer_recovery_not_scheduled', reason: 'ORCHESTRATION_NOT_READY' });
      return counts;
    }
    running = true;
    try {
      const bucket = Math.floor(now() / options.intervalMs);
      for (const storeId of storeIds) {
        try {
          await options.orchestration.submitWorkflow('vaarg.shopify.order_history_sync', {
            storeId,
            idempotencyKey: `recovery:${storeId}:${bucket}`,
            correlationId: `customer-recovery-${bucket}`,
            concurrencyKey: buildCustomerSyncConcurrencyKey(storeId),
            mode: 'RECOVERY',
            maxPages: 1,
            restart: false,
          });
          counts.submitted += 1;
          // FL10: bounded stale-segment recomputation and support retention, same bucket idempotency.
          await options.orchestration.submitWorkflow('vaarg.cdp.customer_segmentation', {
            storeId,
            idempotencyKey: `segments:${storeId}:${bucket}`,
            correlationId: `crm-sweep-${bucket}`,
            concurrencyKey: buildCrmConcurrencyKey(storeId),
            segmentId: null,
            reason: 'SCHEDULED',
            maxSegments: 10,
          });
          counts.submitted += 1;
          await options.orchestration.submitWorkflow('vaarg.support.case_processing', {
            storeId,
            idempotencyKey: `support-retention:${storeId}:${bucket}`,
            correlationId: `support-retention-${bucket}`,
            concurrencyKey: buildCrmConcurrencyKey(storeId),
            mode: 'RETENTION',
            maxCases: 200,
          });
          counts.submitted += 1;
          // FL11: durable campaign dispatch — due scheduled campaigns first,
          // then one recovery pass per store bucket (lease reclaim + UNKNOWN
          // reconciliation with provider evidence; never blind retries).
          if (options.marketingPool) {
            const due = await findDueMarketingDispatches(options.marketingPool, storeId, 5);
            for (const dispatch of due) {
              try {
                await options.orchestration.submitWorkflow('vaarg.marketing.campaign_dispatch', {
                  storeId,
                  idempotencyKey: `dispatch:${dispatch.campaignId}:${dispatch.revision}:${bucket}`,
                  correlationId: `campaign-dispatch-${bucket}`,
                  concurrencyKey: buildCrmConcurrencyKey(storeId),
                  campaignId: dispatch.campaignId,
                  approvalSignature: dispatch.approvalSignature,
                  approvedByMerchantUserId: dispatch.approvedBy,
                  mode: 'DISPATCH',
                  maxRecipientsPerRun: 200,
                });
                counts.submitted += 1;
              } catch {
                counts.failed += 1;
                options.logger.warn({ event: 'campaign_dispatch_submit_failed', storeId });
              }
            }
            const recovery = await findMarketingRecoveryTargets(options.marketingPool, storeId, 5);
            for (const dispatch of recovery) {
              try {
                await options.orchestration.submitWorkflow('vaarg.marketing.campaign_dispatch', {
                  storeId,
                  idempotencyKey: `dispatch-recovery:${dispatch.campaignId}:${dispatch.revision}:${bucket}`,
                  correlationId: `campaign-recovery-${bucket}`,
                  concurrencyKey: buildCrmConcurrencyKey(storeId),
                  campaignId: dispatch.campaignId,
                  approvalSignature: dispatch.approvalSignature,
                  approvedByMerchantUserId: dispatch.approvedBy,
                  mode: 'RECOVERY',
                  maxRecipientsPerRun: 200,
                });
                counts.submitted += 1;
              } catch {
                counts.failed += 1;
                options.logger.warn({ event: 'campaign_recovery_submit_failed', storeId });
              }
            }
          }
          // VAARG 08: close durable job receipts whose execution lease expired.
          // The idempotency key is kept, so a resubmission is deduplicated.
          if (options.pool) {
            try {
              const reconciled = await reconcileStaleWorkflowExecutions(options.pool, storeId);
              if (reconciled.reconciled > 0) {
                options.logger.warn({ event: 'stale_workflow_reconciled', storeId, count: reconciled.reconciled });
              }
            } catch {
              options.logger.warn({ event: 'stale_workflow_reconcile_failed', storeId });
            }
          }
        } catch {
          counts.failed += 1;
          options.logger.warn({ event: 'customer_recovery_submit_failed', storeId });
        }
      }
    } finally {
      running = false;
    }
    return counts;
  };

  return {
    intervalMs: options.intervalMs,
    tick,
    start() {
      if (timer || !options.intervalMs || storeIds.length === 0) return;
      void tick();
      timer = setInterval(() => void tick(), options.intervalMs);
      timer.unref?.();
      options.logger.info({ event: 'customer_recovery_scheduled', stores: storeIds.length, intervalMs: options.intervalMs });
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}


// ---------------------------------------------------------------------------
// FL11 marketing dispatch discovery (bounded, store-scoped; codes only)
// ---------------------------------------------------------------------------

import { scopedStoreTransaction } from '@vaarg/persistence';

interface DueDispatch { campaignId: string; revision: number; approvalSignature: string; approvedBy: string }

async function findDueMarketingDispatches(pool: Pool, storeId: string, limit: number): Promise<DueDispatch[]> {
  try {
    return await scopedStoreTransaction(pool, storeId, async (client) => {
      const rows = await client.query<{ campaign_id: string; current_revision: number | null; approval_signature: string | null; approved_by: string | null }>(
        `SELECT c.campaign_id, c.current_revision, a.approval_signature, a.approved_by::text
         FROM campaigns c
         JOIN campaign_approvals a ON a.store_id = c.store_id AND a.campaign_id = c.campaign_id AND a.revision = c.current_revision
         WHERE c.store_id = $1 AND c.status = 'SCHEDULED' AND c.scheduled_at IS NOT NULL AND c.scheduled_at <= now()
         ORDER BY c.scheduled_at LIMIT $2`,
        [storeId, Math.min(Math.max(limit, 1), 20)],
      );
      return rows.rows
        .filter((r) => r.current_revision && r.approval_signature && r.approved_by)
        .map((r) => ({ campaignId: r.campaign_id, revision: r.current_revision!, approvalSignature: r.approval_signature!, approvedBy: r.approved_by! }));
    });
  } catch {
    return [];
  }
}

async function findMarketingRecoveryTargets(pool: Pool, storeId: string, limit: number): Promise<DueDispatch[]> {
  try {
    return await scopedStoreTransaction(pool, storeId, async (client) => {
      const rows = await client.query<{ campaign_id: string; current_revision: number | null; approval_signature: string | null; approved_by: string | null }>(
        `SELECT c.campaign_id, c.current_revision, a.approval_signature, a.approved_by::text
         FROM campaigns c
         JOIN campaign_approvals a ON a.store_id = c.store_id AND a.campaign_id = c.campaign_id AND a.revision = c.current_revision
         WHERE c.store_id = $1 AND c.status IN ('DISPATCHING','SCHEDULED','APPROVED')
           AND EXISTS (SELECT 1 FROM campaign_recipients r WHERE r.store_id = c.store_id AND r.campaign_id = c.campaign_id AND r.revision = c.current_revision
                       AND (r.state = 'UNKNOWN' OR (r.state = 'EXECUTING' AND r.lease_expires_at < now())))
         ORDER BY c.updated_at LIMIT $2`,
        [storeId, Math.min(Math.max(limit, 1), 20)],
      );
      return rows.rows
        .filter((r) => r.current_revision && r.approval_signature && r.approved_by)
        .map((r) => ({ campaignId: r.campaign_id, revision: r.current_revision!, approvalSignature: r.approval_signature!, approvedBy: r.approved_by! }));
    });
  } catch {
    return [];
  }
}
