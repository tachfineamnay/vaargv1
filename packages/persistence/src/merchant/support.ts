import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  POLICY_DEPENDENT_CATEGORIES,
  SUPPORT_TRANSITIONS,
  canTransitionSupportCase,
  customerSupportCaseViewSchema,
  customerSupportCreateRequestSchema,
  customerSupportEscalateRequestSchema,
  customerSupportListResponseSchema,
  customerSupportReopenRequestSchema,
  merchantSupportCaseViewSchema,
  merchantSupportCreateRequestSchema,
  merchantSupportInboxResponseSchema,
  supportAssignRequestSchema,
  supportCaseSummarySchema,
  supportInboxQuerySchema,
  supportInternalNoteRequestSchema,
  supportProposalConfirmationSchema,
  supportProposalPayloadSchema,
  supportProposalViewSchema,
  supportReplyRequestSchema,
  supportTransitionRequestSchema,
  supportUpdateRequestSchema,
  toShopifyGid,
  type CustomerSupportCaseView,
  type MerchantSupportCaseView,
  type PolicyResolution,
  type SupportCaseCategory,
  type SupportCaseStatus,
  type SupportCaseSummary,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { payloadHash } from '../services/idempotency.js';
import {
  MerchantAccessError,
  can,
  decodeMerchantCursor,
  encodeMerchantCursor,
  iso,
  merchantAudit,
  money,
  requirePermission,
  type MerchantPrincipal,
} from './access.js';
import { resolveVerifiedPolicyTx } from './policies.js';

/**
 * FL10 support/SAV. Invariants:
 * - Customer access is derived ONLY from the verified customer id resolved by
 *   the API from the session (never from an order number or email).
 * - Order association requires the order to be linked to that customer.
 * - Customer-facing reads never touch `support_case_internal_notes`.
 * - Strict state machine, optimistic versions, idempotent creation/replies.
 * - Policy-dependent requests without a VERIFIED policy are escalated to a
 *   human; VAARG never states eligibility, deadlines, refunds or promises.
 * - No Shopify mutation (refund/cancel/return) is ever executed.
 */

export const SUPPORT_RESOLVED_AUTO_CLOSE_DAYS = 14;
export function supportClosedRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.SUPPORT_CLOSED_RETENTION_DAYS ?? 180);
  return Number.isInteger(raw) && raw >= 30 && raw <= 3650 ? raw : 180;
}

/** Stable codes for system messages; UIs localize them (no generated promises). */
export const SUPPORT_SYSTEM_MESSAGES = Object.freeze({
  POLICY_ESCALATED: 'system:policy_escalated',
  ESCALATED: 'system:escalated',
  REOPENED: 'system:reopened',
  RESOLVED: 'system:resolved',
});

interface CaseRow {
  case_id: string;
  case_number: string;
  customer_id: string | null;
  order_id: string | null;
  subject: string;
  category: SupportCaseCategory;
  priority: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
  status: SupportCaseStatus;
  escalated: boolean;
  origin: 'CUSTOMER' | 'MERCHANT' | 'AGENT_CONFIRMED';
  assignee_merchant_user_id: string | null;
  policy_kind: string | null;
  policy_id: string | null;
  policy_status: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  last_customer_message_at: Date | null;
  redacted_at: Date | null;
  order_gid: string | null;
}

const CASE_COLUMNS = `c.case_id, c.case_number::text, c.customer_id, c.order_id, c.subject, c.category, c.priority, c.status, c.escalated, c.origin,
  c.assignee_merchant_user_id, c.policy_kind, c.policy_id, c.policy_status, c.version, c.created_at, c.updated_at, c.last_customer_message_at,
  c.redacted_at, o.shopify_order_gid AS order_gid`;
const CASE_FROM = `support_cases c LEFT JOIN customer_orders o ON o.store_id = c.store_id AND o.order_id = c.order_id`;

function toSummary(r: CaseRow): SupportCaseSummary {
  return supportCaseSummarySchema.parse({
    caseId: r.case_id,
    caseNumber: Number(r.case_number),
    subject: r.subject,
    category: r.category,
    priority: r.priority,
    status: r.status,
    escalated: r.escalated,
    origin: r.origin,
    assigneeMerchantUserId: r.assignee_merchant_user_id,
    customerId: r.customer_id,
    orderRef: r.order_gid,
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    lastCustomerMessageAt: iso(r.last_customer_message_at),
  });
}
const customerSummary = (r: CaseRow) => {
  const { assigneeMerchantUserId: _a, customerId: _c, ...rest } = toSummary(r);
  return rest;
};

