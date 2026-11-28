import type { Pool, PoolClient } from 'pg';
import {
  MAX_DASHBOARD_WINDOW_DAYS,
  dashboardQuerySchema,
  dashboardResponseSchema,
  type DashboardResponse,
  type MetricKey,
  type MetricStatus,
  type MetricValue,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { SHOPIFY_WEBHOOK_PROVIDER } from '../customer/webhooks.js';
import { MerchantAccessError, can, iso, merchantAudit, normalizeDecimal, requirePermission, type MerchantPrincipal } from './access.js';
import { subtractDecimal } from './crm.js';

/**
 * FL10 business dashboard. Real persisted evidence only:
 * - Orders/revenue/refunds come from Shopify-verified order projections
 *   (FL09 `customer_orders`, non-test). Never from carts or checkouts.
 * - Money metrics are strictly per currency; there is no cross-currency sum.
 * - Checkout preparation is counted separately and never called a sale; the
 *   checkout→sale conversion is NOT_AVAILABLE because no reliable linkage
 *   between a prepared checkout and a Shopify order exists.
 * - Each metric exposes definition, window, currency and coverage, and is
 *   LIMITED_SCOPE / NOT_AVAILABLE when evidence does not cover the window.
 */

const DAY = 86_400_000;

const DEFINITIONS: Record<MetricKey, string> = {
  verified_orders: 'Count of Shopify orders projected from the Admin API (webhooks or history sync), processed in the window, not cancelled, not test orders.',
  gross_revenue: 'Sum of order totals (incl. taxes/shipping as reported by Shopify) of verified non-cancelled orders processed in the window, in this currency only.',
  refunds: 'Sum of refunded amounts recorded on the same verified non-cancelled orders processed in the window (order-cohort basis), in this currency only.',
  net_revenue: 'Gross revenue minus refunds for the same order cohort, in this currency only. Never combined across currencies.',
  average_order_value: 'Gross revenue divided by verified orders for this currency (exact decimal, 6 fraction digits).',
  new_customers: 'Linked customers whose first verified order ever falls in the window. Requires complete order history; otherwise LIMITED_SCOPE (may overcount).',
  returning_customers: 'Linked customers with a verified order in the window whose first verified order is before the window. Requires complete history; otherwise LIMITED_SCOPE.',
  unlinked_orders: 'Verified orders in the window not associated with a verified customer identity (guest or unlinked). Never merged by email.',
  checkout_attempts: 'Shopify checkouts prepared by VAARG (official checkout URL issued) during the window, from durable daily counters. A prepared checkout is not a sale.',
  confirmed_sales: 'Same evidence as verified orders: only Shopify orders count as sales.',
  checkout_preparation_rate: 'Prepared checkouts divided by new visitor sessions started in the window (daily counters). Session-level ratio, not a purchase conversion.',
  checkout_to_sale_conversion: 'Share of prepared checkouts that became Shopify orders. Requires a verifiable checkout→order linkage.',
  customer_retention: 'Share of linked customers who ordered in the previous window of equal length and ordered again in this window.',
};

interface Window {
  from: Date;
  to: Date;
}

function metric(
  key: MetricKey,
  win: Window,
  status: MetricStatus,
  value: string | null,
  unit: MetricValue['unit'],
  currency: string | null,
  coverage: string,
  reason: string | null = null,
): MetricValue {
  return {
    key,
    status,
    unit,
    value: status === 'NOT_AVAILABLE' ? null : value,
    currency,
    window: { from: win.from.toISOString(), to: win.to.toISOString() },
    definition: DEFINITIONS[key],
    coverage: coverage.slice(0, 300),
    reason,
  };
}

function ratio(numerator: number, denominator: number): string | null {
  if (denominator <= 0) return null;
  return normalizeDecimal((Math.round((numerator / denominator) * 1_000_000) / 1_000_000).toFixed(6));
}

export function resolveWindow(raw: unknown, now = new Date()): Window {
  const q = dashboardQuerySchema.parse(raw ?? {});
  const to = q.to ? new Date(q.to) : now;
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * DAY);
  if (!(from < to)) throw new MerchantAccessError('INVALID', 'INVALID_WINDOW');
  if (to.getTime() - from.getTime() > MAX_DASHBOARD_WINDOW_DAYS * DAY) throw new MerchantAccessError('INVALID', 'WINDOW_TOO_LARGE');
  return { from, to };
}

