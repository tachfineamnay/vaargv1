import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { subjectHash } from './config.js';
import type { WooCommerceAdminReadPort, WooCommerceOrder, WooCommerceCustomer } from './admin-api.js';


export type OrderProjectionOutcome =
  | { status: 'PROJECTED'; orderId: string; customerId: string | null }
  | { status: 'STALE'; orderId: string; customerId: string | null }
  | { status: 'SKIPPED_SHOP_REDACTED' };

async function isTombstoned(client: PoolClient, storeId: string, kind: string, ref: string): Promise<Date | null> {
  const r = await client.query<{ erased_at: Date }>(
    'SELECT erased_at FROM privacy_erasure_tombstones WHERE store_id=$1 AND subject_kind=$2 AND subject_hash=$3',
    [storeId, kind, subjectHash(storeId, kind, ref)],
  );
  return r.rows[0]?.erased_at ?? null;
}

export async function isShopRedacted(client: PoolClient, storeId: string): Promise<boolean> {
  return (await isTombstoned(client, storeId, 'SHOP', storeId)) !== null;
}

async function verifiedCustomerFor(client: PoolClient, storeId: string, customerId: number): Promise<string | null> {
  const r = await client.query<{ customer_id: string }>(
    "SELECT c.customer_id FROM customers c WHERE c.store_id=$1 AND c.external_id=$2 AND c.status='active' AND c.erased_at IS NULL AND EXISTS (SELECT 1 FROM customer_identities i WHERE i.store_id=c.store_id AND i.customer_id=c.customer_id AND i.verified)",
    [storeId, String(customerId)],
  );
  return r.rows[0]?.customer_id ?? null;
}

export async function projectWooCommerceOrder(
  client: PoolClient,
  storeId: string,
  order: WooCommerceOrder,
  source: 'ADMIN_API' | 'HISTORY_SYNC',
): Promise<OrderProjectionOutcome> {
  if (await isShopRedacted(client, storeId)) return { status: 'SKIPPED_SHOP_REDACTED' };
  const externalId = String(order.id);
  const existing = await client.query<{ order_id: string; updated_at: Date; customer_id: string | null }>(
    'SELECT order_id, updated_at, customer_id FROM customer_orders WHERE store_id=$1 AND external_id=$2',
    [storeId, externalId],
  );
  const providerUpdated = new Date(order.date_modified_gmt + 'Z');
  if (existing.rows[0] && existing.rows[0].updated_at >= providerUpdated) {
    return { status: 'STALE', orderId: existing.rows[0].order_id, customerId: existing.rows[0].customer_id };
  }
  let customerId: string | null = null;
  if (order.customer_id && order.customer_id > 0) {
    customerId = await verifiedCustomerFor(client, storeId, order.customer_id);
  }
  const orderId = existing.rows[0]?.order_id ?? createHash('sha256').update('woo-order:' + storeId + ':' + externalId).digest('hex').slice(0, 32);
  const totals = order.total ? { amount: order.total, currencyCode: order.currency } : null;
  await client.query(
    `INSERT INTO customer_orders (order_id, store_id, external_id, customer_id, status, currency, total_amount, provider_updated_at, source, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10, now()))
     ON CONFLICT (store_id, external_id) DO UPDATE SET
       order_id=EXCLUDED.order_id, customer_id=EXCLUDED.customer_id, status=EXCLUDED.status,
       currency=EXCLUDED.currency, total_amount=EXCLUDED.total_amount,
       provider_updated_at=EXCLUDED.provider_updated_at, source=EXCLUDED.source`,
    [orderId, storeId, externalId, customerId, order.status, order.currency, totals ? JSON.stringify(totals) : null, providerUpdated, source, order.date_created_gmt ? new Date(order.date_created_gmt + 'Z') : null],
  );
  if (order.refunds && order.refunds.length > 0) {
    for (const refund of order.refunds) {
      const refundExternalId = String(refund.id);
      const refundExisting = await client.query<{ refund_id: string }>(
        'SELECT refund_id FROM customer_refunds WHERE store_id=$1 AND external_id=$2',
        [storeId, refundExternalId],
      );
      const refundId = refundExisting.rows[0]?.refund_id ?? createHash('sha256').update('woo-refund:' + storeId + ':' + refundExternalId).digest('hex').slice(0, 32);
      const refundTotal = refund.total ? { amount: refund.total, currencyCode: refund.currency } : null;
      await client.query(
        `INSERT INTO customer_refunds (refund_id, store_id, external_id, order_id, customer_id, amount, currency, provider_updated_at, reason, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10, now()))
         ON CONFLICT (store_id, external_id) DO UPDATE SET
           refund_id=EXCLUDED.refund_id, order_id=EXCLUDED.order_id, customer_id=EXCLUDED.customer_id,
           amount=EXCLUDED.amount, currency=EXCLUDED.currency, provider_updated_at=EXCLUDED.provider_updated_at,
           reason=EXCLUDED.reason`,
        [refundId, storeId, refundExternalId, orderId, customerId, refundTotal ? JSON.stringify(refundTotal) : null, refund.currency, new Date(refund.date_created_gmt + 'Z'), refund.reason ?? null, refund.date_created_gmt ? new Date(refund.date_created_gmt + 'Z') : null],
      );
    }
  }
  return { status: 'PROJECTED', orderId, customerId };
}

