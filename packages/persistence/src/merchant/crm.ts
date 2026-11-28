import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  LIFECYCLE_MODEL,
  crmNoteCreateRequestSchema,
  customer360Schema,
  customerDirectoryQuerySchema,
  customerDirectoryResponseSchema,
  type Customer360,
  type CustomerDirectoryResponse,
  type CustomerLifecycle,
  type Permission,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { subjectHash } from '../customer/config.js';
import {
  MerchantAccessError,
  can,
  decodeMerchantCursor,
  encodeMerchantCursor,
  iso,
  merchantAudit,
  money,
  normalizeDecimal,
  requirePermission,
  type MerchantPrincipal,
} from './access.js';
import { readSupportCaseSummariesTx } from './support.js';

/**
 * FL10 CRM read services over the FL09 CDP projections (PostgreSQL is the
 * authority). Minimum necessary disclosure: each Customer 360 section is
 * returned only when the merchant role holds the permission AND purpose it
 * serves; restricted sections carry no data. Raw conversations, evidence
 * excerpts and sensitive inferences are never returned. Gift intent is
 * returned separately from personal preferences.
 */

const DIRECTORY_COUNT_CAP = 10_000;
const ORDERS_PAGE = 20;

/** SQL lifecycle expression mirroring `lifecycleOf` (shared model v1). */
export function lifecycleSql(orderCount: string, lastOrderAt: string, asOfParam: string): string {
  const days = `floor(extract(epoch FROM (${asOfParam} - ${lastOrderAt})) / 86400)`;
  return `(CASE
    WHEN COALESCE(${orderCount},0) = 0 OR ${lastOrderAt} IS NULL THEN 'PROSPECT'
    WHEN ${orderCount} = 1 AND ${days} <= ${LIFECYCLE_MODEL.newMaxDays} THEN 'NEW'
    WHEN ${days} <= ${LIFECYCLE_MODEL.activeMaxDays} THEN 'ACTIVE'
    WHEN ${days} <= ${LIFECYCLE_MODEL.atRiskMaxDays} THEN 'AT_RISK'
    ELSE 'LAPSED' END)`;
}

/** Per-customer verified order facts (non-cancelled, non-test), cross-currency counts only. */
export const ORDER_FACTS_LATERAL = `LEFT JOIN LATERAL (
    SELECT count(*)::int AS order_count, max(o.processed_at) AS last_order_at
    FROM customer_orders o
    WHERE o.store_id = c.store_id AND o.customer_id = c.customer_id AND o.cancelled_at IS NULL AND NOT o.test
  ) f ON true`;

const directoryCursorSchema = z.strictObject({ k: z.string().max(64), id: z.uuid() });

interface DirectoryRow {
  customer_id: string;
  created_at: Date;
  shopify_customer_gid: string | null;
  locale: string | null;
  last_seen_at: Date | null;
  account_linked: boolean;
  order_count: number;
  last_order_at: Date | null;
  lifecycle: CustomerLifecycle;
  net_amount: string | null;
  sort_key: string;
}

