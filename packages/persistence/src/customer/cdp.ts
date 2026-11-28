import type { Pool, PoolClient } from 'pg';
import {
  computeCurrencyMetrics,
  isCustomerPurposeAllowed,
  type CustomerCurrencyMetrics,
  type CustomerDataPurpose,
  type CustomerIntegrationStatus,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { subjectHash } from './config.js';
import { AdminApiError, type AdminScopeReport, type ProviderOrder, type ShopifyAdminReadPort, type AdminCustomerSnapshot } from './admin-api.js';

/**
 * FL09 CDP projections in PostgreSQL. Shopify is the transaction authority:
 * every projection comes from an authoritative Admin API read, is applied
 * with an out-of-order guard on provider `updatedAt`, and refunds are keyed
 * by Shopify refund id so replays never double count. Orders without a
 * verified customer identity stay unassociated.
 */

export type OrderProjectionOutcome =
  | { status: 'PROJECTED'; orderId: string; customerId: string | null }
  | { status: 'STALE'; orderId: string; customerId: string | null }
  | { status: 'SKIPPED_SHOP_REDACTED' };

async function isTombstoned(client: PoolClient, storeId: string, kind: string, ref: string): Promise<Date | null> {
  const r = await client.query<{ erased_at: Date }>(
    `SELECT erased_at FROM privacy_erasure_tombstones WHERE store_id=$1 AND subject_kind=$2 AND subject_hash=$3`,
    [storeId, kind, subjectHash(storeId, kind, ref)],
  );
  return r.rows[0]?.erased_at ?? null;
}

export async function isShopRedacted(client: PoolClient, storeId: string): Promise<boolean> {
  return (await isTombstoned(client, storeId, 'SHOP', storeId)) !== null;
}

async function verifiedCustomerFor(client: PoolClient, storeId: string, customerGid: string): Promise<string | null> {
  const r = await client.query<{ customer_id: string }>(
    `SELECT c.customer_id FROM customers c
     WHERE c.store_id=$1 AND c.external_id=$2 AND c.status='active' AND c.erased_at IS NULL
       AND EXISTS (SELECT 1 FROM customer_identities i WHERE i.store_id=c.store_id AND i.customer_id=c.customer_id AND i.verified)`,
    [storeId, customerGid],
  );
  return r.rows[0]?.customer_id ?? null;
}

/** Apply one authoritative provider order snapshot inside a store-scoped transaction. */
export async function projectProviderOrder(
  client: PoolClient,
  storeId: string,
  order: ProviderOrder,
  source: 'ADMIN_API' | 'HISTORY_SYNC',
): Promise<OrderProjectionOutcome> {
  if (await isShopRedacted(client, storeId)) return { status: 'SKIPPED_SHOP_REDACTED' };
  // Erased Shopify customers: stale snapshots (updated before erasure) are kept
  // only as anonymous transaction records — never re-linked to a person.
  let customerGid = order.customerGid;
  if (customerGid) {
    const erasedAt = await isTombstoned(client, storeId, 'SHOPIFY_CUSTOMER', customerGid);
    if (erasedAt && Date.parse(order.updatedAt) <= erasedAt.getTime()) customerGid = null;
  }
  const existing = await client.query<{ order_id: string; redacted_at: Date | null; customer_id: string | null }>(
    `SELECT order_id, redacted_at, customer_id FROM customer_orders WHERE store_id=$1 AND shopify_order_gid=$2 FOR UPDATE`,
    [storeId, order.orderGid],
  );
  if (existing.rows[0]?.redacted_at) customerGid = null;
  const customerId = customerGid ? await verifiedCustomerFor(client, storeId, customerGid) : null;
  const upsert = await client.query<{ order_id: string; customer_id: string | null }>(
    `INSERT INTO customer_orders (store_id, shopify_order_gid, shopify_customer_gid, customer_id, name, currency, total_amount,
       subtotal_amount, total_refunded_amount, financial_status, fulfillment_status, return_status, cancelled_at, cancel_reason,
       processed_at, provider_created_at, provider_updated_at, fulfillments, test, source, synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,now())
     ON CONFLICT (store_id, shopify_order_gid) DO UPDATE SET
       shopify_customer_gid=EXCLUDED.shopify_customer_gid,
       customer_id=CASE WHEN customer_orders.redacted_at IS NOT NULL THEN NULL ELSE EXCLUDED.customer_id END,
       name=EXCLUDED.name, currency=EXCLUDED.currency, total_amount=EXCLUDED.total_amount,
       subtotal_amount=EXCLUDED.subtotal_amount, total_refunded_amount=EXCLUDED.total_refunded_amount,
       financial_status=EXCLUDED.financial_status, fulfillment_status=EXCLUDED.fulfillment_status,
       return_status=EXCLUDED.return_status, cancelled_at=EXCLUDED.cancelled_at, cancel_reason=EXCLUDED.cancel_reason,
       processed_at=EXCLUDED.processed_at, provider_updated_at=EXCLUDED.provider_updated_at,
       fulfillments=EXCLUDED.fulfillments, test=EXCLUDED.test, source=EXCLUDED.source, synced_at=now()
     WHERE customer_orders.provider_updated_at <= EXCLUDED.provider_updated_at
     RETURNING order_id, customer_id`,
    [
      storeId, order.orderGid, customerGid, customerId, order.name, order.currency, order.totalAmount,
      order.subtotalAmount, order.totalRefundedAmount, order.financialStatus, order.fulfillmentStatus, order.returnStatus,
      order.cancelledAt, order.cancelReason, order.processedAt, order.createdAt, order.updatedAt,
      JSON.stringify(order.fulfillments.slice(0, 20)), order.test, source,
    ],
  );
  const row = upsert.rows[0];
  if (!row) {
    const current = existing.rows[0]!;
    return { status: 'STALE', orderId: current.order_id, customerId: current.customer_id };
  }
  const orderId = row.order_id;
  const lineIds = order.lines.map((l) => l.lineItemGid);
  await client.query(`DELETE FROM customer_order_items WHERE store_id=$1 AND order_id=$2 AND NOT (line_item_gid = ANY($3::text[]))`, [storeId, orderId, lineIds]);
  for (const line of order.lines) {
    await client.query(
      `INSERT INTO customer_order_items (store_id, line_item_gid, order_id, product_gid, variant_gid, title, variant_title, sku,
         quantity, refundable_quantity, unit_amount, total_amount, currency)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (store_id, line_item_gid) DO UPDATE SET quantity=EXCLUDED.quantity, refundable_quantity=EXCLUDED.refundable_quantity,
         unit_amount=EXCLUDED.unit_amount, total_amount=EXCLUDED.total_amount, title=EXCLUDED.title, variant_title=EXCLUDED.variant_title`,
      [storeId, line.lineItemGid, orderId, line.productGid, line.variantGid, line.title, line.variantTitle, line.sku,
        line.quantity, line.refundableQuantity, line.unitAmount, line.totalAmount, line.currency],
    );
  }
  for (const refund of order.refunds) {
    await client.query(
      `INSERT INTO customer_order_refunds (store_id, refund_gid, order_id, amount, currency, provider_created_at)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (store_id, refund_gid) DO UPDATE SET amount=EXCLUDED.amount`,
      [storeId, refund.refundGid, orderId, refund.amount, refund.currency, refund.createdAt],
    );
  }
  for (const ret of order.returns) {
    await client.query(
      `INSERT INTO customer_order_returns (store_id, return_gid, order_id, name, status) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (store_id, return_gid) DO UPDATE SET status=EXCLUDED.status, name=EXCLUDED.name`,
      [storeId, ret.returnGid, orderId, ret.name, ret.status],
    );
  }
  for (const tx of order.transactions) {
    await client.query(
      `INSERT INTO customer_order_transactions (store_id, transaction_gid, order_id, kind, status, amount, currency, processed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (store_id, transaction_gid) DO UPDATE SET status=EXCLUDED.status, amount=EXCLUDED.amount`,
      [storeId, tx.transactionGid, orderId, tx.kind, tx.status, tx.amount, tx.currency, tx.processedAt],
    );
  }
  if (row.customer_id) {
    const events: [string, string, string, string][] = [['ORDER_PLACED', order.orderGid, `order_placed:${order.orderGid}`, order.processedAt]];
    if (order.cancelledAt) events.push(['ORDER_CANCELLED', order.orderGid, `order_cancelled:${order.orderGid}`, order.cancelledAt]);
    for (const refund of order.refunds) events.push(['ORDER_REFUNDED', refund.refundGid, `order_refunded:${refund.refundGid}`, refund.createdAt]);
    for (const [kind, ref, key, at] of events) {
      await client.query(
        `INSERT INTO customer_timeline (store_id, customer_id, kind, ref, dedupe_key, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (store_id, dedupe_key) DO NOTHING`,
        [storeId, row.customer_id, kind, ref, key, at],
      );
    }
  }
  return { status: 'PROJECTED', orderId, customerId: row.customer_id };
}

/** Deterministic per-currency RFM net of refunds; replaces previous metrics. */
export async function recomputeCustomerMetrics(
  client: PoolClient,
  storeId: string,
  customerId: string,
  asOf: Date = new Date(),
): Promise<CustomerCurrencyMetrics[]> {
  const rows = await client.query<{ shopify_order_gid: string; currency: string; total_amount: string; total_refunded_amount: string; processed_at: Date; cancelled_at: Date | null }>(
    `SELECT shopify_order_gid, currency, total_amount::text, total_refunded_amount::text, processed_at, cancelled_at
     FROM customer_orders WHERE store_id=$1 AND customer_id=$2 AND NOT test AND redacted_at IS NULL`,
    [storeId, customerId],
  );
  const metrics = computeCurrencyMetrics(
    rows.rows.map((r) => ({
      orderRef: r.shopify_order_gid,
      currency: r.currency,
      totalAmount: r.total_amount,
      refundedAmount: r.total_refunded_amount,
      processedAt: r.processed_at.toISOString(),
      cancelled: r.cancelled_at !== null,
    })),
    asOf,
  );
  const coverage = await client.query<{ coverage_start: Date | null }>(
    `SELECT coverage_start FROM customer_sync_status WHERE store_id=$1 AND sync_key='orders_history'`,
    [storeId],
  );
  await client.query(`DELETE FROM customer_metrics WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  for (const m of metrics) {
    await client.query(
      `INSERT INTO customer_metrics (store_id, customer_id, currency, order_count, gross_amount, refunded_amount, net_amount,
         first_order_at, last_order_at, recency_days, recency_score, frequency_score, monetary_score, model, coverage_window_start, computed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [storeId, customerId, m.currency, m.orderCount, m.grossAmount, m.refundedAmount, m.netAmount, m.firstOrderAt, m.lastOrderAt,
        m.recencyDays, m.recencyScore, m.frequencyScore, m.monetaryScore, m.model, coverage.rows[0]?.coverage_start ?? null, asOf],
    );
  }
  return metrics;
}

/** Project a customers/* snapshot only for customers VAARG already knows (no PII stored). */
export async function projectCustomerSnapshot(
  client: PoolClient,
  storeId: string,
  snapshot: AdminCustomerSnapshot | null,
  customerGid: string,
  deleted: boolean,
): Promise<'UPDATED' | 'UNKNOWN_CUSTOMER' | 'STALE'> {
  const state = deleted ? 'DELETED' : (snapshot?.state ?? null);
  const updatedAt = snapshot?.updatedAt ?? new Date().toISOString();
  const r = await client.query(
    `UPDATE customer_profiles SET provider_state=$3, locale=COALESCE($4, locale), provider_updated_at=$5,
       profile_version=profile_version+1, updated_at=now()
     WHERE store_id=$1 AND shopify_customer_gid=$2 AND (provider_updated_at IS NULL OR provider_updated_at <= $5)`,
    [storeId, customerGid, state?.slice(0, 32) ?? null, snapshot?.locale && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(snapshot.locale) ? snapshot.locale : null, updatedAt],
  );
  if (r.rowCount) {
    if (deleted) {
      await client.query(
        `UPDATE customer_account_sessions a SET status='REVOKED', revoked_at=now(), updated_at=now()
         FROM customer_profiles p WHERE p.store_id=a.store_id AND p.customer_id=a.customer_id AND a.store_id=$1
           AND p.shopify_customer_gid=$2 AND a.status IN ('ACTIVE','REAUTH_REQUIRED')`,
        [storeId, customerGid],
      );
    }
    return 'UPDATED';
  }
  const known = await client.query(`SELECT 1 FROM customer_profiles WHERE store_id=$1 AND shopify_customer_gid=$2`, [storeId, customerGid]);
  return known.rowCount ? 'STALE' : 'UNKNOWN_CUSTOMER';
}

// ---------------------------------------------------------------------------
// Historical sync (60-day default coverage)
// ---------------------------------------------------------------------------

export interface OrderHistorySyncResult {
  status: 'COMPLETED' | 'PARTIAL' | 'NOT_CONFIGURED' | 'LIMITED_SCOPE' | 'FAILED';
  pagesProcessed: number;
  ordersProjected: number;
  windowDays: number | null;
  cursor: string | null;
}

async function writeSyncStatus(
  pool: Pool,
  storeId: string,
  values: Partial<{ status: string; windowDays: number | null; readAllOrders: boolean; scopes: string; coverageStart: Date | null; coverageEnd: Date | null; cursor: string | null; pages: number; orders: number; error: string | null; synced: boolean }>,
): Promise<void> {
  await scopedStoreTransaction(pool, storeId, async (client) => {
    await client.query(
      `INSERT INTO customer_sync_status (store_id, sync_key, status, window_days, read_all_orders, granted_scopes, coverage_start, coverage_end,
         cursor, pages_processed, orders_projected, last_error_code, attempts, synced_at, updated_at)
       VALUES ($1,'orders_history',$2,$3,COALESCE($4,false),COALESCE($5,''),$6,$7,$8,COALESCE($9,0),COALESCE($10,0),$11,1,CASE WHEN $12 THEN now() END,now())
       ON CONFLICT (store_id, sync_key) DO UPDATE SET
         status=COALESCE($2, customer_sync_status.status),
         window_days=CASE WHEN $13 THEN $3 ELSE customer_sync_status.window_days END,
         read_all_orders=COALESCE($4, customer_sync_status.read_all_orders),
         granted_scopes=COALESCE($5, customer_sync_status.granted_scopes),
         coverage_start=CASE WHEN $14 THEN $6 ELSE customer_sync_status.coverage_start END,
         coverage_end=CASE WHEN $15 THEN $7 ELSE customer_sync_status.coverage_end END,
         cursor=CASE WHEN $16 THEN $8 ELSE customer_sync_status.cursor END,
         pages_processed=customer_sync_status.pages_processed + COALESCE($9,0),
         orders_projected=customer_sync_status.orders_projected + COALESCE($10,0),
         last_error_code=$11,
         attempts=customer_sync_status.attempts + 1,
         synced_at=CASE WHEN $12 THEN now() ELSE customer_sync_status.synced_at END,
         updated_at=now()`,
      [
        storeId, values.status ?? 'RUNNING', values.windowDays ?? null, values.readAllOrders ?? null, values.scopes ?? null,
        values.coverageStart ?? null, values.coverageEnd ?? null, values.cursor ?? null, values.pages ?? null, values.orders ?? null,
        values.error ?? null, values.synced === true, 'windowDays' in values, 'coverageStart' in values, 'coverageEnd' in values, 'cursor' in values,
      ],
    );
  });
}

export async function readOrderSyncStatus(pool: Pool, storeId: string) {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ status: string; window_days: number | null; read_all_orders: boolean; cursor: string | null; coverage_start: Date | null; coverage_end: Date | null; synced_at: Date | null; last_error_code: string | null; granted_scopes: string }>(
      `SELECT status, window_days, read_all_orders, cursor, coverage_start, coverage_end, synced_at, last_error_code, granted_scopes
       FROM customer_sync_status WHERE store_id=$1 AND sync_key='orders_history'`,
      [storeId],
    );
    return r.rows[0] ?? null;
  });
}