export async function projectWooCommerceCustomer(
  client: PoolClient,
  storeId: string,
  customer: WooCommerceCustomer | null,
  customerId: number,
  deleted: boolean,
): Promise<'CREATED' | 'UPDATED' | 'DELETED' | 'SKIPPED'> {
  if (deleted) {
    const existing = await client.query<{ customer_id: string }>('SELECT customer_id FROM customers WHERE store_id=$1 AND external_id=$2', [storeId, String(customerId)]);
    if (existing.rows[0]) {
      await client.query("UPDATE customers SET status='erased', erased_at=now() WHERE customer_id=$1", [existing.rows[0].customer_id]);
      return 'DELETED';
    }
    return 'SKIPPED';
  }
  if (!customer) return 'SKIPPED';
  const existing = await client.query<{ customer_id: string }>('SELECT customer_id FROM customers WHERE store_id=$1 AND external_id=$2', [storeId, String(customerId)]);
  if (existing.rows[0]) {
    await client.query(
      "UPDATE customers SET email=$1, first_name=$2, last_name=$3, updated_at=now() WHERE customer_id=$4",
      [customer.email ?? null, customer.first_name ?? null, customer.last_name ?? null, existing.rows[0].customer_id],
    );
    return 'UPDATED';
  }
  const newId = createHash('sha256').update('woo-customer:' + storeId + ':' + customerId).digest('hex').slice(0, 32);
  await client.query(
    "INSERT INTO customers (customer_id, store_id, external_id, email, first_name, last_name, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,'active',now())",
    [newId, storeId, String(customerId), customer.email ?? null, customer.first_name ?? null, customer.last_name ?? null],
  );
  return 'CREATED';
}

export interface WooCommerceSyncDeps {
  admin: WooCommerceAdminReadPort | null;
}

