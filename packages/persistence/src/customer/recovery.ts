import type { Pool } from 'pg';
import { scopedStoreTransaction } from '../commerce/scope.js';
import type { ExperienceCacheClient } from '../experience/experience-context.js';
import type { ShopifyAdminReadPort } from './admin-api.js';
import { sha256Hex } from './config.js';
import { consolidateCustomerMemory, CustomerMemoryCache } from './memory.js';
import { executeErasureRequest, PrivacyError, type ErasureCaches } from './privacy.js';
import { deadLetterExhaustedWebhookLeases, listDueWebhookEvents, processWebhookInboxEvent } from './webhooks.js';
import { listDueWooCommerceWebhookEvents, processWooCommerceWebhookEvent } from '../customer/woo-cdp.js';
import { createWooCommerceAdminRead, resolveWooCommerceAdminConfig } from '../customer/admin-api.js';

/**
 * FL09 bounded recovery sweep (run by the `order_history_sync` workflow,
 * which the worker schedules per store through the durable orchestration
 * port). Resumes work whose first dispatch failed or whose worker was
 * interrupted — without replaying any external mutation (FL09 only performs
 * provider READS; every PG step below is idempotent and fenced):
 *
 *   1. inbox rows stranded in `processing` after the final attempt → explicit dead letter;
 *   2. due inbox rows (never dispatched, retry due, or expired lease) → reprocessed under a new lease;
 *   3. customer/shop erasure requests left `pending`/`in_progress` → resumed (step-idempotent);
 *   4. memory candidates left PENDING (consolidation dispatch failed) → deterministic consolidation.
 *
 * Every phase is bounded per run; anything left over is picked up next run.
 */

export const RECOVERY_LIMITS = {
  webhooks: 50,
  erasures: 10,
  memoryCustomers: 25,
} as const;

/** Work younger than this is still owned by its original dispatch; don't race it. */
export const RECOVERY_GRACE_MS = 2 * 60 * 1000;

export interface CustomerRecoveryDeps {
  admin: ShopifyAdminReadPort | null;
  /** Bounded Valkey cache (derived state only): invalidated, never trusted. */
  cacheClient: ExperienceCacheClient | null;
  now?: (() => Date) | undefined;
  cancelled?: (() => boolean) | undefined;
  bindings: readonly import('../commerce/store-config.js').StorefrontBinding[];
}

export interface CustomerRecoveryResult {
  leasesDeadLettered: number;
  webhooks: { attempted: number; processed: number; retryScheduled: number; deadLettered: number; rejected: number; skipped: number };
  erasures: { attempted: number; completed: number; inProgress: number; failed: number };
  memory: { customers: number; consolidated: number };
}