/**
 * Bounded, resumable order history sync. Coverage is honest: 60 days unless
 * read_all_orders is both granted and operator-approved. Cursors persist per
 * page; transient provider errors leave PARTIAL status and are rethrown so the
 * orchestrator retries with backoff.
 */
export async function syncOrderHistory(
  pool: Pool,
  admin: ShopifyAdminReadPort | null,
  storeId: string,
  options: { maxPages?: number; restart?: boolean; now?: Date } = {},
): Promise<OrderHistorySyncResult> {
  if (!admin) {
    await writeSyncStatus(pool, storeId, { status: 'NOT_CONFIGURED', error: 'ADMIN_NOT_CONFIGURED' });
    return { status: 'NOT_CONFIGURED', pagesProcessed: 0, ordersProjected: 0, windowDays: null, cursor: null };
  }
  const now = options.now ?? new Date();
  let scopes: AdminScopeReport;
  try {
    scopes = await admin.readScopes();
  } catch (error) {
    if (error instanceof AdminApiError && !error.retryable) {
      await writeSyncStatus(pool, storeId, { status: error.code === 'LIMITED_SCOPE' ? 'LIMITED_SCOPE' : 'FAILED', error: error.code });
      return { status: error.code === 'LIMITED_SCOPE' ? 'LIMITED_SCOPE' : 'FAILED', pagesProcessed: 0, ordersProjected: 0, windowDays: null, cursor: null };
    }
    throw error;
  }
  if (!scopes.ordersReadable) {
    await writeSyncStatus(pool, storeId, { status: 'LIMITED_SCOPE', scopes: scopes.scopes.join(','), error: 'READ_ORDERS_NOT_GRANTED' });
    return { status: 'LIMITED_SCOPE', pagesProcessed: 0, ordersProjected: 0, windowDays: null, cursor: null };
  }
  const since = scopes.windowDays === null ? new Date(0) : new Date(now.getTime() - scopes.windowDays * 86_400_000);
  const previous = await readOrderSyncStatus(pool, storeId);
  let cursor = options.restart ? null : (previous?.status === 'COMPLETED' ? null : previous?.cursor ?? null);
  await writeSyncStatus(pool, storeId, {
    status: 'RUNNING', windowDays: scopes.windowDays, readAllOrders: scopes.fullHistory, scopes: scopes.scopes.join(','),
    coverageStart: since, error: null,
  });
  let pages = 0;
  let projected = 0;
  const maxPages = options.maxPages ?? 10;
  try {
    while (pages < maxPages) {
      const page = await admin.listOrdersUpdatedSince(since.toISOString(), cursor, scopes);
      const affected = new Set<string>();
      await scopedStoreTransaction(pool, storeId, async (client) => {
        for (const order of page.orders) {
          const outcome = await projectProviderOrder(client, storeId, order, 'HISTORY_SYNC');
          if (outcome.status === 'PROJECTED') projected += 1;
          if (outcome.status !== 'SKIPPED_SHOP_REDACTED' && outcome.customerId) affected.add(outcome.customerId);
        }
        for (const customerId of affected) await recomputeCustomerMetrics(client, storeId, customerId, now);
      });
      pages += 1;
      cursor = page.nextCursor;
      await writeSyncStatus(pool, storeId, { cursor, pages: 1, orders: page.orders.length });
      if (!cursor) break;
    }
  } catch (error) {
    const code = error instanceof AdminApiError ? error.code : 'SYNC_FAILED';
    await writeSyncStatus(pool, storeId, { status: code === 'LIMITED_SCOPE' ? 'LIMITED_SCOPE' : 'PARTIAL', error: code });
    if (error instanceof AdminApiError && !error.retryable) {
      return { status: code === 'LIMITED_SCOPE' ? 'LIMITED_SCOPE' : 'FAILED', pagesProcessed: pages, ordersProjected: projected, windowDays: scopes.windowDays, cursor };
    }
    throw error;
  }
  const complete = cursor === null;
  await writeSyncStatus(pool, storeId, {
    status: complete ? 'COMPLETED' : 'PARTIAL',
    ...(complete ? { coverageEnd: now, cursor: null } : {}),
    synced: complete,
    error: null,
  });
  return { status: complete ? 'COMPLETED' : 'PARTIAL', pagesProcessed: pages, ordersProjected: projected, windowDays: scopes.windowDays, cursor };
}