export async function syncWooCommerceOrders(
  pool: Pool,
  storeId: string,
  deps: WooCommerceSyncDeps,
  options: { since?: Date; maxPages?: number; restart?: boolean } = {},
): Promise<{ status: 'COMPLETED' | 'PARTIAL'; pagesProcessed: number; ordersProjected: number; cursor: string | null }> {
  if (!deps.admin) return { status: 'COMPLETED', pagesProcessed: 0, ordersProjected: 0, cursor: null };
  const scopes = await deps.admin.readScopes();
  if (!scopes.ordersReadable) return { status: 'COMPLETED', pagesProcessed: 0, ordersProjected: 0, cursor: null };
  // A restart replays the provider feed from its beginning; no provider write is replayed.
  let cursor: string | null = options.restart ? null : options.since ? options.since.toISOString() : null;
  let pages = 0;
  let projected = 0;
  const maxPages = options.maxPages ?? 10;
  while (pages < maxPages) {
    const page = await deps.admin.listOrdersUpdatedSince(cursor ?? new Date(0).toISOString(), scopes);
    if (!page.orders.length) break;
    await scopedStoreTransaction(pool, storeId, async (client) => {
      for (const order of page.orders) {
        const outcome = await projectWooCommerceOrder(client, storeId, order, 'HISTORY_SYNC');
        if (outcome.status === 'PROJECTED') projected += 1;
      }
    });
    pages += 1;
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return { status: cursor ? 'PARTIAL' : 'COMPLETED', pagesProcessed: pages, ordersProjected: projected, cursor };
}

export async function processWooCommerceWebhookEvent(
  pool: Pool,
  storeId: string,
  inboxId: string,
  deps: WooCommerceSyncDeps,
): Promise<{ status: 'PROCESSED' | 'ALREADY_DONE' | 'NOT_DUE' | 'RETRY_SCHEDULED' | 'DEAD_LETTER' | 'REJECTED'; outcome: string }> {
  const MAX_ATTEMPTS = 5;
  const LEASE_MS = 5 * 60 * 1000;
  const now = new Date();
  const claimed = await scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ event_type: string; payload: string; attempts: number; lease_token: string }>(
      `UPDATE webhook_inbox SET status='processing', attempts=attempts+1, next_attempt_at=NULL,
         lease_token=gen_random_uuid(), lease_expires_at=$6
       WHERE store_id=$1 AND inbox_id=$2 AND provider='woocommerce' AND attempts < $3 AND (
         (status IN ('received','failed') AND (next_attempt_at IS NULL OR next_attempt_at <= $4))
         OR (status = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at <= $5)))
       RETURNING event_type, payload, attempts, lease_token`,
      [storeId, inboxId, MAX_ATTEMPTS, now, now, new Date(now.getTime() + LEASE_MS)],
    );
    if (r.rows[0]) return { claimed: true as const, ...r.rows[0] };
    const current = await client.query<{ status: string; outcome: string | null }>(
      "SELECT status::text, outcome FROM webhook_inbox WHERE store_id=$1 AND inbox_id=$2",
      [storeId, inboxId],
    );
    return { claimed: false as const, status: current.rows[0]?.status ?? 'missing', outcome: current.rows[0]?.outcome ?? null };
  });
  if (!claimed.claimed) {
    if (claimed.status === 'processed' || claimed.status === 'duplicate' || claimed.status === 'missing') {
      return { status: 'ALREADY_DONE', outcome: claimed.outcome ?? '' };
    }
    return { status: 'NOT_DUE', outcome: claimed.outcome ?? '' };
  }
  const leaseToken = claimed.lease_token;
  const fence = async (client: PoolClient) => {
    const held = await client.query("SELECT 1 FROM webhook_inbox WHERE store_id=$1 AND inbox_id=$2 AND status='processing' AND lease_token=$3 FOR UPDATE", [storeId, inboxId, leaseToken]);
    if (!held.rowCount) throw new Error('LEASE_LOST');
  };
  const finish = async (status: 'processed' | 'failed', outcome: string, lastError: string | null, nextAttemptAt: Date | null, terminal = false) =>
    scopedStoreTransaction(pool, storeId, async (client) => {
      const r = await client.query(
        `UPDATE webhook_inbox SET status=$3::webhook_status, outcome=$4, last_error=$5, next_attempt_at=$6,
           attempts=CASE WHEN $7 THEN GREATEST(attempts, $8) ELSE attempts END,
           processed_at=CASE WHEN $3='processed' THEN now() ELSE processed_at END,
           lease_token=NULL, lease_expires_at=NULL
         WHERE store_id=$1 AND inbox_id=$2 AND status='processing' AND lease_token=$9`,
        [storeId, inboxId, status, outcome.slice(0, 120), lastError?.slice(0, 200) ?? null, nextAttemptAt, terminal, MAX_ATTEMPTS, leaseToken],
      );
      return (r.rowCount ?? 0) > 0;
    });
  try {
    const payload = JSON.parse(claimed.payload);
    const topic = payload.topic as string;
    let outcome = '';
    if (topic.startsWith('order.')) {
      if (!deps.admin) { outcome = 'SKIPPED_ADMIN_NOT_CONFIGURED'; }
      else {
        const scopes = await deps.admin.readScopes();
        if (!scopes.ordersReadable) { outcome = 'SKIPPED_LIMITED_SCOPE'; }
        else {
          const orderId = Number(payload.orderId);
          const order = await deps.admin.getOrder(orderId);
          if (!order) { outcome = 'PROVIDER_ORDER_NOT_VISIBLE'; }
          else {
            await scopedStoreTransaction(pool, storeId, async (client) => {
              await fence(client);
              const projected = await projectWooCommerceOrder(client, storeId, order, 'ADMIN_API');
              outcome = projected.status === 'STALE' ? 'STALE_IGNORED' : (projected.status === 'PROJECTED' && projected.customerId) ? 'PROJECTED_ASSOCIATED' : 'PROJECTED_UNASSOCIATED';
            });
          }
        }
      }
    } else if (topic.startsWith('customer.')) {
      if (!deps.admin) { outcome = 'SKIPPED_ADMIN_NOT_CONFIGURED'; }
      else {
        const customerId = Number(payload.customerId);
        const customer = topic === 'customer.deleted' ? null : await deps.admin.getCustomer(customerId);
        await scopedStoreTransaction(pool, storeId, async (client) => {
          await fence(client);
          const result = await projectWooCommerceCustomer(client, storeId, customer, customerId, topic === 'customer.deleted');
          outcome = 'CUSTOMER_' + result;
        });
      }
    } else if (topic.startsWith('refund.')) {
      if (!deps.admin) { outcome = 'SKIPPED_ADMIN_NOT_CONFIGURED'; }
      else {
        const scopes = await deps.admin.readScopes();
        if (!scopes.ordersReadable) { outcome = 'SKIPPED_LIMITED_SCOPE'; }
        else {
          const orderId = Number(payload.orderId);
          const order = await deps.admin.getOrder(orderId);
          if (!order) { outcome = 'PROVIDER_ORDER_NOT_VISIBLE'; }
          else {
            await scopedStoreTransaction(pool, storeId, async (client) => {
              await fence(client);
              const projected = await projectWooCommerceOrder(client, storeId, order, 'ADMIN_API');
               outcome = projected.status === 'STALE' ? 'STALE_IGNORED' : (projected.status === 'PROJECTED' && projected.customerId) ? 'PROJECTED_ASSOCIATED' : 'PROJECTED_UNASSOCIATED';
            });
          }
        }
      }
    } else {
      outcome = 'CATALOG_INVALIDATED';
    }
    if (!(await finish('processed', outcome, null, null))) return { status: 'DEAD_LETTER', outcome: 'LEASE_LOST' };
    return { status: 'PROCESSED', outcome };
  } catch (error) {
    const code = error instanceof Error ? error.message.slice(0, 80) : 'UNKNOWN';
    const retryable = !(error instanceof Error && error.message === 'LEASE_LOST');
    if (!retryable) {
      if (!(await finish('failed', 'REJECTED:' + code, code, null, true))) return { status: 'DEAD_LETTER', outcome: 'LEASE_LOST' };
      return { status: 'REJECTED', outcome: code };
    }
    if (claimed.attempts >= MAX_ATTEMPTS) {
      if (!(await finish('failed', 'DEAD_LETTER', code, null, true))) return { status: 'DEAD_LETTER', outcome: 'LEASE_LOST' };
      return { status: 'DEAD_LETTER', outcome: code };
    }
    const backoffMs = Math.min(30000 * 2 ** Math.max(0, claimed.attempts - 1), 60 * 60 * 1000);
    if (!(await finish('failed', 'RETRY_SCHEDULED', code, new Date(now.getTime() + backoffMs)))) return { status: 'DEAD_LETTER', outcome: 'LEASE_LOST' };
    return { status: 'RETRY_SCHEDULED', outcome: code };
  }
}

export async function listDueWooCommerceWebhookEvents(pool: Pool, storeId: string, limit = 50, now: Date = new Date()): Promise<string[]> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ inbox_id: string }>(
      `SELECT inbox_id FROM webhook_inbox WHERE store_id=$1 AND provider='woocommerce' AND attempts < $2 AND (
        (status IN ('received','failed') AND (next_attempt_at IS NULL OR next_attempt_at <= $3))
        OR (status = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at <= $4)))
       ORDER BY received_at LIMIT $5`,
      [storeId, 5, now, now, Math.min(Math.max(limit, 1), 200)],
    );
    return r.rows.map((x) => x.inbox_id);
  });
}

// Re-export types from admin-api for consumers
export type { WooCommerceAdminReadPort, WooCommerceOrder, WooCommerceCustomer, WooCommerceReadyConfig } from './admin-api.js';