export async function listCustomers(pool: Pool, principal: MerchantPrincipal, storeId: string, raw: unknown, asOf = new Date()): Promise<CustomerDirectoryResponse> {
  requirePermission(principal, storeId, 'customers:read');
  const query = customerDirectoryQuerySchema.parse(raw);
  if ((query.minNet !== undefined || query.sort === 'net_desc') && !can(principal, 'customers:value')) {
    throw new MerchantAccessError('FORBIDDEN', 'missing customers:value');
  }
  if (query.segmentId && !can(principal, 'segments:read')) throw new MerchantAccessError('FORBIDDEN', 'missing segments:read');
  const showNet = Boolean(query.currency) && can(principal, 'customers:value');

  const params: unknown[] = [storeId, asOf];
  const p = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const where: string[] = [`c.store_id = $1`, `c.status = 'active'`, `$2::timestamptz IS NOT NULL`];
  if (query.q) {
    const q = query.q;
    if (/^\d{1,20}$/.test(q)) {
      where.push(`p.shopify_customer_gid = ${p(`gid://shopify/Customer/${q}`)}`);
    } else if (q.startsWith('#')) {
      where.push(`EXISTS (SELECT 1 FROM customer_orders so WHERE so.store_id = c.store_id AND so.customer_id = c.customer_id AND so.name = ${p(q.slice(0, 64))})`);
    } else if (/^[0-9a-f-]{4,36}$/i.test(q)) {
      where.push(`c.customer_id::text LIKE ${p(`${q.toLowerCase()}%`)}`);
    } else {
      throw new MerchantAccessError('INVALID', 'UNSUPPORTED_SEARCH');
    }
  }
  if (query.language) where.push(`lower(split_part(p.locale, '-', 1)) = ${p(query.language)}`);
  if (query.personalization) {
    where.push(`${query.personalization === 'granted' ? '' : 'NOT '}EXISTS (SELECT 1 FROM marketing_permissions mp WHERE mp.store_id = c.store_id AND mp.customer_id = c.customer_id AND mp.purpose = 'personalization' AND mp.granted)`);
  }
  if (query.marketingEmail) {
    where.push(`${query.marketingEmail === 'granted' ? '' : 'NOT '}EXISTS (SELECT 1 FROM marketing_permissions mp WHERE mp.store_id = c.store_id AND mp.customer_id = c.customer_id AND mp.purpose = 'marketing_email' AND mp.granted)`);
  }
  if (query.segmentId) {
    where.push(`EXISTS (SELECT 1 FROM segment_memberships sm WHERE sm.store_id = c.store_id AND sm.customer_id = c.customer_id AND sm.segment_id = ${p(query.segmentId)})`);
  }
  let netJoin = '';
  if (query.currency) {
    const cur = p(query.currency);
    netJoin = `LEFT JOIN customer_metrics m ON m.store_id = c.store_id AND m.customer_id = c.customer_id AND m.currency = ${cur}`;
    if (query.minNet !== undefined) where.push(`m.net_amount >= ${p(query.minNet)}::numeric`);
    else if (query.sort !== 'net_desc') where.push(`EXISTS (SELECT 1 FROM customer_orders co WHERE co.store_id = c.store_id AND co.customer_id = c.customer_id AND co.currency = ${cur})`);
  }
  const lifecycle = lifecycleSql('f.order_count', 'f.last_order_at', '$2::timestamptz');
  if (query.lifecycle) where.push(`${lifecycle} = ${p(query.lifecycle)}`);

  const sortExpr: Record<typeof query.sort, { expr: string; cast: string }> = {
    last_order_desc: { expr: `COALESCE(f.last_order_at, '-infinity'::timestamptz)`, cast: 'timestamptz' },
    last_seen_desc: { expr: `COALESCE(p.last_seen_at, '-infinity'::timestamptz)`, cast: 'timestamptz' },
    created_desc: { expr: `c.created_at`, cast: 'timestamptz' },
    net_desc: { expr: `COALESCE(m.net_amount, -1)`, cast: 'numeric' },
  };
  const sort = sortExpr[query.sort];
  const filterSql = where.join(' AND ');
  const from = `FROM customers c
    LEFT JOIN customer_profiles p ON p.store_id = c.store_id AND p.customer_id = c.customer_id
    ${ORDER_FACTS_LATERAL}
    ${netJoin}`;

  return scopedStoreTransaction(pool, storeId, async (client) => {
    const cursor = decodeMerchantCursor(query.cursor, directoryCursorSchema);
    const pageWhere = cursor
      ? ` AND (${sort.expr} < ${p(cursor.k)}::${sort.cast} OR (${sort.expr} = $${params.length}::${sort.cast} AND c.customer_id < ${p(cursor.id)}::uuid))`
      : '';
    const limitParam = p(query.limit + 1);
    const rows = await client.query<DirectoryRow>(
      `SELECT c.customer_id, c.created_at, p.shopify_customer_gid, p.locale, p.last_seen_at,
              EXISTS (SELECT 1 FROM customer_identities i WHERE i.store_id = c.store_id AND i.customer_id = c.customer_id) AS account_linked,
              COALESCE(f.order_count, 0) AS order_count, f.last_order_at, ${lifecycle} AS lifecycle,
              ${query.currency ? 'm.net_amount::text' : 'NULL::text'} AS net_amount,
              (${sort.expr})::text AS sort_key
       ${from}
       WHERE ${filterSql}${pageWhere}
       ORDER BY ${sort.expr} DESC, c.customer_id DESC
       LIMIT ${limitParam}`,
      params,
    );
    const countParams = params.slice(0, params.length - (cursor ? 3 : 1));
    const total = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (SELECT 1 ${from} WHERE ${filterSql} LIMIT ${DIRECTORY_COUNT_CAP + 1}) t`,
      countParams,
    );
    const hasMore = rows.rows.length > query.limit;
    const page = rows.rows.slice(0, query.limit);
    const last = page[page.length - 1];
    await merchantAudit(client, principal, 'crm.directory.listed', 'customers', null, { returned: page.length });
    return customerDirectoryResponseSchema.parse({
      items: page.map((r) => ({
        customerId: r.customer_id,
        shopifyCustomerId: r.shopify_customer_gid?.split('/').pop() ?? null,
        locale: r.locale,
        lifecycle: r.lifecycle,
        orderCount: r.order_count,
        lastOrderAt: iso(r.last_order_at),
        lastSeenAt: iso(r.last_seen_at),
        createdAt: r.created_at.toISOString(),
        accountLinked: r.account_linked,
        net: showNet && r.net_amount !== null && query.currency ? money(r.net_amount, query.currency) : null,
      })),
      nextCursor: hasMore && last ? encodeMerchantCursor({ k: last.sort_key, id: last.customer_id }) : null,
      total: { value: Math.min(total.rows[0]?.n ?? 0, DIRECTORY_COUNT_CAP), capped: (total.rows[0]?.n ?? 0) > DIRECTORY_COUNT_CAP },
    });
  });
}

// ---------------------------------------------------------------------------
// Customer 360
// ---------------------------------------------------------------------------

interface OrderRow {
  order_id: string;
  shopify_order_gid: string;
  name: string;
  processed_at: Date;
  financial_status: string | null;
  fulfillment_status: string;
  cancelled_at: Date | null;
  currency: string;
  total_amount: string;
  total_refunded_amount: string;
  item_count: number;
  refunds: { amount: string; created_at: string }[] | null;
}

const ORDER_SELECT = `SELECT o.order_id, o.shopify_order_gid, o.name, o.processed_at, o.financial_status, o.fulfillment_status, o.cancelled_at,
    o.currency, o.total_amount::text, o.total_refunded_amount::text,
    (SELECT COALESCE(sum(i.quantity), 0)::int FROM customer_order_items i WHERE i.store_id = o.store_id AND i.order_id = o.order_id) AS item_count,
    (SELECT json_agg(json_build_object('amount', r.amount::text, 'created_at', r.provider_created_at) ORDER BY r.provider_created_at)
       FROM customer_order_refunds r WHERE r.store_id = o.store_id AND r.order_id = o.order_id) AS refunds
  FROM customer_orders o`;

function toOrderSummary(r: OrderRow) {
  const total = normalizeDecimal(r.total_amount);
  const refunded = normalizeDecimal(r.total_refunded_amount);
  return {
    orderRef: r.shopify_order_gid,
    name: r.name,
    processedAt: r.processed_at.toISOString(),
    financialStatus: r.financial_status,
    fulfillmentStatus: r.fulfillment_status,
    cancelled: r.cancelled_at !== null,
    total: money(total, r.currency),
    refunded: money(refunded, r.currency),
    net: money(subtractDecimal(total, refunded), r.currency),
    itemCount: r.item_count,
    refunds: (r.refunds ?? []).slice(0, 50).map((x) => ({ amount: money(x.amount, r.currency), createdAt: new Date(x.created_at).toISOString() })),
  };
}

/** Exact decimal subtraction via scaled bigint (6 fraction digits). */
export function subtractDecimal(a: string, b: string): string {
  const scale = (v: string) => {
    const [i, f = ''] = normalizeDecimal(v).split('.');
    const neg = i!.startsWith('-');
    const digits = BigInt(`${i!.replace('-', '')}${f.padEnd(6, '0')}`);
    return neg ? -digits : digits;
  };
  const r = scale(a) - scale(b);
  const neg = r < 0n;
  const abs = (neg ? -r : r).toString().padStart(7, '0');
  return normalizeDecimal(`${neg ? '-' : ''}${abs.slice(0, -6)}.${abs.slice(-6)}`);
}

const ordersCursorSchema = z.strictObject({ k: z.string().max(40), id: z.uuid() });

async function readOrdersPageTx(client: PoolClient, storeId: string, customerId: string, cursorRaw?: string) {
  const cursor = decodeMerchantCursor(cursorRaw, ordersCursorSchema);
  const rows = await client.query<OrderRow>(
    `${ORDER_SELECT}
     WHERE o.store_id = $1 AND o.customer_id = $2 AND NOT o.test
       ${cursor ? `AND (o.processed_at < $3::timestamptz OR (o.processed_at = $3::timestamptz AND o.order_id < $4::uuid))` : ''}
     ORDER BY o.processed_at DESC, o.order_id DESC LIMIT ${ORDERS_PAGE + 1}`,
    cursor ? [storeId, customerId, cursor.k, cursor.id] : [storeId, customerId],
  );
  const page = rows.rows.slice(0, ORDERS_PAGE);
  const last = page[page.length - 1];
  return {
    items: page.map(toOrderSummary),
    nextCursor: rows.rows.length > ORDERS_PAGE && last ? encodeMerchantCursor({ k: last.processed_at.toISOString(), id: last.order_id }) : null,
  };
}

function section<T>(principal: MerchantPrincipal, permission: Permission, load: () => Promise<T>) {
  return can(principal, permission)
    ? load().then((data) => ({ access: 'GRANTED' as const, data }))
    : Promise.resolve({ access: 'RESTRICTED' as const, data: null, permission });
}

export async function readCustomer360(pool: Pool, principal: MerchantPrincipal, storeId: string, customerId: string, asOf = new Date()): Promise<Customer360> {
  requirePermission(principal, storeId, 'customers:read');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const base = await client.query<{
      customer_id: string; status: 'active' | 'deleted'; created_at: Date; shopify_customer_gid: string | null; locale: string | null;
      first_verified_at: Date | null; last_seen_at: Date | null; profile_updated_at: Date | null; memory_version: string | null;
      account_linked: boolean; order_count: number; last_order_at: Date | null; lifecycle: CustomerLifecycle;
    }>(
      `SELECT c.customer_id, c.status::text AS status, c.created_at, p.shopify_customer_gid, p.locale, p.first_verified_at, p.last_seen_at,
              p.updated_at AS profile_updated_at, p.memory_version::text,
              EXISTS (SELECT 1 FROM customer_identities i WHERE i.store_id = c.store_id AND i.customer_id = c.customer_id) AS account_linked,
              COALESCE(f.order_count, 0) AS order_count, f.last_order_at, ${lifecycleSql('f.order_count', 'f.last_order_at', '$3::timestamptz')} AS lifecycle
       FROM customers c LEFT JOIN customer_profiles p ON p.store_id = c.store_id AND p.customer_id = c.customer_id
       ${ORDER_FACTS_LATERAL}
       WHERE c.store_id = $1 AND c.customer_id = $2`,
      [storeId, customerId, asOf],
    );
    const b = base.rows[0];
    // Erased customers are not browsable (their records are de-identified).
    if (!b || b.status !== 'active') throw new MerchantAccessError('NOT_FOUND');

    const personalization = await client.query<{ granted: boolean }>(
      `SELECT granted FROM marketing_permissions WHERE store_id = $1 AND customer_id = $2 AND purpose = 'personalization'`,
      [storeId, customerId],
    );
    const personalizationGranted = personalization.rows[0]?.granted === true;

    const ordersPage = await section(principal, 'customers:orders', () => readOrdersPageTx(client, storeId, customerId));
    const lastPurchase = ordersPage.access === 'GRANTED'
      ? { access: 'GRANTED' as const, data: ordersPage.data.items.find((o) => !o.cancelled) ?? null }
      : { access: 'RESTRICTED' as const, data: null, permission: 'customers:orders' as const };

    const value = await section(principal, 'customers:value', async () => {
      const rows = await client.query<{ currency: string; order_count: number; gross_amount: string; refunded_amount: string; net_amount: string; first_order_at: Date | null; last_order_at: Date | null; recency_days: number | null; recency_score: number; frequency_score: number; monetary_score: number; model: string; computed_at: Date }>(
        `SELECT currency, order_count, gross_amount::text, refunded_amount::text, net_amount::text, first_order_at, last_order_at, recency_days,
                recency_score, frequency_score, monetary_score, model, computed_at
         FROM customer_metrics WHERE store_id = $1 AND customer_id = $2 ORDER BY currency LIMIT 20`,
        [storeId, customerId],
      );
      return rows.rows.map((m) => ({
        currency: m.currency,
        orderCount: m.order_count,
        gross: money(m.gross_amount, m.currency),
        refunded: money(m.refunded_amount, m.currency),
        net: money(m.net_amount, m.currency),
        firstOrderAt: iso(m.first_order_at),
        lastOrderAt: iso(m.last_order_at),
        recencyDays: m.recency_days,
        rfm: { r: m.recency_score, f: m.frequency_score, m: m.monetary_score },
        model: m.model,
        computedAt: m.computed_at.toISOString(),
      }));
    });

    const timeline = await section(principal, 'customers:timeline', async () => {
      const rows = await client.query<{ kind: string; ref: string | null; occurred_at: Date }>(
        `SELECT kind, ref, occurred_at FROM customer_timeline WHERE store_id = $1 AND customer_id = $2 ORDER BY occurred_at DESC, event_id DESC LIMIT 50`,
        [storeId, customerId],
      );
      return rows.rows.map((t) => ({ kind: t.kind, ref: t.ref, occurredAt: t.occurred_at.toISOString() }));
    });

    const preferences = await section(principal, 'customers:memory', async () => {
      const rows = await client.query<{ memory_key: string; value: string; scope: string; subject: string; polarity: 'POSITIVE' | 'NEGATIVE' | 'NEUTRAL'; provenance: 'DECLARED' | 'OBSERVED' | 'INFERRED' | 'TRANSACTION' }>(
        `SELECT memory_key, value, scope, subject, polarity, provenance FROM customer_preferences
         WHERE store_id = $1 AND customer_id = $2 AND subject IN ('SELF','GIFT') AND (expires_at IS NULL OR expires_at > $3)
           AND (provenance = 'DECLARED' OR $4::boolean)
         ORDER BY subject, memory_key, value LIMIT 60`,
        [storeId, customerId, asOf, personalizationGranted],
      );
      const toPref = (r: (typeof rows.rows)[number]) => ({ key: r.memory_key, value: r.value, scope: r.scope, polarity: r.polarity, provenance: r.provenance });
      return {
        declared: rows.rows.filter((r) => r.subject === 'SELF' && r.provenance === 'DECLARED').slice(0, 40).map(toPref),
        gift: rows.rows.filter((r) => r.subject === 'GIFT').slice(0, 20).map(toPref),
      };
    });

    const memory = await section(principal, 'customers:memory', async () => {
      if (!personalizationGranted) return { status: 'CONSENT_NOT_GRANTED' as const, records: [] };
      const rows = await client.query<{ memory_id: string; memory_key: string; value: string; scope: string; subject: string; polarity: string; provenance: string; confidence: string; observed_at: Date; expires_at: Date | null; evidence: { kind: string; created_at: string }[] | null }>(
        `SELECT r.memory_id, r.memory_key, r.value, r.scope, r.subject, r.polarity, r.provenance, r.confidence::text, r.observed_at, r.expires_at,
                (SELECT json_agg(json_build_object('kind', e.kind, 'created_at', e.created_at) ORDER BY e.created_at DESC)
                   FROM (SELECT kind, created_at FROM customer_memory_evidence e WHERE e.store_id = r.store_id AND e.memory_id = r.memory_id ORDER BY created_at DESC LIMIT 10) e) AS evidence
         FROM customer_memory_records r
         WHERE r.store_id = $1 AND r.customer_id = $2 AND r.status = 'ACTIVE' AND r.subject <> 'UNKNOWN'
           AND r.provenance IN ('OBSERVED','INFERRED','TRANSACTION') AND (r.expires_at IS NULL OR r.expires_at > $3)
         ORDER BY r.memory_key, r.subject, r.created_at DESC LIMIT 100`,
        [storeId, customerId, asOf],
      );
      return {
        status: 'GRANTED' as const,
        records: rows.rows.map((r) => ({
          memoryId: r.memory_id,
          key: r.memory_key,
          value: r.value,
          scope: r.scope,
          subject: r.subject,
          polarity: r.polarity,
          provenance: r.provenance,
          confidence: Number(r.confidence),
          observedAt: r.observed_at.toISOString(),
          expiresAt: iso(r.expires_at),
          evidence: (r.evidence ?? []).map((e) => ({ kind: e.kind, recordedAt: new Date(e.created_at).toISOString() })),
        })),
      };
    });

    const consent = await section(principal, 'consents:read', async () => {
      const rows = await client.query<{ purpose: string; granted: boolean; version: number; updated_at: Date }>(
        `SELECT purpose::text, granted, version, updated_at FROM marketing_permissions WHERE store_id = $1 AND customer_id = $2`,
        [storeId, customerId],
      );
      const byPurpose = new Map(rows.rows.map((r) => [r.purpose, r]));
      return (['personalization', 'marketing_email', 'marketing_push', 'analytics', 'data_retention'] as const).map((purpose) => {
        const r = byPurpose.get(purpose);
        return { purpose, granted: r ? r.granted : null, version: r?.version ?? 0, updatedAt: iso(r?.updated_at) };
      });
    });

    const sync = await client.query<{ status: string; window_days: number | null; read_all_orders: boolean; coverage_start: Date | null; coverage_end: Date | null; synced_at: Date | null }>(
      `SELECT status, window_days, read_all_orders, coverage_start, coverage_end, synced_at FROM customer_sync_status WHERE store_id = $1 AND sync_key = 'orders_history'`,
      [storeId],
    );
    const metricsAt = await client.query<{ at: Date | null }>(`SELECT max(computed_at) AS at FROM customer_metrics WHERE store_id = $1 AND customer_id = $2`, [storeId, customerId]);
    const s = sync.rows[0];

    const notes = async (category: 'COMMERCIAL' | 'SERVICE') => {
      const rows = await client.query<{ note_id: string; body: string; author_merchant_user_id: string | null; created_at: Date }>(
        `SELECT note_id, body, author_merchant_user_id, created_at FROM customer_notes WHERE store_id = $1 AND customer_id = $2 AND category = $3
         ORDER BY created_at DESC LIMIT 50`,
        [storeId, customerId, category],
      );
      return rows.rows.map((n) => ({ noteId: n.note_id, category, body: n.body, authorMerchantUserId: n.author_merchant_user_id, createdAt: n.created_at.toISOString() }));
    };
    const commercialNotes = await section(principal, 'notes:commercial:read', () => notes('COMMERCIAL'));
    const serviceNotes = await section(principal, 'notes:service:read', () => notes('SERVICE'));
    const supportCases = await section(principal, 'support:read', () => readSupportCaseSummariesTx(client, storeId, { customerId, limit: 50 }));
    const segments = await section(principal, 'segments:read', async () => {
      const rows = await client.query<{ segment_id: string; name: string; revision: number; as_of: Date; stale: boolean }>(
        `SELECT d.segment_id, d.name, m.revision, m.as_of, (d.stale_since IS NOT NULL OR d.current_revision <> m.revision) AS stale
         FROM segment_memberships m JOIN segment_definitions d ON d.store_id = m.store_id AND d.segment_id = m.segment_id
         WHERE m.store_id = $1 AND m.customer_id = $2 AND d.status = 'ACTIVE' ORDER BY d.name LIMIT 100`,
        [storeId, customerId],
      );
      return rows.rows.map((r) => ({ segmentId: r.segment_id, name: r.name, revision: r.revision, evaluatedAt: r.as_of.toISOString(), stale: r.stale }));
    });

    const sectionsGranted = [ordersPage, value, timeline, preferences, memory, consent, commercialNotes, serviceNotes, supportCases, segments].filter((x) => x.access === 'GRANTED').length;
    await merchantAudit(client, principal, 'crm.customer.viewed', 'customer', customerId, { sectionsGranted });

    return customer360Schema.parse({
      generatedAt: new Date().toISOString(),
      identity: {
        customerId: b.customer_id,
        shopifyCustomerId: b.shopify_customer_gid?.split('/').pop() ?? null,
        status: b.status,
        locale: b.locale,
        accountLinked: b.account_linked,
        firstVerifiedAt: iso(b.first_verified_at),
        lastSeenAt: iso(b.last_seen_at),
        createdAt: b.created_at.toISOString(),
        lifecycle: b.lifecycle,
      },
      lastPurchase,
      orders: ordersPage,
      value,
      timeline,
      preferences,
      memory,
      consent,
      coverage: {
        orderHistory: {
          status: s?.status ?? 'NOT_AVAILABLE',
          windowDays: s?.window_days ?? null,
          readAllOrders: s?.read_all_orders ?? false,
          coverageStart: iso(s?.coverage_start),
          coverageEnd: iso(s?.coverage_end),
          syncedAt: iso(s?.synced_at),
        },
        profileUpdatedAt: iso(b.profile_updated_at),
        metricsComputedAt: iso(metricsAt.rows[0]?.at),
        memoryVersion: Number(b.memory_version ?? 0),
      },
      commercialNotes,
      serviceNotes,
      supportCases,
      segments,
    });
  });
}

export async function listCustomerOrdersPage(pool: Pool, principal: MerchantPrincipal, storeId: string, customerId: string, cursor?: string) {
  requirePermission(principal, storeId, 'customers:read', 'customers:orders');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const exists = await client.query(`SELECT 1 FROM customers WHERE store_id = $1 AND customer_id = $2 AND status = 'active'`, [storeId, customerId]);
    if (!exists.rowCount) throw new MerchantAccessError('NOT_FOUND');
    return readOrdersPageTx(client, storeId, customerId, cursor);
  });
}

export async function addCustomerNote(pool: Pool, principal: MerchantPrincipal, storeId: string, customerId: string, raw: unknown) {
  const input = crmNoteCreateRequestSchema.parse(raw);
  requirePermission(principal, storeId, 'customers:read', input.category === 'COMMERCIAL' ? 'notes:commercial:write' : 'notes:service:write');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const exists = await client.query(`SELECT 1 FROM customers WHERE store_id = $1 AND customer_id = $2 AND status = 'active' FOR SHARE`, [storeId, customerId]);
    if (!exists.rowCount) throw new MerchantAccessError('NOT_FOUND');
    const row = await client.query<{ note_id: string; created_at: Date }>(
      `INSERT INTO customer_notes (store_id, customer_id, category, body, author_merchant_user_id) VALUES ($1,$2,$3,$4,$5) RETURNING note_id, created_at`,
      [storeId, customerId, input.category, input.body, principal.merchantUserId],
    );
    await merchantAudit(client, principal, 'crm.note.created', 'customer', customerId, { category: input.category });
    return { noteId: row.rows[0]!.note_id, category: input.category, body: input.body, authorMerchantUserId: principal.merchantUserId, createdAt: row.rows[0]!.created_at.toISOString() };
  });
}

// ---------------------------------------------------------------------------
// Privacy propagation (called inside the FL09 erasure transaction)
// ---------------------------------------------------------------------------

/**
 * Erase CRM/segment/support data for one customer:
 * - notes: deleted (no legal basis to retain);
 * - segment memberships: removed immediately (and dependent segments marked stale by trigger);
 * - support cases: anonymized — conversation + internal notes deleted, subject redacted,
 *   customer link removed; the order link and the content-free audit skeleton remain
 *   (transaction records are retained without the customer association);
 * - audit rows targeting the customer: target id replaced by a store-scoped subject hash.
 */
export async function eraseMerchantCustomerDataTx(client: PoolClient, storeId: string, customerId: string): Promise<{ notes: number; memberships: number; cases: number; audit: number }> {
  // Serialize with in-flight segment evaluations (they hold FOR SHARE on the
  // customer row) so committed memberships are visible and removed here.
  await client.query(`SELECT 1 FROM customers WHERE store_id = $1 AND customer_id = $2 FOR UPDATE`, [storeId, customerId]);
  const notes = await client.query(`DELETE FROM customer_notes WHERE store_id = $1 AND customer_id = $2`, [storeId, customerId]);
  const memberships = await client.query(`DELETE FROM segment_memberships WHERE store_id = $1 AND customer_id = $2`, [storeId, customerId]);
  await client.query(
    `UPDATE segment_definitions SET stale_since = COALESCE(stale_since, now()) WHERE store_id = $1 AND status = 'ACTIVE'`,
    [storeId],
  );
  const cases = await client.query<{ case_id: string }>(`SELECT case_id FROM support_cases WHERE store_id = $1 AND customer_id = $2 FOR UPDATE`, [storeId, customerId]);
  const caseIds = cases.rows.map((r) => r.case_id);
  if (caseIds.length) {
    await client.query(`DELETE FROM support_case_messages WHERE store_id = $1 AND case_id = ANY($2::uuid[])`, [storeId, caseIds]);
    await client.query(`DELETE FROM support_case_internal_notes WHERE store_id = $1 AND case_id = ANY($2::uuid[])`, [storeId, caseIds]);
    await client.query(
      `UPDATE support_cases SET customer_id = NULL, subject = '[redacted]', redacted_at = COALESCE(redacted_at, now()), updated_at = now(),
              status = CASE WHEN status IN ('RESOLVED','CLOSED') THEN status ELSE 'CLOSED' END,
              closed_at = COALESCE(closed_at, now()), version = version + 1
       WHERE store_id = $1 AND case_id = ANY($2::uuid[])`,
      [storeId, caseIds],
    );
    await client.query(
      `INSERT INTO support_case_events (store_id, case_id, kind, actor_kind, detail)
       SELECT $1, unnest($2::uuid[]), 'ERASED', 'SYSTEM', '{}'::jsonb`,
      [storeId, caseIds],
    );
  }
  const audit = await client.query(
    `UPDATE audit_logs SET target_id = $3 WHERE store_id = $1 AND target_type = 'customer' AND target_id = $2`,
    [storeId, customerId, `erased:${subjectHash(storeId, 'CUSTOMER', customerId).slice(0, 32)}`],
  );
  return { notes: notes.rowCount ?? 0, memberships: memberships.rowCount ?? 0, cases: caseIds.length, audit: audit.rowCount ?? 0 };
}