export async function runCustomerRecoverySweep(
  pool: Pool,
  storeId: string,
  sweepKey: string,
  deps: CustomerRecoveryDeps,
): Promise<CustomerRecoveryResult> {
  const now = () => deps.now?.() ?? new Date();
  const caches: ErasureCaches = { client: deps.cacheClient };
  const stop = () => deps.cancelled?.() === true;
  const result: CustomerRecoveryResult = {
    leasesDeadLettered: 0,
    webhooks: { attempted: 0, processed: 0, retryScheduled: 0, deadLettered: 0, rejected: 0, skipped: 0 },
    erasures: { attempted: 0, completed: 0, inProgress: 0, failed: 0 },
    memory: { customers: 0, consolidated: 0 },
  };

  // 1 + 2. Webhook inbox.
  result.leasesDeadLettered = await deadLetterExhaustedWebhookLeases(pool, storeId, now());
  for (const inboxId of await listDueWebhookEvents(pool, storeId, RECOVERY_LIMITS.webhooks, now())) {
    if (stop()) return result;
    result.webhooks.attempted += 1;
    const outcome = await processWebhookInboxEvent(pool, storeId, inboxId, {
      admin: deps.admin,
      caches,
      ...(deps.now ? { now: deps.now } : {}),
    });
    if (outcome.status === 'PROCESSED') result.webhooks.processed += 1;
    else if (outcome.status === 'RETRY_SCHEDULED') result.webhooks.retryScheduled += 1;
    else if (outcome.status === 'DEAD_LETTER') result.webhooks.deadLettered += 1;
    else if (outcome.status === 'REJECTED') result.webhooks.rejected += 1;
    else result.webhooks.skipped += 1;
  }

  
  // 1b. WooCommerce webhook inbox.
  const wooCreds = resolveWooCommerceAdminConfig(deps.bindings, storeId, process.env);
  const wooAdmin = wooCreds?.status === 'READY' ? createWooCommerceAdminRead(wooCreds.credentials) : null;
  for (const inboxId of await listDueWooCommerceWebhookEvents(pool, storeId, RECOVERY_LIMITS.webhooks, now())) {
    if (stop()) return result;
    result.webhooks.attempted += 1;
    const outcome = await processWooCommerceWebhookEvent(pool, storeId, inboxId, { admin: wooAdmin });
    if (outcome.status === 'PROCESSED') result.webhooks.processed += 1;
    else if (outcome.status === 'RETRY_SCHEDULED') result.webhooks.retryScheduled += 1;
    else if (outcome.status === 'DEAD_LETTER') result.webhooks.deadLettered += 1;
    else if (outcome.status === 'REJECTED') result.webhooks.rejected += 1;
    else result.webhooks.skipped += 1;
  }
// 3. Erasure requests. Webhook-originated requests about a subject VAARG
  // never knew are resumed by their inbox row (which carries the provider
  // identifiers), so only requests with a resolvable subject are swept here.
  const cutoff = new Date(now().getTime() - RECOVERY_GRACE_MS);
  const erasures = await scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ request_id: string }>(
      `SELECT request_id FROM privacy_requests
       WHERE store_id=$1 AND type='erasure' AND status IN ('pending','in_progress') AND updated_at <= $2
         AND (customer_id IS NOT NULL OR subject_scope='SHOP')
       ORDER BY created_at LIMIT $3`,
      [storeId, cutoff, RECOVERY_LIMITS.erasures],
    );
    return r.rows.map((row) => row.request_id);
  });
  for (const requestId of erasures) {
    if (stop()) return result;
    result.erasures.attempted += 1;
    try {
      const done = await executeErasureRequest(pool, storeId, requestId, caches);
      if (done.status === 'in_progress') result.erasures.inProgress += 1;
      else result.erasures.completed += 1;
    } catch (error) {
      // Cache outages leave the request in_progress for the next sweep; codes only, no PII.
      if (!(error instanceof PrivacyError)) result.erasures.inProgress += 1;
      else result.erasures.failed += 1;
    }
  }

  // 4. Stranded memory candidates (deterministic, receipt-keyed per sweep).
  const customers = await scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ customer_id: string }>(
      `SELECT customer_id FROM customer_memory_candidates
       WHERE store_id=$1 AND status='PENDING' AND created_at <= $2
       GROUP BY customer_id ORDER BY min(created_at) LIMIT $3`,
      [storeId, cutoff, RECOVERY_LIMITS.memoryCustomers],
    );
    return r.rows.map((row) => row.customer_id);
  });
  const cache = deps.cacheClient ? new CustomerMemoryCache(deps.cacheClient) : null;
  const receiptPrefix = `recovery:${sha256Hex(sweepKey).slice(0, 32)}`;
  for (const customerId of customers) {
    if (stop()) return result;
    result.memory.customers += 1;
    const consolidated = await consolidateCustomerMemory(pool, storeId, customerId, `${receiptPrefix}:${customerId}`, {
      now: now(),
      cache,
    });
    if (!consolidated.replayed) result.memory.consolidated += 1;
  }
  return result;
}