// ---------------------------------------------------------------------------
// Reusable read services (FL10 support/dashboard foundations; no dashboard here)
// ---------------------------------------------------------------------------

export interface CustomerPermissions {
  accountActive: boolean;
  personalization: boolean | null;
  marketingEmail: boolean | null;
  marketingPush: boolean | null;
}

export async function readCustomerPermissions(client: PoolClient, storeId: string, customerId: string): Promise<CustomerPermissions> {
  const c = await client.query<{ status: string; erased_at: Date | null }>(
    `SELECT status, erased_at FROM customers WHERE store_id=$1 AND customer_id=$2`,
    [storeId, customerId],
  );
  const perms = await client.query<{ purpose: string; granted: boolean }>(
    `SELECT purpose::text, granted FROM marketing_permissions WHERE store_id=$1 AND customer_id=$2`,
    [storeId, customerId],
  );
  const get = (p: string) => perms.rows.find((r) => r.purpose === p)?.granted ?? null;
  return {
    accountActive: c.rows[0]?.status === 'active' && !c.rows[0]?.erased_at,
    personalization: get('personalization'),
    marketingEmail: get('marketing_email'),
    marketingPush: get('marketing_push'),
  };
}

export class CdpPurposeDeniedError extends Error {
  constructor(readonly purpose: CustomerDataPurpose) {
    super(`CDP_PURPOSE_DENIED:${purpose}`);
  }
}