async function event(
  client: PoolClient,
  storeId: string,
  caseId: string,
  kind: string,
  actor: { kind: 'CUSTOMER' | 'MERCHANT' | 'SYSTEM' | 'AGENT_CONFIRMED'; merchantUserId?: string | null },
  from: SupportCaseStatus | null = null,
  to: SupportCaseStatus | null = null,
  detail: Record<string, string | number | boolean | null> = {},
): Promise<void> {
  await client.query(
    `INSERT INTO support_case_events (store_id, case_id, kind, actor_kind, actor_merchant_user_id, from_status, to_status, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
    [storeId, caseId, kind, actor.kind, actor.merchantUserId ?? null, from, to, JSON.stringify(detail)],
  );
}

async function insertMessage(
  client: PoolClient,
  storeId: string,
  caseId: string,
  authorKind: 'CUSTOMER' | 'MERCHANT' | 'SYSTEM',
  body: string,
  idempotencyKey: string,
  merchantUserId: string | null = null,
): Promise<{ messageId: string; created: boolean }> {
  const inserted = await client.query<{ message_id: string }>(
    `INSERT INTO support_case_messages (store_id, case_id, author_kind, author_merchant_user_id, body, idempotency_key)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (store_id, case_id, idempotency_key) DO NOTHING RETURNING message_id`,
    [storeId, caseId, authorKind, merchantUserId, body, idempotencyKey],
  );
  if (inserted.rows[0]) return { messageId: inserted.rows[0].message_id, created: true };
  const existing = await client.query<{ message_id: string; body: string }>(
    `SELECT message_id, body FROM support_case_messages WHERE store_id = $1 AND case_id = $2 AND idempotency_key = $3`,
    [storeId, caseId, idempotencyKey],
  );
  if (existing.rows[0]?.body !== body) throw new MerchantAccessError('CONFLICT', 'IDEMPOTENCY_KEY_REUSED');
  return { messageId: existing.rows[0].message_id, created: false };
}

async function lockCase(client: PoolClient, storeId: string, caseId: string): Promise<CaseRow | null> {
  const row = await client.query<CaseRow>(`SELECT ${CASE_COLUMNS} FROM ${CASE_FROM} WHERE c.store_id = $1 AND c.case_id = $2 FOR UPDATE OF c`, [storeId, caseId]);
  return row.rows[0] ?? null;
}

async function bump(client: PoolClient, storeId: string, caseId: string, set: string, params: unknown[] = []): Promise<void> {
  await client.query(`UPDATE support_cases SET ${set}${set ? ', ' : ''}version = version + 1, updated_at = now() WHERE store_id = $1 AND case_id = $2`, [storeId, caseId, ...params]);
}

// ---------------------------------------------------------------------------
// Creation (shared by customer, merchant and confirmed agent proposals)
// ---------------------------------------------------------------------------

interface CreateCaseInput {
  customerId: string;
  category: SupportCaseCategory;
  priority?: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
  subject: string;
  message: string;
  orderGid: string | null;
  origin: 'CUSTOMER' | 'MERCHANT' | 'AGENT_CONFIRMED';
  idempotencyKey: string;
  merchantUserId?: string | null;
}

async function createCaseTx(client: PoolClient, storeId: string, input: CreateCaseInput): Promise<{ caseId: string; created: boolean }> {
  const fingerprint = payloadHash({ c: input.customerId, k: input.category, s: input.subject, m: input.message, o: input.orderGid });
  const existing = await client.query<{ case_id: string; customer_id: string | null; fingerprint: string | null }>(
    `SELECT c.case_id, c.customer_id, (SELECT e.detail->>'fingerprint' FROM support_case_events e WHERE e.store_id = c.store_id AND e.case_id = c.case_id AND e.kind = 'CREATED' LIMIT 1) AS fingerprint
     FROM support_cases c WHERE c.store_id = $1 AND c.idempotency_key = $2`,
    [storeId, input.idempotencyKey],
  );
  if (existing.rows[0]) {
    if (existing.rows[0].customer_id !== input.customerId || existing.rows[0].fingerprint !== fingerprint) {
      throw new MerchantAccessError('CONFLICT', 'IDEMPOTENCY_KEY_REUSED');
    }
    return { caseId: existing.rows[0].case_id, created: false };
  }
  const customer = await client.query<{ locale: string | null }>(
    `SELECT p.locale FROM customers c LEFT JOIN customer_profiles p ON p.store_id = c.store_id AND p.customer_id = c.customer_id
     WHERE c.store_id = $1 AND c.customer_id = $2 AND c.status = 'active' FOR SHARE OF c`,
    [storeId, input.customerId],
  );
  if (!customer.rows[0]) throw new MerchantAccessError('NOT_FOUND', 'CUSTOMER_NOT_FOUND');
  let orderId: string | null = null;
  if (input.orderGid) {
    // Authorization: the order must be linked to THIS verified customer.
    const order = await client.query<{ order_id: string }>(
      `SELECT order_id FROM customer_orders WHERE store_id = $1 AND shopify_order_gid = $2 AND customer_id = $3`,
      [storeId, input.orderGid, input.customerId],
    );
    if (!order.rows[0]) throw new MerchantAccessError('NOT_FOUND', 'ORDER_NOT_AUTHORIZED');
    orderId = order.rows[0].order_id;
  }
  const policyKind = POLICY_DEPENDENT_CATEGORIES[input.category] ?? null;
  const policy = policyKind ? await resolveVerifiedPolicyTx(client, storeId, policyKind, customer.rows[0].locale) : null;
  const escalate = policy?.status === 'MISSING';
  const number = await client.query<{ last_number: string }>(
    `INSERT INTO support_case_counters (store_id, last_number) VALUES ($1, 1)
     ON CONFLICT (store_id) DO UPDATE SET last_number = support_case_counters.last_number + 1 RETURNING last_number::text`,
    [storeId],
  );
  const inserted = await client.query<{ case_id: string }>(
    `INSERT INTO support_cases (store_id, case_number, customer_id, order_id, subject, category, priority, status, escalated, escalation_reason,
       origin, policy_kind, policy_id, policy_status, idempotency_key, last_customer_message_at)
     VALUES ($1,$2::bigint,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     ON CONFLICT (store_id, idempotency_key) DO NOTHING RETURNING case_id`,
    [
      storeId, number.rows[0]!.last_number, input.customerId, orderId, input.subject, input.category, input.priority ?? 'NORMAL',
      escalate ? 'ESCALATED' : 'OPEN', escalate, escalate ? 'POLICY_UNVERIFIED' : null, input.origin, policyKind,
      policy?.status === 'VERIFIED' ? policy.policy.policyId : null, policy?.status ?? null, input.idempotencyKey,
      input.origin === 'MERCHANT' ? null : new Date(),
    ],
  );
  if (!inserted.rows[0]) return createCaseTx(client, storeId, input);
  const caseId = inserted.rows[0].case_id;
  const actorKind = input.origin === 'MERCHANT' ? 'MERCHANT' : input.origin === 'AGENT_CONFIRMED' ? 'AGENT_CONFIRMED' : 'CUSTOMER';
  await insertMessage(client, storeId, caseId, input.origin === 'MERCHANT' ? 'MERCHANT' : 'CUSTOMER', input.message, 'initial', input.origin === 'MERCHANT' ? input.merchantUserId ?? null : null);
  await event(client, storeId, caseId, 'CREATED', { kind: actorKind, merchantUserId: input.merchantUserId ?? null }, null, escalate ? 'ESCALATED' : 'OPEN', {
    fingerprint,
    category: input.category,
    orderLinked: orderId !== null,
  });
  if (escalate) {
    await insertMessage(client, storeId, caseId, 'SYSTEM', SUPPORT_SYSTEM_MESSAGES.POLICY_ESCALATED, 'system:policy');
    await event(client, storeId, caseId, 'ESCALATED', { kind: 'SYSTEM' }, 'OPEN', 'ESCALATED', { reason: 'POLICY_UNVERIFIED' });
  }
  return { caseId, created: true };
}

async function currentPolicyFor(client: PoolClient, storeId: string, r: CaseRow, locale: string | null): Promise<PolicyResolution | null> {
  if (!r.policy_kind) return null;
  return resolveVerifiedPolicyTx(client, storeId, r.policy_kind as 'RETURN' | 'REFUND' | 'SHIPPING' | 'WARRANTY', locale);
}

async function orderContext(client: PoolClient, storeId: string, orderId: string | null, customerId: string | null) {
  if (!orderId || !customerId) return null;
  const row = await client.query<{ shopify_order_gid: string; name: string; processed_at: Date; financial_status: string | null; fulfillment_status: string; cancelled_at: Date | null; currency: string; total_amount: string; total_refunded_amount: string }>(
    `SELECT shopify_order_gid, name, processed_at, financial_status, fulfillment_status, cancelled_at, currency, total_amount::text, total_refunded_amount::text
     FROM customer_orders WHERE store_id = $1 AND order_id = $2 AND customer_id = $3`,
    [storeId, orderId, customerId],
  );
  const o = row.rows[0];
  if (!o) return null;
  return {
    orderRef: o.shopify_order_gid,
    name: o.name,
    processedAt: o.processed_at.toISOString(),
    financialStatus: o.financial_status,
    fulfillmentStatus: o.fulfillment_status,
    cancelled: o.cancelled_at !== null,
    total: money(o.total_amount, o.currency),
    refunded: money(o.total_refunded_amount, o.currency),
  };
}

async function readMessages(client: PoolClient, storeId: string, caseId: string) {
  const rows = await client.query<{ message_id: string; author_kind: 'CUSTOMER' | 'MERCHANT' | 'SYSTEM'; body: string; created_at: Date }>(
    `SELECT message_id, author_kind, body, created_at FROM support_case_messages WHERE store_id = $1 AND case_id = $2 ORDER BY created_at, message_id LIMIT 200`,
    [storeId, caseId],
  );
  return rows.rows.map((m) => ({ messageId: m.message_id, authorKind: m.author_kind, body: m.body, createdAt: m.created_at.toISOString() }));
}

// ---------------------------------------------------------------------------
// Customer side (identity = verified customer id from the session)
// ---------------------------------------------------------------------------

export async function createCustomerSupportCase(pool: Pool, storeId: string, customerId: string, raw: unknown): Promise<CustomerSupportCaseView> {
  const input = customerSupportCreateRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const { caseId } = await createCaseTx(client, storeId, {
      customerId,
      category: input.category,
      subject: input.subject,
      message: input.message,
      orderGid: input.orderId ? toShopifyGid('Order', input.orderId) : null,
      origin: 'CUSTOMER',
      idempotencyKey: `customer:${customerId}:${input.idempotencyKey}`,
    });
    return readCustomerCaseTx(client, storeId, customerId, caseId);
  });
}

async function readCustomerCaseTx(client: PoolClient, storeId: string, customerId: string, caseId: string): Promise<CustomerSupportCaseView> {
  const row = await client.query<CaseRow>(
    `SELECT ${CASE_COLUMNS} FROM ${CASE_FROM} WHERE c.store_id = $1 AND c.case_id = $2 AND c.customer_id = $3 AND c.redacted_at IS NULL`,
    [storeId, caseId, customerId],
  );
  const r = row.rows[0];
  if (!r) throw new MerchantAccessError('NOT_FOUND');
  const locale = await client.query<{ locale: string | null }>(`SELECT locale FROM customer_profiles WHERE store_id = $1 AND customer_id = $2`, [storeId, customerId]);
  return customerSupportCaseViewSchema.parse({
    case: customerSummary(r),
    messages: await readMessages(client, storeId, caseId),
    order: await orderContext(client, storeId, r.order_id, customerId),
    policy: await currentPolicyFor(client, storeId, r, locale.rows[0]?.locale ?? null),
    canReopen: r.status === 'RESOLVED',
    canEscalate: (r.status === 'OPEN' || r.status === 'WAITING_CUSTOMER') && !r.escalated,
  });
}

export async function readCustomerSupportCase(pool: Pool, storeId: string, customerId: string, caseId: string): Promise<CustomerSupportCaseView> {
  return scopedStoreTransaction(pool, storeId, (client) => readCustomerCaseTx(client, storeId, customerId, caseId));
}

export async function listCustomerSupportCases(pool: Pool, storeId: string, customerId: string) {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rows = await client.query<CaseRow>(
      `SELECT ${CASE_COLUMNS} FROM ${CASE_FROM} WHERE c.store_id = $1 AND c.customer_id = $2 AND c.redacted_at IS NULL ORDER BY c.updated_at DESC LIMIT 50`,
      [storeId, customerId],
    );
    return customerSupportListResponseSchema.parse({ cases: rows.rows.map(customerSummary) });
  });
}

export async function customerReplySupportCase(pool: Pool, storeId: string, customerId: string, caseId: string, raw: unknown): Promise<CustomerSupportCaseView> {
  const input = supportReplyRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await lockCase(client, storeId, caseId);
    if (!r || r.customer_id !== customerId || r.redacted_at) throw new MerchantAccessError('NOT_FOUND');
    if (r.status === 'CLOSED') throw new MerchantAccessError('INVALID_TRANSITION', 'CASE_CLOSED');
    const msg = await insertMessage(client, storeId, caseId, 'CUSTOMER', input.body, `customer:${input.idempotencyKey}`);
    if (msg.created) {
      const next: SupportCaseStatus = r.status === 'WAITING_CUSTOMER' || r.status === 'RESOLVED' ? 'OPEN' : r.status;
      await bump(client, storeId, caseId, `status = $3, last_customer_message_at = now(), resolved_at = CASE WHEN $3 = 'OPEN' THEN NULL ELSE resolved_at END`, [next]);
      await event(client, storeId, caseId, r.status === 'RESOLVED' ? 'REOPENED' : 'CUSTOMER_REPLIED', { kind: 'CUSTOMER' }, r.status, next);
    }
    return readCustomerCaseTx(client, storeId, customerId, caseId);
  });
}

async function escalateTx(client: PoolClient, storeId: string, r: CaseRow, actor: { kind: 'CUSTOMER' | 'MERCHANT' | 'AGENT_CONFIRMED'; merchantUserId?: string | null }, reason: string | undefined) {
  if (r.status === 'CLOSED' || r.status === 'RESOLVED') throw new MerchantAccessError('INVALID_TRANSITION');
  if (r.escalated && r.status === 'ESCALATED') return;
  await bump(client, storeId, r.case_id, `status = 'ESCALATED', escalated = true, escalation_reason = $3`, [actor.kind === 'MERCHANT' ? 'MERCHANT_ESCALATED' : 'CUSTOMER_REQUESTED']);
  await insertMessage(client, storeId, r.case_id, 'SYSTEM', SUPPORT_SYSTEM_MESSAGES.ESCALATED, `system:escalated:${r.version}`);
  await event(client, storeId, r.case_id, 'ESCALATED', actor, r.status, 'ESCALATED', { reasonProvided: Boolean(reason) });
  if (reason) {
    await insertMessage(client, storeId, r.case_id, actor.kind === 'MERCHANT' ? 'MERCHANT' : 'CUSTOMER', reason, `escalation-reason:${r.version}`, actor.merchantUserId ?? null);
  }
}

export async function customerEscalateSupportCase(pool: Pool, storeId: string, customerId: string, caseId: string, raw: unknown): Promise<CustomerSupportCaseView> {
  const input = customerSupportEscalateRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await lockCase(client, storeId, caseId);
    if (!r || r.customer_id !== customerId || r.redacted_at) throw new MerchantAccessError('NOT_FOUND');
    if (r.version !== input.expectedVersion) throw new MerchantAccessError('CONFLICT');
    await escalateTx(client, storeId, r, { kind: 'CUSTOMER' }, input.reason);
    return readCustomerCaseTx(client, storeId, customerId, caseId);
  });
}

export async function customerReopenSupportCase(pool: Pool, storeId: string, customerId: string, caseId: string, raw: unknown): Promise<CustomerSupportCaseView> {
  const input = customerSupportReopenRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await lockCase(client, storeId, caseId);
    if (!r || r.customer_id !== customerId || r.redacted_at) throw new MerchantAccessError('NOT_FOUND');
    if (r.version !== input.expectedVersion) throw new MerchantAccessError('CONFLICT');
    if (r.status !== 'RESOLVED') throw new MerchantAccessError('INVALID_TRANSITION');
    await bump(client, storeId, caseId, `status = 'OPEN', resolved_at = NULL`);
    await event(client, storeId, caseId, 'REOPENED', { kind: 'CUSTOMER' }, 'RESOLVED', 'OPEN');
    return readCustomerCaseTx(client, storeId, customerId, caseId);
  });
}

// ---------------------------------------------------------------------------
// Merchant workspace
// ---------------------------------------------------------------------------

const inboxCursorSchema = z.strictObject({ k: z.string().max(40), id: z.uuid() });

export async function readSupportCaseSummariesTx(client: PoolClient, storeId: string, options: { customerId: string; limit: number }): Promise<SupportCaseSummary[]> {
  const rows = await client.query<CaseRow>(
    `SELECT ${CASE_COLUMNS} FROM ${CASE_FROM} WHERE c.store_id = $1 AND c.customer_id = $2 ORDER BY c.updated_at DESC LIMIT $3`,
    [storeId, options.customerId, Math.min(options.limit, 50)],
  );
  return rows.rows.map(toSummary);
}

export async function listSupportInbox(pool: Pool, principal: MerchantPrincipal, storeId: string, raw: unknown) {
  requirePermission(principal, storeId, 'support:read');
  const query = supportInboxQuerySchema.parse(raw);
  const params: unknown[] = [storeId];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const where = ['c.store_id = $1', 'c.redacted_at IS NULL'];
  if (query.status) where.push(`c.status = ${p(query.status)}`);
  if (query.priority) where.push(`c.priority = ${p(query.priority)}`);
  if (query.category) where.push(`c.category = ${p(query.category)}`);
  if (query.escalated) where.push(`c.escalated = ${p(query.escalated === 'true')}`);
  if (query.customerId) where.push(`c.customer_id = ${p(query.customerId)}`);
  if (query.assignee === 'me') where.push(`c.assignee_merchant_user_id = ${p(principal.merchantUserId)}`);
  else if (query.assignee === 'unassigned') where.push('c.assignee_merchant_user_id IS NULL');
  else if (query.assignee) where.push(`c.assignee_merchant_user_id = ${p(query.assignee)}`);
  if (query.q) {
    if (/^\d{1,12}$/.test(query.q)) where.push(`c.case_number = ${p(query.q)}::bigint`);
    else where.push(`c.subject ILIKE ${p(`%${query.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`)}`);
  }
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const filterParams = [...params];
    const cursor = decodeMerchantCursor(query.cursor, inboxCursorSchema);
    const pageWhere = cursor ? ` AND (c.updated_at < ${p(cursor.k)}::timestamptz OR (c.updated_at = $${params.length}::timestamptz AND c.case_id < ${p(cursor.id)}::uuid))` : '';
    const rows = await client.query<CaseRow>(
      `SELECT ${CASE_COLUMNS} FROM ${CASE_FROM} WHERE ${where.join(' AND ')}${pageWhere}
       ORDER BY c.updated_at DESC, c.case_id DESC LIMIT ${p(query.limit + 1)}`,
      params,
    );
    const counts = await client.query<{ status: SupportCaseStatus; n: number }>(
      `SELECT c.status, count(*)::int AS n FROM support_cases c WHERE c.store_id = $1 AND c.redacted_at IS NULL GROUP BY c.status`,
      [storeId],
    );
    void filterParams;
    const page = rows.rows.slice(0, query.limit);
    const last = page[page.length - 1];
    const byStatus = Object.fromEntries((['OPEN', 'WAITING_CUSTOMER', 'ESCALATED', 'RESOLVED', 'CLOSED'] as const).map((s) => [s, counts.rows.find((c) => c.status === s)?.n ?? 0]));
    return merchantSupportInboxResponseSchema.parse({
      cases: page.map(toSummary),
      nextCursor: rows.rows.length > query.limit && last ? encodeMerchantCursor({ k: last.updated_at.toISOString(), id: last.case_id }) : null,
      counts: byStatus,
    });
  });
}

async function readMerchantCaseTx(client: PoolClient, principal: MerchantPrincipal, storeId: string, caseId: string): Promise<MerchantSupportCaseView> {
  const row = await client.query<CaseRow>(`SELECT ${CASE_COLUMNS} FROM ${CASE_FROM} WHERE c.store_id = $1 AND c.case_id = $2`, [storeId, caseId]);
  const r = row.rows[0];
  if (!r) throw new MerchantAccessError('NOT_FOUND');
  const customer = r.customer_id
    ? await client.query<{ status: 'active' | 'deleted'; shopify_customer_gid: string | null; locale: string | null }>(
        `SELECT c.status::text AS status, p.shopify_customer_gid, p.locale FROM customers c LEFT JOIN customer_profiles p ON p.store_id = c.store_id AND p.customer_id = c.customer_id
         WHERE c.store_id = $1 AND c.customer_id = $2`,
        [storeId, r.customer_id],
      )
    : null;
  const cust = customer?.rows[0];
  const internalNotes = can(principal, 'support:internal')
    ? {
        access: 'GRANTED' as const,
        data: (
          await client.query<{ note_id: string; author_merchant_user_id: string | null; body: string; created_at: Date }>(
            `SELECT note_id, author_merchant_user_id, body, created_at FROM support_case_internal_notes WHERE store_id = $1 AND case_id = $2 ORDER BY created_at LIMIT 200`,
            [storeId, caseId],
          )
        ).rows.map((n) => ({ noteId: n.note_id, authorMerchantUserId: n.author_merchant_user_id, body: n.body, createdAt: n.created_at.toISOString() })),
      }
    : { access: 'RESTRICTED' as const, data: null, permission: 'support:internal' as const };
  const events = await client.query<{ kind: string; actor_kind: 'CUSTOMER' | 'MERCHANT' | 'SYSTEM' | 'AGENT_CONFIRMED'; actor_merchant_user_id: string | null; from_status: SupportCaseStatus | null; to_status: SupportCaseStatus | null; created_at: Date }>(
    `SELECT kind, actor_kind, actor_merchant_user_id, from_status, to_status, created_at FROM support_case_events WHERE store_id = $1 AND case_id = $2 ORDER BY created_at, event_id LIMIT 300`,
    [storeId, caseId],
  );
  return merchantSupportCaseViewSchema.parse({
    case: toSummary(r),
    messages: await readMessages(client, storeId, caseId),
    internalNotes,
    events: events.rows.map((e) => ({ kind: e.kind, actorKind: e.actor_kind, actorMerchantUserId: e.actor_merchant_user_id, fromStatus: e.from_status, toStatus: e.to_status, createdAt: e.created_at.toISOString() })),
    order: await orderContext(client, storeId, r.order_id, r.customer_id),
    policy: await currentPolicyFor(client, storeId, r, cust?.locale ?? null),
    customer: r.customer_id && cust ? { customerId: r.customer_id, shopifyCustomerId: cust.shopify_customer_gid?.split('/').pop() ?? null, status: cust.status } : null,
    allowedTransitions: r.redacted_at ? [] : [...SUPPORT_TRANSITIONS[r.status]],
  });
}

export async function readMerchantSupportCase(pool: Pool, principal: MerchantPrincipal, storeId: string, caseId: string): Promise<MerchantSupportCaseView> {
  requirePermission(principal, storeId, 'support:read');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const view = await readMerchantCaseTx(client, principal, storeId, caseId);
    await merchantAudit(client, principal, 'support.case.viewed', 'support_case', caseId, { internalNotes: view.internalNotes.access === 'GRANTED' });
    return view;
  });
}

export async function merchantCreateSupportCase(pool: Pool, principal: MerchantPrincipal, storeId: string, raw: unknown): Promise<MerchantSupportCaseView> {
  requirePermission(principal, storeId, 'support:write');
  const input = merchantSupportCreateRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const { caseId, created } = await createCaseTx(client, storeId, {
      customerId: input.customerId,
      category: input.category,
      priority: input.priority,
      subject: input.subject,
      message: input.message,
      orderGid: input.orderId ? toShopifyGid('Order', input.orderId) : null,
      origin: 'MERCHANT',
      idempotencyKey: `merchant:${principal.merchantUserId}:${input.idempotencyKey}`,
      merchantUserId: principal.merchantUserId,
    });
    if (created) await merchantAudit(client, principal, 'support.case.created', 'support_case', caseId, {});
    return readMerchantCaseTx(client, principal, storeId, caseId);
  });
}

async function lockMerchantCase(client: PoolClient, storeId: string, caseId: string, expectedVersion?: number): Promise<CaseRow> {
  const r = await lockCase(client, storeId, caseId);
  if (!r) throw new MerchantAccessError('NOT_FOUND');
  if (r.redacted_at) throw new MerchantAccessError('INVALID_TRANSITION', 'CASE_REDACTED');
  if (expectedVersion !== undefined && r.version !== expectedVersion) throw new MerchantAccessError('CONFLICT');
  return r;
}

export async function merchantReplySupportCase(pool: Pool, principal: MerchantPrincipal, storeId: string, caseId: string, raw: unknown): Promise<MerchantSupportCaseView> {
  requirePermission(principal, storeId, 'support:write');
  const input = supportReplyRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await lockMerchantCase(client, storeId, caseId);
    if (r.status === 'CLOSED') throw new MerchantAccessError('INVALID_TRANSITION', 'CASE_CLOSED');
    const msg = await insertMessage(client, storeId, caseId, 'MERCHANT', input.body, `merchant:${principal.merchantUserId}:${input.idempotencyKey}`, principal.merchantUserId);
    if (msg.created) {
      await bump(client, storeId, caseId, '');
      await event(client, storeId, caseId, 'MERCHANT_REPLIED', { kind: 'MERCHANT', merchantUserId: principal.merchantUserId });
    }
    return readMerchantCaseTx(client, principal, storeId, caseId);
  });
}

export async function addSupportInternalNote(pool: Pool, principal: MerchantPrincipal, storeId: string, caseId: string, raw: unknown): Promise<MerchantSupportCaseView> {
  requirePermission(principal, storeId, 'support:internal');
  const input = supportInternalNoteRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    await lockMerchantCase(client, storeId, caseId);
    const inserted = await client.query(
      `INSERT INTO support_case_internal_notes (store_id, case_id, author_merchant_user_id, body, idempotency_key)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (store_id, case_id, idempotency_key) DO NOTHING`,
      [storeId, caseId, principal.merchantUserId, input.body, `merchant:${principal.merchantUserId}:${input.idempotencyKey}`],
    );
    if (inserted.rowCount) await event(client, storeId, caseId, 'INTERNAL_NOTE_ADDED', { kind: 'MERCHANT', merchantUserId: principal.merchantUserId });
    return readMerchantCaseTx(client, principal, storeId, caseId);
  });
}

export async function transitionSupportCase(pool: Pool, principal: MerchantPrincipal, storeId: string, caseId: string, raw: unknown): Promise<MerchantSupportCaseView> {
  requirePermission(principal, storeId, 'support:write');
  const input = supportTransitionRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await lockMerchantCase(client, storeId, caseId, input.expectedVersion);
    if (!canTransitionSupportCase(r.status, input.to)) throw new MerchantAccessError('INVALID_TRANSITION', `${r.status}->${input.to}`);
    const actor = { kind: 'MERCHANT' as const, merchantUserId: principal.merchantUserId };
    if (input.to === 'ESCALATED') {
      await escalateTx(client, storeId, r, actor, input.reason);
    } else {
      const retentionDays = supportClosedRetentionDays();
      const set =
        input.to === 'RESOLVED'
          ? `status = 'RESOLVED', resolved_at = now()`
          : input.to === 'CLOSED'
            ? `status = 'CLOSED', closed_at = now(), retention_expires_at = now() + make_interval(days => ${retentionDays})`
            : `status = '${input.to}', resolved_at = NULL`;
      await bump(client, storeId, caseId, set);
      await event(client, storeId, caseId, r.status === 'RESOLVED' && input.to === 'OPEN' ? 'REOPENED' : 'STATUS_CHANGED', actor, r.status, input.to);
      if (input.to === 'RESOLVED') await insertMessage(client, storeId, caseId, 'SYSTEM', SUPPORT_SYSTEM_MESSAGES.RESOLVED, `system:resolved:${r.version}`);
      if (r.status === 'RESOLVED' && input.to === 'OPEN') await insertMessage(client, storeId, caseId, 'SYSTEM', SUPPORT_SYSTEM_MESSAGES.REOPENED, `system:reopened:${r.version}`);
    }
    await merchantAudit(client, principal, 'support.case.transitioned', 'support_case', caseId, { from: r.status, to: input.to });
    return readMerchantCaseTx(client, principal, storeId, caseId);
  });
}

export async function assignSupportCase(pool: Pool, principal: MerchantPrincipal, storeId: string, caseId: string, raw: unknown): Promise<MerchantSupportCaseView> {
  requirePermission(principal, storeId, 'support:assign');
  const input = supportAssignRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await lockMerchantCase(client, storeId, caseId, input.expectedVersion);
    if (input.assigneeMerchantUserId) {
      // Assignee must be an active member whose role may handle SERVICE data.
      const member = await client.query(
        `SELECT 1 FROM merchant_users u JOIN store_memberships m ON m.store_id = u.store_id AND m.merchant_user_id = u.merchant_user_id
         WHERE u.store_id = $1 AND u.merchant_user_id = $2 AND u.status = 'active' AND m.status = 'active' AND m.role IN ('owner','support')`,
        [storeId, input.assigneeMerchantUserId],
      );
      if (!member.rowCount) throw new MerchantAccessError('INVALID', 'ASSIGNEE_NOT_ELIGIBLE');
    }
    await bump(client, storeId, caseId, `assignee_merchant_user_id = $3`, [input.assigneeMerchantUserId]);
    await event(client, storeId, caseId, 'ASSIGNED', { kind: 'MERCHANT', merchantUserId: principal.merchantUserId }, r.status, r.status, { assigned: input.assigneeMerchantUserId !== null });
    return readMerchantCaseTx(client, principal, storeId, caseId);
  });
}

export async function updateSupportCase(pool: Pool, principal: MerchantPrincipal, storeId: string, caseId: string, raw: unknown): Promise<MerchantSupportCaseView> {
  requirePermission(principal, storeId, 'support:write');
  const input = supportUpdateRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await lockMerchantCase(client, storeId, caseId, input.expectedVersion);
    if (r.status === 'CLOSED') throw new MerchantAccessError('INVALID_TRANSITION', 'CASE_CLOSED');
    const category = input.category ?? r.category;
    const policyKind = POLICY_DEPENDENT_CATEGORIES[category] ?? null;
    let policyStatus: string | null = null;
    let policyId: string | null = null;
    if (policyKind) {
      const locale = r.customer_id ? (await client.query<{ locale: string | null }>(`SELECT locale FROM customer_profiles WHERE store_id = $1 AND customer_id = $2`, [storeId, r.customer_id])).rows[0]?.locale ?? null : null;
      const policy = await resolveVerifiedPolicyTx(client, storeId, policyKind, locale);
      policyStatus = policy.status;
      policyId = policy.status === 'VERIFIED' ? policy.policy.policyId : null;
    }
    await bump(client, storeId, caseId, `priority = $3, category = $4, policy_kind = $5, policy_status = $6, policy_id = $7`, [input.priority ?? r.priority, category, policyKind, policyStatus, policyId]);
    await event(client, storeId, caseId, 'UPDATED', { kind: 'MERCHANT', merchantUserId: principal.merchantUserId }, r.status, r.status, { priority: input.priority ?? r.priority, category });
    if (policyStatus === 'MISSING' && !r.escalated && r.status !== 'RESOLVED') {
      const locked = await lockCase(client, storeId, caseId);
      if (locked) await escalateTx(client, storeId, locked, { kind: 'MERCHANT', merchantUserId: principal.merchantUserId }, undefined);
    }
    return readMerchantCaseTx(client, principal, storeId, caseId);
  });
}

// ---------------------------------------------------------------------------
// Agent support (read own case; proposals confirmed by the customer)
// ---------------------------------------------------------------------------

export async function readOwnSupportCasesForAgent(pool: Pool, storeId: string, customerId: string, caseNumber?: number) {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rows = await client.query<CaseRow>(
      `SELECT ${CASE_COLUMNS} FROM ${CASE_FROM} WHERE c.store_id = $1 AND c.customer_id = $2 AND c.redacted_at IS NULL
         ${caseNumber ? 'AND c.case_number = $3' : ''} ORDER BY c.updated_at DESC LIMIT 5`,
      caseNumber ? [storeId, customerId, caseNumber] : [storeId, customerId],
    );
    // Minimal: no messages, notes or assignees reach the agent.
    return rows.rows.map((r) => ({
      caseId: r.case_id,
      caseNumber: Number(r.case_number),
      category: r.category,
      status: r.status,
      escalated: r.escalated,
      orderRef: r.order_gid,
      updatedAt: r.updated_at.toISOString(),
    }));
  });
}

export async function listSupportProposals(pool: Pool, scope: { storeId: string; sessionId: string; customerId: string }) {
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const rows = await client.query<{ proposal_id: string; expires_at: Date; payload: unknown }>(
      `SELECT p.proposal_id, p.expires_at, p.payload FROM action_proposals p JOIN visitor_sessions s ON s.store_id = p.store_id AND s.session_id = p.session_id
       WHERE p.store_id = $1 AND p.session_id = $2 AND p.customer_id = $3 AND s.status = 'active' AND s.expires_at > now() AND p.expires_at > now()
         AND p.proposal_type = 'support_case' AND p.requires_confirmation AND p.status = 'pending_confirmation'
       ORDER BY p.created_at DESC LIMIT 10`,
      [scope.storeId, scope.sessionId, scope.customerId],
    );
    return rows.rows.map((r) => supportProposalViewSchema.parse({ proposalId: r.proposal_id, expiresAt: r.expires_at.toISOString(), payload: r.payload }));
  });
}

/**
 * Explicit customer confirmation of an agent support proposal. The payload
 * shown to (and possibly edited by) the customer must match the stored
 * payload hash; the proposal must belong to this session + verified customer.
 * Executes once (idempotency key derived from the proposal id).
 */
export async function confirmSupportProposal(pool: Pool, scope: { storeId: string; sessionId: string; customerId: string }, raw: unknown): Promise<CustomerSupportCaseView> {
  const input = supportProposalConfirmationSchema.parse(raw);
  return scopedStoreTransaction(pool, scope.storeId, async (client) => {
    const row = await client.query<{ payload: unknown; status: string }>(
      `SELECT p.payload, p.status FROM action_proposals p JOIN visitor_sessions s ON s.store_id = p.store_id AND s.session_id = p.session_id
       WHERE p.store_id = $1 AND p.proposal_id = $2 AND p.session_id = $3 AND p.customer_id = $4 AND p.proposal_type = 'support_case'
         AND p.requires_confirmation AND s.status = 'active' AND s.expires_at > now() AND p.expires_at > now()
         AND p.status IN ('pending_confirmation','applied') FOR UPDATE OF p`,
      [scope.storeId, input.proposalId, scope.sessionId, scope.customerId],
    );
    const proposal = row.rows[0];
    if (!proposal) throw new MerchantAccessError('NOT_FOUND', 'PROPOSAL_NOT_FOUND');
    const stored = supportProposalPayloadSchema.parse(proposal.payload);
    if (payloadHash(stored) !== payloadHash(input.payload)) throw new MerchantAccessError('CONFLICT', 'PROPOSAL_PAYLOAD_MISMATCH');
    let caseId: string;
    if (stored.kind === 'CREATE_CASE') {
      ({ caseId } = await createCaseTx(client, scope.storeId, {
        customerId: scope.customerId,
        category: stored.category,
        subject: stored.subject,
        message: stored.message,
        orderGid: stored.orderRef,
        origin: 'AGENT_CONFIRMED',
        idempotencyKey: `proposal:${input.proposalId}`,
      }));
    } else {
      const r = await lockCase(client, scope.storeId, stored.caseId);
      if (!r || r.customer_id !== scope.customerId || r.redacted_at) throw new MerchantAccessError('NOT_FOUND');
      if (proposal.status !== 'applied') await escalateTx(client, scope.storeId, r, { kind: 'AGENT_CONFIRMED' }, stored.reason || undefined);
      caseId = r.case_id;
    }
    await client.query(
      `UPDATE action_proposals SET status = 'applied', resolved_at = COALESCE(resolved_at, now()), updated_at = now() WHERE store_id = $1 AND proposal_id = $2`,
      [scope.storeId, input.proposalId],
    );
    return readCustomerCaseTx(client, scope.storeId, scope.customerId, caseId);
  });
}

// ---------------------------------------------------------------------------
// Retention (worker): auto-close resolved cases, redact expired closed cases
// ---------------------------------------------------------------------------

export async function applySupportRetention(pool: Pool, storeId: string, now = new Date(), limit = 200, env: NodeJS.ProcessEnv = process.env): Promise<{ autoClosed: number; redacted: number }> {
  const retentionDays = supportClosedRetentionDays(env);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const closed = await client.query<{ case_id: string }>(
      `UPDATE support_cases SET status = 'CLOSED', closed_at = $2::timestamptz, retention_expires_at = $2::timestamptz + make_interval(days => $4::int), version = version + 1, updated_at = $2::timestamptz
       WHERE store_id = $1 AND case_id IN (
         SELECT case_id FROM support_cases WHERE store_id = $1 AND status = 'RESOLVED' AND resolved_at < $2::timestamptz - make_interval(days => ${SUPPORT_RESOLVED_AUTO_CLOSE_DAYS})
         ORDER BY resolved_at LIMIT $3 FOR UPDATE SKIP LOCKED)
       RETURNING case_id`,
      [storeId, now, limit, retentionDays],
    );
    for (const r of closed.rows) await event(client, storeId, r.case_id, 'AUTO_CLOSED', { kind: 'SYSTEM' }, 'RESOLVED', 'CLOSED');
    const expired = await client.query<{ case_id: string }>(
      `SELECT case_id FROM support_cases WHERE store_id = $1 AND redacted_at IS NULL AND status = 'CLOSED' AND retention_expires_at <= $2::timestamptz
       ORDER BY retention_expires_at LIMIT $3 FOR UPDATE SKIP LOCKED`,
      [storeId, now, limit],
    );
    const ids = expired.rows.map((r) => r.case_id);
    if (ids.length) {
      await client.query(`DELETE FROM support_case_messages WHERE store_id = $1 AND case_id = ANY($2::uuid[])`, [storeId, ids]);
      await client.query(`DELETE FROM support_case_internal_notes WHERE store_id = $1 AND case_id = ANY($2::uuid[])`, [storeId, ids]);
      await client.query(
        `UPDATE support_cases SET subject = '[redacted]', customer_id = NULL, order_id = NULL, redacted_at = $3::timestamptz, version = version + 1, updated_at = $3::timestamptz
         WHERE store_id = $1 AND case_id = ANY($2::uuid[])`,
        [storeId, ids, now],
      );
      for (const id of ids) await event(client, storeId, id, 'RETENTION_REDACTED', { kind: 'SYSTEM' });
    }
    return { autoClosed: closed.rowCount ?? 0, redacted: ids.length };
  });
}