interface OrderCoverage {
  status: MetricStatus;
  note: string;
  reason: string | null;
  fullHistory: boolean;
  coverageStart: Date | null;
}

async function orderCoverage(client: PoolClient, storeId: string, from: Date, hasOrders: boolean): Promise<OrderCoverage> {
  const sync = await client.query<{ status: string; read_all_orders: boolean; coverage_start: Date | null; synced_at: Date | null }>(
    `SELECT status, read_all_orders, coverage_start, synced_at FROM customer_sync_status WHERE store_id = $1 AND sync_key = 'orders_history'`,
    [storeId],
  );
  const s = sync.rows[0];
  if (!s || s.status === 'NOT_CONFIGURED') {
    if (!hasOrders) return { status: 'NOT_AVAILABLE', note: 'No order history synchronization and no verified orders.', reason: 'NO_ORDER_EVIDENCE', fullHistory: false, coverageStart: null };
    return { status: 'LIMITED_SCOPE', note: 'Webhook-only coverage: orders before webhook registration are not included.', reason: 'NO_HISTORY_SYNC', fullHistory: false, coverageStart: null };
  }
  const fullHistory = s.read_all_orders && s.status === 'COMPLETED';
  if (s.coverage_start && s.coverage_start > from) {
    return {
      status: 'LIMITED_SCOPE',
      note: `Verified order history starts ${s.coverage_start.toISOString()} (${s.status}${s.read_all_orders ? '' : ', read_all_orders not granted'}); the window starts earlier.`,
      reason: 'HISTORY_WINDOW_SHORTER_THAN_REQUEST',
      fullHistory,
      coverageStart: s.coverage_start,
    };
  }
  if (s.status === 'FAILED' || s.status === 'RUNNING' || s.status === 'PARTIAL') {
    return { status: 'LIMITED_SCOPE', note: `Order history synchronization is ${s.status}; last sync ${iso(s.synced_at) ?? 'never'}.`, reason: `SYNC_${s.status}`, fullHistory: false, coverageStart: s.coverage_start };
  }
  return { status: 'OK', note: `Order history ${s.status}${s.read_all_orders ? ' (all orders)' : ''} since ${iso(s.coverage_start) ?? 'sync start'}; webhooks keep it current.`, reason: null, fullHistory, coverageStart: s.coverage_start };
}

async function counterCoverage(client: PoolClient, storeId: string, metricName: string, win: Window): Promise<{ value: number; status: MetricStatus; note: string; reason: string | null }> {
  const r = await client.query<{ value: string | null; since: Date | null }>(
    `SELECT (SELECT sum(value) FROM commerce_daily_counters WHERE store_id = $1 AND metric = $2 AND day >= ($3::timestamptz AT TIME ZONE 'UTC')::date AND day < ($4::timestamptz AT TIME ZONE 'UTC')::date + 1)::text AS value,
            (SELECT min(day)::timestamp AT TIME ZONE 'UTC' FROM commerce_daily_counters WHERE store_id = $1 AND metric = $2) AS since`,
    [storeId, metricName, win.from, win.to],
  );
  const since = r.rows[0]?.since ?? null;
  const value = Number(r.rows[0]?.value ?? 0);
  if (!since) return { value: 0, status: 'NOT_AVAILABLE', note: 'No durable counter evidence recorded yet for this store.', reason: 'NO_COUNTER_EVIDENCE' };
  const note = `Daily UTC counters since ${since.toISOString().slice(0, 10)}; partial first/last days are counted whole.`;
  if (since > win.from) return { value, status: 'LIMITED_SCOPE', note, reason: 'COUNTERS_START_AFTER_WINDOW' };
  return { value, status: 'OK', note, reason: null };
}