export interface CustomerCdpSnapshot {
  customerId: string;
  shopifyCustomerGid: string | null;
  memoryVersion: number;
  metrics: CustomerCurrencyMetrics[];
  orderCount: number;
  coverage: { status: CustomerIntegrationStatus | 'RUNNING' | 'PARTIAL' | 'COMPLETED' | 'FAILED'; windowDays: number | null; syncedAt: string | null } | null;
}

/** Purpose-checked CDP read for application services (FL10 support reuses this). */
export async function readCustomerCdpSnapshot(
  pool: Pool,
  storeId: string,
  customerId: string,
  purpose: CustomerDataPurpose,
): Promise<CustomerCdpSnapshot> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const permissions = await readCustomerPermissions(client, storeId, customerId);
    if (!isCustomerPurposeAllowed(purpose, permissions)) throw new CdpPurposeDeniedError(purpose);
    const profile = await client.query<{ shopify_customer_gid: string; memory_version: string }>(
      `SELECT shopify_customer_gid, memory_version::text FROM customer_profiles WHERE store_id=$1 AND customer_id=$2`,
      [storeId, customerId],
    );
    const metrics = await client.query<{
      currency: string; order_count: number; gross_amount: string; refunded_amount: string; net_amount: string; first_order_at: Date | null;
      last_order_at: Date | null; recency_days: number | null; recency_score: number; frequency_score: number; monetary_score: number; model: string;
    }>(
      `SELECT currency, order_count, gross_amount::text, refunded_amount::text, net_amount::text, first_order_at, last_order_at, recency_days,
              recency_score, frequency_score, monetary_score, model
       FROM customer_metrics WHERE store_id=$1 AND customer_id=$2 ORDER BY currency`,
      [storeId, customerId],
    );
    const count = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM customer_orders WHERE store_id=$1 AND customer_id=$2`,
      [storeId, customerId],
    );
    const coverage = await client.query<{ status: string; window_days: number | null; synced_at: Date | null }>(
      `SELECT status, window_days, synced_at FROM customer_sync_status WHERE store_id=$1 AND sync_key='orders_history'`,
      [storeId],
    );
    const trim = (v: string) => v.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    return {
      customerId,
      shopifyCustomerGid: profile.rows[0]?.shopify_customer_gid ?? null,
      memoryVersion: Number(profile.rows[0]?.memory_version ?? 0),
      metrics: metrics.rows.map((m) => ({
        currency: m.currency,
        orderCount: m.order_count,
        grossAmount: trim(m.gross_amount),
        refundedAmount: trim(m.refunded_amount),
        netAmount: trim(m.net_amount),
        firstOrderAt: m.first_order_at?.toISOString() ?? null,
        lastOrderAt: m.last_order_at?.toISOString() ?? null,
        recencyDays: m.recency_days,
        recencyScore: m.recency_score,
        frequencyScore: m.frequency_score,
        monetaryScore: m.monetary_score,
        model: m.model as CustomerCurrencyMetrics['model'],
      })),
      orderCount: Number(count.rows[0]?.n ?? 0),
      coverage: coverage.rows[0]
        ? {
            status: coverage.rows[0].status as NonNullable<CustomerCdpSnapshot['coverage']>['status'],
            windowDays: coverage.rows[0].window_days,
            syncedAt: coverage.rows[0].synced_at?.toISOString() ?? null,
          }
        : null,
    };
  });
}

/** Verified-customer projected orders (used when the Customer Account API is unavailable). */
export async function listProjectedCustomerOrders(pool: Pool, storeId: string, customerId: string, limit = 20) {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ shopify_order_gid: string; name: string; processed_at: Date; financial_status: string | null; fulfillment_status: string; cancelled_at: Date | null; currency: string; total_amount: string; total_refunded_amount: string; fulfillments: unknown; synced_at: Date }>(
      `SELECT shopify_order_gid, name, processed_at, financial_status, fulfillment_status, cancelled_at, currency, total_amount::text,
              total_refunded_amount::text, fulfillments, synced_at
       FROM customer_orders WHERE store_id=$1 AND customer_id=$2 AND redacted_at IS NULL ORDER BY processed_at DESC LIMIT $3`,
      [storeId, customerId, Math.min(Math.max(limit, 1), 50)],
    );
    return r.rows;
  });
}