export async function readMerchantDashboard(
  pool: Pool,
  principal: MerchantPrincipal,
  storeId: string,
  raw: unknown,
  options: { now?: Date; hermesEnabled?: boolean } = {},
): Promise<DashboardResponse> {
  requirePermission(principal, storeId, 'metrics:read');
  const now = options.now ?? new Date();
  const win = resolveWindow(raw, now);
  const currencyFilter = dashboardQuerySchema.parse(raw ?? {}).currency ?? null;
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const perCurrency = await client.query<{ currency: string; orders: number; gross: string; refunded: string; unlinked: number }>(
      `SELECT currency, count(*)::int AS orders, COALESCE(sum(total_amount), 0)::text AS gross, COALESCE(sum(total_refunded_amount), 0)::text AS refunded,
              count(*) FILTER (WHERE customer_id IS NULL)::int AS unlinked
       FROM customer_orders WHERE store_id = $1 AND NOT test AND cancelled_at IS NULL AND processed_at >= $2 AND processed_at < $3
         AND ($4::text IS NULL OR currency = $4)
       GROUP BY currency ORDER BY currency`,
      [storeId, win.from, win.to, currencyFilter],
    );
    const anyOrders = await client.query(`SELECT 1 FROM customer_orders WHERE store_id = $1 AND NOT test LIMIT 1`, [storeId]);
    const coverage = await orderCoverage(client, storeId, win.from, (anyOrders.rowCount ?? 0) > 0);
    const currencies = [...new Set([...perCurrency.rows.map((r) => r.currency), ...(currencyFilter ? [currencyFilter] : [])])].sort();
    const metrics: MetricValue[] = [];

    for (const currency of currencies) {
      const row = perCurrency.rows.find((r) => r.currency === currency) ?? { orders: 0, gross: '0', refunded: '0', unlinked: 0 };
      const gross = normalizeDecimal(row.gross);
      const refunded = normalizeDecimal(row.refunded);
      metrics.push(
        metric('verified_orders', win, coverage.status, String(row.orders), 'COUNT', currency, coverage.note, coverage.reason),
        metric('gross_revenue', win, coverage.status, gross, 'MONEY', currency, coverage.note, coverage.reason),
        metric('refunds', win, coverage.status, refunded, 'MONEY', currency, coverage.note, coverage.reason),
        metric('net_revenue', win, coverage.status, subtractDecimal(gross, refunded), 'MONEY', currency, coverage.note, coverage.reason),
        row.orders > 0
          ? metric('average_order_value', win, coverage.status, normalizeDecimal(divideDecimal(gross, row.orders)), 'MONEY', currency, coverage.note, coverage.reason)
          : metric('average_order_value', win, 'NOT_AVAILABLE', null, 'MONEY', currency, coverage.note, 'NO_ORDERS_IN_WINDOW'),
        metric('unlinked_orders', win, coverage.status, String(row.unlinked), 'COUNT', currency, coverage.note, coverage.reason),
      );
    }
    const totalOrders = perCurrency.rows.reduce((n, r) => n + r.orders, 0);
    metrics.push(metric('confirmed_sales', win, coverage.status, String(totalOrders), 'COUNT', null, `${coverage.note} Count across currencies (no amounts combined).`, coverage.reason));

    // New vs returning customers (cross-currency counts of linked customers).
    const cohort = await client.query<{ new_customers: number; returning_customers: number }>(
      `WITH active AS (
         SELECT DISTINCT customer_id FROM customer_orders
         WHERE store_id = $1 AND NOT test AND cancelled_at IS NULL AND customer_id IS NOT NULL AND processed_at >= $2 AND processed_at < $3
       ), firsts AS (
         SELECT a.customer_id, min(o.processed_at) AS first_at FROM active a
         JOIN customer_orders o ON o.store_id = $1 AND o.customer_id = a.customer_id AND NOT o.test AND o.cancelled_at IS NULL
         GROUP BY a.customer_id
       )
       SELECT count(*) FILTER (WHERE first_at >= $2)::int AS new_customers, count(*) FILTER (WHERE first_at < $2)::int AS returning_customers FROM firsts`,
      [storeId, win.from, win.to],
    );
    const cohortStatus: MetricStatus = coverage.status === 'NOT_AVAILABLE' ? 'NOT_AVAILABLE' : coverage.fullHistory && coverage.status === 'OK' ? 'OK' : 'LIMITED_SCOPE';
    const cohortNote = coverage.fullHistory ? coverage.note : `${coverage.note} First-order detection is limited to the synchronized history.`;
    metrics.push(
      metric('new_customers', win, cohortStatus, String(cohort.rows[0]?.new_customers ?? 0), 'COUNT', null, cohortNote, cohortStatus === 'OK' ? null : 'INCOMPLETE_HISTORY'),
      metric('returning_customers', win, cohortStatus, String(cohort.rows[0]?.returning_customers ?? 0), 'COUNT', null, cohortNote, cohortStatus === 'OK' ? null : 'INCOMPLETE_HISTORY'),
    );

    // Retention: previous window of equal length.
    const length = win.to.getTime() - win.from.getTime();
    const prevFrom = new Date(win.from.getTime() - length);
    const retention = await client.query<{ prior: number; retained: number }>(
      `WITH prior AS (
         SELECT DISTINCT customer_id FROM customer_orders WHERE store_id = $1 AND NOT test AND cancelled_at IS NULL AND customer_id IS NOT NULL AND processed_at >= $2 AND processed_at < $3
       )
       SELECT count(*)::int AS prior,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM customer_orders o WHERE o.store_id = $1 AND o.customer_id = prior.customer_id AND NOT o.test AND o.cancelled_at IS NULL AND o.processed_at >= $3 AND o.processed_at < $4))::int AS retained
       FROM prior`,
      [storeId, prevFrom, win.from, win.to],
    );
    const prior = retention.rows[0]?.prior ?? 0;
    const priorCovered = coverage.coverageStart === null ? coverage.status !== 'NOT_AVAILABLE' && coverage.reason !== 'NO_HISTORY_SYNC' : coverage.coverageStart <= prevFrom;
    if (coverage.status === 'NOT_AVAILABLE') {
      metrics.push(metric('customer_retention', win, 'NOT_AVAILABLE', null, 'RATIO', null, coverage.note, coverage.reason));
    } else if (prior === 0) {
      metrics.push(metric('customer_retention', win, 'NOT_AVAILABLE', null, 'RATIO', null, `Previous window ${prevFrom.toISOString()} – ${win.from.toISOString()} has no linked customers.`, 'NO_PRIOR_CUSTOMERS'));
    } else {
      metrics.push(
        metric('customer_retention', win, priorCovered && coverage.status === 'OK' ? 'OK' : 'LIMITED_SCOPE', ratio(retention.rows[0]?.retained ?? 0, prior), 'RATIO', null,
          `Previous window starts ${prevFrom.toISOString()}. ${coverage.note}`, priorCovered ? coverage.reason : 'PREVIOUS_WINDOW_NOT_COVERED'),
      );
    }

    // Checkout preparation (durable counters) — never equated with a sale.
    const checkouts = await counterCoverage(client, storeId, 'CHECKOUT_PREPARED', win);
    const sessions = await counterCoverage(client, storeId, 'SESSION_STARTED', win);
    metrics.push(metric('checkout_attempts', win, checkouts.status, String(checkouts.value), 'COUNT', null, checkouts.note, checkouts.reason));
    const rateStatus: MetricStatus =
      checkouts.status === 'NOT_AVAILABLE' || sessions.status === 'NOT_AVAILABLE' || sessions.value === 0
        ? 'NOT_AVAILABLE'
        : checkouts.status === 'OK' && sessions.status === 'OK' ? 'OK' : 'LIMITED_SCOPE';
    metrics.push(
      metric('checkout_preparation_rate', win, rateStatus, ratio(checkouts.value, sessions.value), 'RATIO', null, `${checkouts.note} Sessions: ${sessions.note}`,
        rateStatus === 'NOT_AVAILABLE' ? (sessions.value === 0 ? 'NO_SESSIONS_IN_WINDOW' : checkouts.reason ?? sessions.reason) : checkouts.reason ?? sessions.reason),
      metric('checkout_to_sale_conversion', win, 'NOT_AVAILABLE', null, 'RATIO', null,
        'Shopify orders do not carry a verifiable reference to the VAARG checkout preparation; attribution is not inferred.', 'NO_RELIABLE_CHECKOUT_ORDER_LINKAGE'),
    );

    // Operations sections (owner only by purpose).
    const operations = can(principal, 'operations:read');
    const sync = operations
      ? {
          access: 'GRANTED' as const,
          data: (
            await client.query<{ sync_key: string; status: string; window_days: number | null; read_all_orders: boolean; coverage_start: Date | null; coverage_end: Date | null; synced_at: Date | null; last_error_code: string | null }>(
              `SELECT sync_key, status, window_days, read_all_orders, coverage_start, coverage_end, synced_at, last_error_code FROM customer_sync_status WHERE store_id = $1 ORDER BY sync_key LIMIT 20`,
              [storeId],
            )
          ).rows.map((s) => ({
            key: s.sync_key,
            status: s.status,
            windowDays: s.window_days,
            readAllOrders: s.read_all_orders,
            coverageStart: iso(s.coverage_start),
            coverageEnd: iso(s.coverage_end),
            syncedAt: iso(s.synced_at),
            lastErrorCode: s.last_error_code,
          })),
        }
      : { access: 'RESTRICTED' as const, data: null, permission: 'operations:read' as const };

    const webhooks = operations
      ? await (async () => {
          const w = await client.query<{ received: number; processed: number; retry: number; dead: number; in_flight: number; expired: number; oldest: Date | null }>(
            `SELECT count(*)::int AS received,
                    count(*) FILTER (WHERE status = 'processed')::int AS processed,
                    count(*) FILTER (WHERE status IN ('received','failed') AND COALESCE(outcome, '') <> 'DEAD_LETTER')::int AS retry,
                    count(*) FILTER (WHERE outcome = 'DEAD_LETTER')::int AS dead,
                    count(*) FILTER (WHERE status = 'processing' AND lease_expires_at > $4)::int AS in_flight,
                    count(*) FILTER (WHERE status = 'processing' AND (lease_expires_at IS NULL OR lease_expires_at <= $4))::int AS expired,
                    min(received_at) FILTER (WHERE status IN ('received','failed','processing') AND COALESCE(outcome, '') <> 'DEAD_LETTER') AS oldest
             FROM webhook_inbox WHERE store_id = $1 AND provider = $5 AND received_at >= $2 AND received_at < $3`,
            [storeId, win.from, win.to, now, SHOPIFY_WEBHOOK_PROVIDER],
          );
          const r = w.rows[0]!;
          return {
            access: 'GRANTED' as const,
            data: {
              window: { from: win.from.toISOString(), to: win.to.toISOString() },
              received: r.received,
              processed: r.processed,
              retryScheduled: r.retry,
              deadLettered: r.dead,
              inFlight: r.in_flight,
              expiredLeases: r.expired,
              oldestPendingAt: iso(r.oldest),
              definition: 'Shopify webhook deliveries received in the window by durable inbox state. Retry = pending/failed rows awaiting the bounded recovery sweep; expired leases are reclaimed by recovery; dead letters need operator review.',
            },
          };
        })()
      : { access: 'RESTRICTED' as const, data: null, permission: 'operations:read' as const };

    const ai = operations
      ? await (async () => {
          const ledger = await client.query<{ provider: string; limit_usd: string | null; spent_usd: string | null; calls: number; period_start: Date | null }>(
            `SELECT provider, sum(max_cost_usd)::text AS limit_usd, sum(used_cost_usd)::text AS spent_usd, sum(used_requests)::int AS calls, min(created_at) AS period_start
             FROM provider_admission_ledger WHERE store_id = $1 AND expires_at > $2 GROUP BY provider ORDER BY provider`,
            [storeId, now],
          );
          const reserved = await client.query<{ provider: string; reserved: string | null }>(
            `SELECT l.provider, sum(r.reserved_cost_usd)::text AS reserved FROM provider_call_reservations r
             JOIN provider_admission_ledger l ON l.store_id = r.store_id AND l.allocation_id = r.allocation_id
             WHERE r.store_id = $1 AND r.usage_status = 'RESERVED' GROUP BY l.provider`,
            [storeId],
          );
          const usage = await client.query<{ calls: number }>(
            `SELECT count(*)::int AS calls FROM model_usage WHERE store_id = $1 AND recorded_at >= $2 AND recorded_at < $3`,
            [storeId, win.from, win.to],
          );
          const hasEvidence = (ledger.rowCount ?? 0) > 0 || (usage.rows[0]?.calls ?? 0) > 0;
          return {
            access: 'GRANTED' as const,
            data: {
              status: hasEvidence ? ('OK' as const) : ('NOT_AVAILABLE' as const),
              providers: ledger.rows.map((l) => ({
                provider: l.provider,
                periodStart: iso(l.period_start),
                limitUsd: l.limit_usd ? normalizeDecimal(l.limit_usd) : null,
                spentUsd: l.spent_usd ? normalizeDecimal(l.spent_usd) : null,
                reservedUsd: normalizeDecimal(reserved.rows.find((r) => r.provider === l.provider)?.reserved ?? '0'),
                calls: l.calls,
              })),
              usageWindow: { from: win.from.toISOString(), to: win.to.toISOString() },
              modelCalls: usage.rows[0]?.calls ?? 0,
              hermesEnabled: options.hermesEnabled === true,
              definition: 'Store-scoped provider admission allocations (unexpired) with authorized limits, measured spend and open reservations, plus model calls recorded in the window. Provider availability is reported from the runtime configuration; no provider is called.',
              reason: hasEvidence ? null : 'NO_AI_TELEMETRY',
            },
          };
        })()
      : { access: 'RESTRICTED' as const, data: null, permission: 'operations:read' as const };

    await merchantAudit(client, principal, 'metrics.dashboard.viewed', 'dashboard', null, { currencies: currencies.length });
    return dashboardResponseSchema.parse({
      generatedAt: now.toISOString(),
      window: { from: win.from.toISOString(), to: win.to.toISOString() },
      currencies,
      metrics,
      sync,
      webhooks,
      ai,
    });
  });
}

/** Exact decimal ÷ integer (6 fraction digits, half-up). */
export function divideDecimal(amount: string, divisor: number): string {
  if (!Number.isInteger(divisor) || divisor <= 0) throw new Error('INVALID_DIVISOR');
  const [i, f = ''] = normalizeDecimal(amount).split('.');
  const neg = i!.startsWith('-');
  const scaled = BigInt(`${i!.replace('-', '')}${f.padEnd(6, '0')}`);
  const d = BigInt(divisor);
  const q = (scaled * 10n + d * 5n) / (d * 10n);
  const abs = q.toString().padStart(7, '0');
  return normalizeDecimal(`${neg ? '-' : ''}${abs.slice(0, -6)}.${abs.slice(-6)}`);
}
