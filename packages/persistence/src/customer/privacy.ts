import type { Pool, PoolClient } from 'pg';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { eraseMerchantCustomerDataTx } from '../merchant/crm.js';
import { experienceCacheKey, type ExperienceCacheClient } from '../experience/experience-context.js';
import { sha256Hex, subjectHash } from './config.js';
import { customerMemoryCacheKey, purgeConsentGatedMemoryTx } from './memory.js';

/**
 * FL09 privacy propagation (export, erasure, Shopify mandatory compliance
 * topics). Erasure is a durable, idempotent workflow:
 *
 *  1. tombstones are written FIRST (hashed refs; runtime role cannot delete
 *     them) so concurrent/stale jobs, webhook replays and caches can never
 *     restore the subject;
 *  2. PG projections are removed in one store-scoped transaction (memory,
 *     evidence, embeddings/pgvector, preferences, metrics, timeline, profile,
 *     identities, account tokens, sessions + conversations + experience state);
 *  3. transaction records legally required (orders, amounts, refunds) are
 *     retained but de-linked and marked redacted;
 *  4. the bounded Valkey caches are invalidated after commit; failure leaves
 *     the request in_progress so the Hatchet task retries;
 *  5. each step leaves auditable evidence in privacy_request_steps.
 */

export type PrivacyRequestKind = 'access' | 'rectification' | 'erasure' | 'portability' | 'objection';

export class PrivacyError extends Error {
  constructor(readonly code: 'REQUEST_NOT_FOUND' | 'CUSTOMER_NOT_FOUND' | 'INVALID_REQUEST', message?: string) {
    super(message ?? code);
  }
}

async function recordStep(
  client: PoolClient,
  storeId: string,
  requestId: string,
  step: string,
  status: 'COMPLETED' | 'SKIPPED' | 'FAILED',
  affected: number,
  detail: string | null = null,
): Promise<void> {
  await client.query(
    `INSERT INTO privacy_request_steps (store_id, request_id, step, status, affected, detail)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (store_id, request_id, step) DO UPDATE SET status=EXCLUDED.status,
       affected=GREATEST(privacy_request_steps.affected, EXCLUDED.affected), detail=EXCLUDED.detail, completed_at=now()
     WHERE privacy_request_steps.status <> 'COMPLETED'`,
    [storeId, requestId, step, status, Math.max(0, affected), detail?.slice(0, 300) ?? null],
  );
}

async function audit(client: PoolClient, storeId: string, actor: string, action: string, targetType: string, targetId: string, metadata: Record<string, unknown>): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (store_id, actor, action, target_type, target_id, metadata) VALUES ($1,$2,$3,$4,$5,$6)`,
    [storeId, actor.slice(0, 255), action.slice(0, 255), targetType, targetId, JSON.stringify(metadata)],
  );
}

export interface CreateCustomerPrivacyRequestInput {
  storeId: string;
  type: PrivacyRequestKind;
  origin: 'CUSTOMER' | 'SHOPIFY_WEBHOOK' | 'MERCHANT';
  customerId?: string | null;
  /** Shopify customer GID (hashed before storage) for webhook-originated requests. */
  shopifyCustomerGid?: string | null;
  subjectScope?: 'CUSTOMER' | 'SHOP';
  dedupeKey?: string | null;
  detail?: string | null;
}

/** Idempotent privacy request creation (dedupe key per store). */
export async function createPrivacyRequestTx(client: PoolClient, input: CreateCustomerPrivacyRequestInput): Promise<{ requestId: string; created: boolean; status: string }> {
  const scope = input.subjectScope ?? 'CUSTOMER';
  const refHash = input.shopifyCustomerGid ? subjectHash(input.storeId, 'SHOPIFY_CUSTOMER', input.shopifyCustomerGid) : null;
  let customerId = input.customerId ?? null;
  if (!customerId && input.shopifyCustomerGid) {
    const c = await client.query<{ customer_id: string }>(
      `SELECT customer_id FROM customers WHERE store_id=$1 AND external_id=$2`,
      [input.storeId, input.shopifyCustomerGid],
    );
    customerId = c.rows[0]?.customer_id ?? null;
  }
  if (scope === 'CUSTOMER' && !customerId && !refHash) throw new PrivacyError('INVALID_REQUEST');
  const inserted = await client.query<{ request_id: string; status: string }>(
    `INSERT INTO privacy_requests (store_id, customer_id, type, status, detail, origin, subject_scope, subject_ref_hash, dedupe_key)
     VALUES ($1,$2,$3,'pending',$4,$5,$6,$7,$8)
     ON CONFLICT (store_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
     RETURNING request_id, status::text`,
    [input.storeId, customerId, input.type, input.detail?.slice(0, 500) ?? null, input.origin, scope, refHash, input.dedupeKey ?? null],
  );
  if (inserted.rows[0]) {
    if (customerId) {
      await client.query(
        `INSERT INTO customer_timeline (store_id, customer_id, kind, ref, dedupe_key, occurred_at)
         VALUES ($1,$2,'PRIVACY_REQUESTED',$3,$4,now()) ON CONFLICT (store_id, dedupe_key) DO NOTHING`,
        [input.storeId, customerId, `${input.type}:${inserted.rows[0].request_id}`, `privacy:${inserted.rows[0].request_id}`],
      );
    }
    await audit(client, input.storeId, `privacy:${input.origin.toLowerCase()}`, 'privacy.request.created', 'privacy_request', inserted.rows[0].request_id, { type: input.type, scope });
    return { requestId: inserted.rows[0].request_id, created: true, status: inserted.rows[0].status };
  }
  const existing = await client.query<{ request_id: string; status: string }>(
    `SELECT request_id, status::text FROM privacy_requests WHERE store_id=$1 AND dedupe_key=$2`,
    [input.storeId, input.dedupeKey],
  );
  return { requestId: existing.rows[0]!.request_id, created: false, status: existing.rows[0]!.status };
}

export async function createPrivacyRequest(pool: Pool, input: CreateCustomerPrivacyRequestInput) {
  return scopedStoreTransaction(pool, input.storeId, (client) => createPrivacyRequestTx(client, input));
}

export async function listCustomerPrivacyRequests(pool: Pool, storeId: string, customerId: string) {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ request_id: string; type: string; status: string; created_at: Date; completed_at: Date | null }>(
      `SELECT request_id, type::text, status::text, created_at, completed_at FROM privacy_requests
       WHERE store_id=$1 AND customer_id=$2 ORDER BY created_at DESC LIMIT 20`,
      [storeId, customerId],
    );
    return r.rows;
  });
}

// ---------------------------------------------------------------------------
// Export (access / portability)
// ---------------------------------------------------------------------------

export interface CustomerDataExport {
  format: 'vaarg-customer-export-v1';
  generatedAt: string;
  storeId: string;
  customer: { customerId: string; shopifyCustomerGid: string | null; status: string; createdAt: string };
  identities: { issuer: string; verifiedAt: string | null; lastLoginAt: string | null }[];
  consents: { purpose: string; granted: boolean; source: string; version: number; createdAt: string }[];
  memory: { memoryId: string; key: string; value: string; scope: string; subject: string; polarity: string; provenance: string; status: string; version: number; observedAt: string; expiresAt: string | null; evidence: { kind: string; ref: string }[] }[];
  orders: { orderRef: string; name: string; processedAt: string; currency: string; totalAmount: string; totalRefundedAmount: string; financialStatus: string | null; fulfillmentStatus: string }[];
  metrics: { currency: string; orderCount: number; netAmount: string; model: string }[];
  timeline: { kind: string; ref: string | null; occurredAt: string }[];
  privacyRequests: { requestId: string; type: string; status: string; createdAt: string }[];
}

export async function buildCustomerDataExportTx(client: PoolClient, storeId: string, customerId: string, now: Date = new Date()): Promise<CustomerDataExport> {
  const c = await client.query<{ customer_id: string; external_id: string | null; status: string; created_at: Date }>(
    `SELECT customer_id, external_id, status::text, created_at FROM customers WHERE store_id=$1 AND customer_id=$2`,
    [storeId, customerId],
  );
  const customer = c.rows[0];
  if (!customer) throw new PrivacyError('CUSTOMER_NOT_FOUND');
  const identities = await client.query<{ issuer: string; verified_at: Date | null; last_login_at: Date | null }>(
      `SELECT issuer, verified_at, last_login_at FROM customer_identities WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  const consents = await client.query<{ purpose: string; granted: boolean; source: string; version: number; created_at: Date }>(
      `SELECT purpose::text, granted, source::text, version, created_at FROM consent_records WHERE store_id=$1 AND customer_id=$2 ORDER BY created_at`, [storeId, customerId]);
  const memory = await client.query<{ memory_id: string; memory_key: string; value: string; scope: string; subject: string; polarity: string; provenance: string; status: string; version: number; observed_at: Date; expires_at: Date | null }>(
      `SELECT memory_id, memory_key, value, scope, subject, polarity, provenance, status, version, observed_at, expires_at
       FROM customer_memory_records WHERE store_id=$1 AND customer_id=$2 AND status <> 'DELETED' ORDER BY created_at`, [storeId, customerId]);
  const evidence = await client.query<{ memory_id: string; kind: string; ref: string }>(
      `SELECT e.memory_id, e.kind, e.ref FROM customer_memory_evidence e JOIN customer_memory_records r
         ON r.store_id=e.store_id AND r.memory_id=e.memory_id WHERE r.store_id=$1 AND r.customer_id=$2`, [storeId, customerId]);
  const orders = await client.query<{ shopify_order_gid: string; name: string; processed_at: Date; currency: string; total_amount: string; total_refunded_amount: string; financial_status: string | null; fulfillment_status: string }>(
      `SELECT shopify_order_gid, name, processed_at, currency, total_amount::text, total_refunded_amount::text, financial_status, fulfillment_status
       FROM customer_orders WHERE store_id=$1 AND customer_id=$2 ORDER BY processed_at`, [storeId, customerId]);
  const metrics = await client.query<{ currency: string; order_count: number; net_amount: string; model: string }>(
      `SELECT currency, order_count, net_amount::text, model FROM customer_metrics WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  const timeline = await client.query<{ kind: string; ref: string | null; occurred_at: Date }>(
      `SELECT kind, ref, occurred_at FROM customer_timeline WHERE store_id=$1 AND customer_id=$2 ORDER BY occurred_at LIMIT 1000`, [storeId, customerId]);
  const requests = await client.query<{ request_id: string; type: string; status: string; created_at: Date }>(
      `SELECT request_id, type::text, status::text, created_at FROM privacy_requests WHERE store_id=$1 AND customer_id=$2 ORDER BY created_at`, [storeId, customerId]);
  return {
    format: 'vaarg-customer-export-v1',
    generatedAt: now.toISOString(),
    storeId,
    customer: { customerId: customer.customer_id, shopifyCustomerGid: customer.external_id, status: customer.status, createdAt: customer.created_at.toISOString() },
    identities: identities.rows.map((i) => ({ issuer: i.issuer, verifiedAt: i.verified_at?.toISOString() ?? null, lastLoginAt: i.last_login_at?.toISOString() ?? null })),
    consents: consents.rows.map((r) => ({ purpose: r.purpose, granted: r.granted, source: r.source, version: r.version, createdAt: r.created_at.toISOString() })),
    memory: memory.rows.map((m) => ({
      memoryId: m.memory_id, key: m.memory_key, value: m.value, scope: m.scope, subject: m.subject, polarity: m.polarity, provenance: m.provenance,
      status: m.status, version: m.version, observedAt: m.observed_at.toISOString(), expiresAt: m.expires_at?.toISOString() ?? null,
      evidence: evidence.rows.filter((e) => e.memory_id === m.memory_id).map((e) => ({ kind: e.kind, ref: e.ref })),
    })),
    orders: orders.rows.map((o) => ({
      orderRef: o.shopify_order_gid, name: o.name, processedAt: o.processed_at.toISOString(), currency: o.currency, totalAmount: o.total_amount,
      totalRefundedAmount: o.total_refunded_amount, financialStatus: o.financial_status, fulfillmentStatus: o.fulfillment_status,
    })),
    metrics: metrics.rows.map((m) => ({ currency: m.currency, orderCount: m.order_count, netAmount: m.net_amount, model: m.model })),
    timeline: timeline.rows.map((t) => ({ kind: t.kind, ref: t.ref, occurredAt: t.occurred_at.toISOString() })),
    privacyRequests: requests.rows.map((r) => ({ requestId: r.request_id, type: r.type, status: r.status, createdAt: r.created_at.toISOString() })),
  };
}

/** Customer self-service export: records the request + evidence, returns the bundle. */
export async function exportCustomerData(pool: Pool, storeId: string, customerId: string, now: Date = new Date()): Promise<{ requestId: string; export: CustomerDataExport }> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const req = await createPrivacyRequestTx(client, { storeId, type: 'portability', origin: 'CUSTOMER', customerId });
    const bundle = await buildCustomerDataExportTx(client, storeId, customerId, now);
    await recordStep(client, storeId, req.requestId, 'EXPORT_BUILT', 'COMPLETED', bundle.memory.length + bundle.orders.length, `sha256:${sha256Hex(JSON.stringify(bundle))}`);
    await client.query(`UPDATE privacy_requests SET status='completed', completed_at=now(), updated_at=now() WHERE store_id=$1 AND request_id=$2`, [storeId, req.requestId]);
    await client.query(
      `INSERT INTO customer_timeline (store_id, customer_id, kind, ref, dedupe_key, occurred_at)
       VALUES ($1,$2,'DATA_EXPORTED',$3,$4,now()) ON CONFLICT (store_id, dedupe_key) DO NOTHING`,
      [storeId, customerId, req.requestId, `export:${req.requestId}`],
    );
    return { requestId: req.requestId, export: bundle };
  });
}

// ---------------------------------------------------------------------------
// Erasure
// ---------------------------------------------------------------------------

export interface ErasureCaches {
  /** Valkey-compatible client; experience + customer memory keys are deleted. */
  client: Pick<ExperienceCacheClient, 'del'> | null;
}

export interface ErasureResult {
  requestId: string;
  status: 'completed' | 'in_progress' | 'already_completed';
  steps: { step: string; status: string; affected: number }[];
}

/** Rows affected per DB step; returned so the caller can record evidence. */
async function eraseCustomerRowsTx(
  client: PoolClient,
  storeId: string,
  requestId: string,
  customerId: string,
  shopifyCustomerGid: string | null,
  orderGids: readonly string[],
): Promise<{ sessionIds: string[] }> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`experience:${storeId}:${customerId}`]);
  // 1. Tombstones first.
  let tombstones = 0;
  for (const [kind, ref] of [['CUSTOMER', customerId], ...(shopifyCustomerGid ? [['SHOPIFY_CUSTOMER', shopifyCustomerGid]] : [])] as [string, string][]) {
    const t = await client.query(
      `INSERT INTO privacy_erasure_tombstones (store_id, subject_kind, subject_hash, request_id) VALUES ($1,$2,$3,$4)
       ON CONFLICT DO NOTHING`,
      [storeId, kind, subjectHash(storeId, kind, ref), requestId],
    );
    tombstones += t.rowCount ?? 0;
  }
  await recordStep(client, storeId, requestId, 'TOMBSTONE_WRITTEN', 'COMPLETED', tombstones);

  // 2. Memory (+ derived pgvector embeddings) and personalization projections.
  const embeddings = await client.query(`DELETE FROM customer_memory_embeddings WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await client.query(`DELETE FROM customer_preferences WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await client.query(
    `DELETE FROM customer_memory_evidence e USING customer_memory_records r WHERE e.store_id=r.store_id AND e.memory_id=r.memory_id
       AND r.store_id=$1 AND r.customer_id=$2`,
    [storeId, customerId],
  );
  const memory = await client.query(`DELETE FROM customer_memory_records WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await client.query(`DELETE FROM customer_memory_candidates WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await client.query(`DELETE FROM customer_memory_consolidations WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await recordStep(client, storeId, requestId, 'MEMORY_ERASED', 'COMPLETED', memory.rowCount ?? 0);
  await recordStep(client, storeId, requestId, 'VECTOR_INDEX_ERASED', 'COMPLETED', embeddings.rowCount ?? 0, 'customer_memory_embeddings');

  // 3. CDP projections (metrics/timeline/profile).
  const metrics = await client.query(`DELETE FROM customer_metrics WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  const timeline = await client.query(`DELETE FROM customer_timeline WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  const profile = await client.query(`DELETE FROM customer_profiles WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await recordStep(client, storeId, requestId, 'CDP_PROJECTIONS_ERASED', 'COMPLETED', (metrics.rowCount ?? 0) + (timeline.rowCount ?? 0) + (profile.rowCount ?? 0));

  // 3b. FL10 merchant data: CRM notes, segment memberships, support cases (anonymized), audit refs.
  const merchant = await eraseMerchantCustomerDataTx(client, storeId, customerId);
  await recordStep(client, storeId, requestId, 'CRM_SEGMENTS_SUPPORT_ERASED', 'COMPLETED', merchant.notes + merchant.memberships + merchant.cases,
    `notes=${merchant.notes};memberships=${merchant.memberships};support_cases_anonymized=${merchant.cases};audit_redacted=${merchant.audit}`);

  // 3c. FL11 marketing: remove the subject from PENDING sends entirely, redact
  // the delivery ledger (address ciphertext, individual drafts) while keeping
  // minimal operational history, and preserve lawful suppression evidence.
  // There is no plaintext email column; ciphertext is dropped here.
  const pending = await client.query(
    `DELETE FROM campaign_recipients WHERE store_id=$1 AND customer_id=$2 AND state IN ('PENDING','EXECUTING')`,
    [storeId, customerId],
  );
  const redacted = await client.query(
    `UPDATE campaign_recipients SET email_ciphertext=NULL, email_nonce=NULL, email_tag=NULL, email_key_version=NULL, variation_id=NULL
     WHERE store_id=$1 AND customer_id=$2`,
    [storeId, customerId],
  );
  const individualDrafts = await client.query(
    `DELETE FROM campaign_draft_variations WHERE store_id=$1 AND customer_id=$2 AND scope='INDIVIDUAL'`,
    [storeId, customerId],
  );
  const suppressionEvidence = await client.query(
    `INSERT INTO campaign_suppressions (store_id, email_hash, reason, source, note)
     SELECT $1, s.email_hash, s.reason, 'ERASED', NULL FROM campaign_suppressions s WHERE s.store_id=$1 AND s.source='ERASED'
     ON CONFLICT (store_id, email_hash) DO NOTHING`,
    [storeId],
  );
  void suppressionEvidence;
  await client.query(`DELETE FROM unsubscribe_tokens WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await client.query(`DELETE FROM marketing_optin_tokens WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await recordStep(client, storeId, requestId, 'CAMPAIGN_LEDGER_ERASED', 'COMPLETED', (pending.rowCount ?? 0) + (redacted.rowCount ?? 0) + (individualDrafts.rowCount ?? 0),
    `pending_removed=${pending.rowCount ?? 0};ledger_redacted=${redacted.rowCount ?? 0};individual_drafts_removed=${individualDrafts.rowCount ?? 0}`);

  // 4. Orders: legally retained transaction records, de-linked + redacted.
  const orders = await client.query(
    `UPDATE customer_orders SET customer_id=NULL, shopify_customer_gid=NULL, redacted_at=COALESCE(redacted_at, now())
     WHERE store_id=$1 AND (customer_id=$2 OR ($3::text IS NOT NULL AND shopify_customer_gid=$3) OR shopify_order_gid = ANY($4::text[]))`,
    [storeId, customerId, shopifyCustomerGid, orderGids],
  );
  await recordStep(client, storeId, requestId, 'ORDERS_DELINKED_RETAINED', 'COMPLETED', orders.rowCount ?? 0, 'transaction records retained for legal obligations; identity removed');

  // 5. Sessions (incl. the anonymous pre-login lineage), conversations, experience state, carts, account tokens.
  const sessions = await client.query<{ session_id: string }>(
    `WITH RECURSIVE lineage AS (
       SELECT session_id, rotated_from FROM visitor_sessions WHERE store_id=$1 AND customer_id=$2
       UNION
       SELECT v.session_id, v.rotated_from FROM visitor_sessions v JOIN lineage l ON v.session_id = l.rotated_from WHERE v.store_id=$1
     ) SELECT session_id FROM lineage`,
    [storeId, customerId],
  );
  const sessionIds = sessions.rows.map((r) => r.session_id);
  const conversations = await client.query(
    `DELETE FROM conversations WHERE store_id=$1 AND (customer_id=$2 OR session_id = ANY($3::uuid[]))`,
    [storeId, customerId, sessionIds],
  );
  await client.query(`DELETE FROM customer_account_sessions WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await client.query(`DELETE FROM customer_account_auth_flows WHERE store_id=$1 AND session_id = ANY($2::uuid[])`, [storeId, sessionIds]);
  // Cart links/ops are dropped with the sessions; the provider cart itself is not mutated.
  const deletedSessions = await client.query(`DELETE FROM visitor_sessions WHERE store_id=$1 AND session_id = ANY($2::uuid[])`, [storeId, sessionIds]);
  await recordStep(client, storeId, requestId, 'SESSIONS_CONVERSATIONS_ERASED', 'COMPLETED', (deletedSessions.rowCount ?? 0) + (conversations.rowCount ?? 0));

  // 6. Consent projection + identity. Consent history is retained (proof of lawful basis) on the de-identified stub.
  await client.query(`DELETE FROM marketing_permissions WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  const identities = await client.query(`DELETE FROM customer_identities WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await client.query(
    `UPDATE customers SET status='deleted', email=NULL, external_id=NULL, erased_at=COALESCE(erased_at, now()), updated_at=now()
     WHERE store_id=$1 AND customer_id=$2`,
    [storeId, customerId],
  );
  await recordStep(client, storeId, requestId, 'IDENTITY_ERASED', 'COMPLETED', identities.rowCount ?? 0);
  return { sessionIds };
}

/**
 * Durable erasure execution (Hatchet `privacy.deletion_propagation`).
 * Safe to re-run: completed requests short-circuit; DB erasure is idempotent;
 * cache invalidation is retried until it succeeds.
 */
export async function executeErasureRequest(
  pool: Pool,
  storeId: string,
  requestId: string,
  caches: ErasureCaches,
  options: { orderGids?: readonly string[]; shopifyCustomerGid?: string | null } = {},
): Promise<ErasureResult> {
  const db = await scopedStoreTransaction(pool, storeId, async (client) => {
    const req = await client.query<{ customer_id: string | null; status: string; type: string; subject_scope: string }>(
      `SELECT customer_id, status::text, type::text, subject_scope FROM privacy_requests WHERE store_id=$1 AND request_id=$2 FOR UPDATE`,
      [storeId, requestId],
    );
    const r = req.rows[0];
    if (!r || r.type !== 'erasure') throw new PrivacyError('REQUEST_NOT_FOUND');
    if (r.status === 'completed') return { already: true as const, sessionIds: [] as string[], customerId: r.customer_id };
    await client.query(`UPDATE privacy_requests SET status='in_progress', updated_at=now() WHERE store_id=$1 AND request_id=$2`, [storeId, requestId]);
    if (r.subject_scope === 'SHOP') {
      const n = await eraseShopRowsTx(client, storeId, requestId);
      return { already: false as const, sessionIds: n.sessionIds, customerId: null, customerIds: n.customerIds };
    }
    let gid = options.shopifyCustomerGid ?? null;
    if (r.customer_id) {
      const c = await client.query<{ external_id: string | null }>(`SELECT external_id FROM customers WHERE store_id=$1 AND customer_id=$2`, [storeId, r.customer_id]);
      gid = c.rows[0]?.external_id ?? gid;
      const out = await eraseCustomerRowsTx(client, storeId, requestId, r.customer_id, gid, options.orderGids ?? []);
      await audit(client, storeId, 'privacy:workflow', 'privacy.erasure.db_completed', 'privacy_request', requestId, { sessions: out.sessionIds.length });
      return { already: false as const, sessionIds: out.sessionIds, customerId: r.customer_id };
    }
    // Unknown-to-VAARG Shopify customer: tombstone + redact any unlinked order projections.
    if (gid) {
      await client.query(
        `INSERT INTO privacy_erasure_tombstones (store_id, subject_kind, subject_hash, request_id) VALUES ($1,'SHOPIFY_CUSTOMER',$2,$3) ON CONFLICT DO NOTHING`,
        [storeId, subjectHash(storeId, 'SHOPIFY_CUSTOMER', gid), requestId],
      );
      await recordStep(client, storeId, requestId, 'TOMBSTONE_WRITTEN', 'COMPLETED', 1);
      const orders = await client.query(
        `UPDATE customer_orders SET customer_id=NULL, shopify_customer_gid=NULL, redacted_at=COALESCE(redacted_at, now())
         WHERE store_id=$1 AND (shopify_customer_gid=$2 OR shopify_order_gid = ANY($3::text[]))`,
        [storeId, gid, options.orderGids ?? []],
      );
      await recordStep(client, storeId, requestId, 'ORDERS_DELINKED_RETAINED', 'COMPLETED', orders.rowCount ?? 0);
    } else {
      await recordStep(client, storeId, requestId, 'SUBJECT_UNKNOWN', 'SKIPPED', 0);
    }
    return { already: false as const, sessionIds: [] as string[], customerId: null };
  });
  if (db.already) {
    return { requestId, status: 'already_completed', steps: await readSteps(pool, storeId, requestId) };
  }
  // Post-commit: bounded caches (Valkey). Any failure leaves the request in_progress.
  let cacheOk = true;
  let invalidated = 0;
  if (caches.client) {
    const keys = [
      ...db.sessionIds.map((s) => experienceCacheKey(storeId, s)),
      ...(db.customerId ? [customerMemoryCacheKey(storeId, db.customerId)] : []),
      ...(('customerIds' in db ? db.customerIds : undefined) ?? []).map((c: string) => customerMemoryCacheKey(storeId, c)),
    ];
    try {
      for (const key of keys) {
        await caches.client.del(key);
        invalidated += 1;
      }
    } catch {
      cacheOk = false;
    }
  }
  await scopedStoreTransaction(pool, storeId, async (client) => {
    await recordStep(
      client, storeId, requestId, 'CACHE_INVALIDATED',
      caches.client ? (cacheOk ? 'COMPLETED' : 'FAILED') : 'SKIPPED',
      invalidated,
      caches.client ? null : 'no active-context cache configured',
    );
    if (cacheOk) {
      await client.query(`UPDATE privacy_requests SET status='completed', completed_at=now(), updated_at=now() WHERE store_id=$1 AND request_id=$2`, [storeId, requestId]);
      await audit(client, storeId, 'privacy:workflow', 'privacy.erasure.completed', 'privacy_request', requestId, {});
    }
  });
  if (!cacheOk) throw new Error('PRIVACY_CACHE_INVALIDATION_FAILED');
  return { requestId, status: 'completed', steps: await readSteps(pool, storeId, requestId) };
}

/** shop/redact: erase all customer-linked CDP data for the store; keep de-identified transaction records. */
async function eraseShopRowsTx(client: PoolClient, storeId: string, requestId: string): Promise<{ sessionIds: string[]; customerIds: string[] }> {
  await client.query(
    `INSERT INTO privacy_erasure_tombstones (store_id, subject_kind, subject_hash, request_id) VALUES ($1,'SHOP',$2,$3) ON CONFLICT DO NOTHING`,
    [storeId, subjectHash(storeId, 'SHOP', storeId), requestId],
  );
  await recordStep(client, storeId, requestId, 'TOMBSTONE_WRITTEN', 'COMPLETED', 1, 'SHOP');
  const customers = await client.query<{ customer_id: string; external_id: string | null }>(
    `SELECT customer_id, external_id FROM customers WHERE store_id=$1 AND erased_at IS NULL LIMIT 10000`,
    [storeId],
  );
  const sessionIds: string[] = [];
  for (const c of customers.rows) {
    const out = await eraseCustomerRowsTx(client, storeId, requestId, c.customer_id, c.external_id, []);
    sessionIds.push(...out.sessionIds);
  }
  const orders = await client.query(
    `UPDATE customer_orders SET customer_id=NULL, shopify_customer_gid=NULL, redacted_at=COALESCE(redacted_at, now()) WHERE store_id=$1`,
    [storeId],
  );
  await client.query(`DELETE FROM customer_sync_status WHERE store_id=$1`, [storeId]);
  await recordStep(client, storeId, requestId, 'SHOP_CUSTOMERS_ERASED', 'COMPLETED', customers.rows.length, `orders_delinked=${orders.rowCount ?? 0}`);
  return { sessionIds, customerIds: customers.rows.map((c) => c.customer_id) };
}

async function readSteps(pool: Pool, storeId: string, requestId: string) {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const r = await client.query<{ step: string; status: string; affected: number }>(
      `SELECT step, status, affected FROM privacy_request_steps WHERE store_id=$1 AND request_id=$2 ORDER BY completed_at, step`,
      [storeId, requestId],
    );
    return r.rows;
  });
}

/** Personalization withdrawal for a verified customer (account settings). */
export async function withdrawCustomerPersonalization(
  pool: Pool,
  storeId: string,
  customerId: string,
  caches: ErasureCaches,
): Promise<{ removed: number; memoryVersion: number }> {
  const out = await scopedStoreTransaction(pool, storeId, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`experience:${storeId}:${customerId}`]);
    await client.query(
      `INSERT INTO consent_records (store_id, customer_id, purpose, granted, source, version, note)
       VALUES ($1,$2,'personalization',false,'user_action',
         COALESCE((SELECT version FROM marketing_permissions WHERE store_id=$1 AND customer_id=$2 AND purpose='personalization'),0)+1,'account_settings')`,
      [storeId, customerId],
    );
    await client.query(
      `INSERT INTO marketing_permissions (store_id, customer_id, purpose, granted, version) VALUES ($1,$2,'personalization',false,1)
       ON CONFLICT (store_id, customer_id, purpose) DO UPDATE SET granted=false, version=marketing_permissions.version+1, updated_at=now()`,
      [storeId, customerId],
    );
    const purged = await purgeConsentGatedMemoryTx(client, storeId, customerId);
    // Derived session personalization (intent signals) of the customer's live sessions.
    const sessions = await client.query<{ session_id: string }>(
      `SELECT session_id FROM visitor_sessions WHERE store_id=$1 AND customer_id=$2 AND status='active'`,
      [storeId, customerId],
    );
    await client.query(`DELETE FROM intent_signals WHERE store_id=$1 AND session_id = ANY($2::uuid[])`, [storeId, sessions.rows.map((s) => s.session_id)]);
    await client.query(
      `INSERT INTO customer_timeline (store_id, customer_id, kind, ref, dedupe_key, occurred_at)
       VALUES ($1,$2,'CONSENT_CHANGED','personalization:false',$3,now()) ON CONFLICT (store_id, dedupe_key) DO NOTHING`,
      [storeId, customerId, `consent:personalization:${purged.memoryVersion}`],
    );
    return { ...purged, sessionIds: sessions.rows.map((s) => s.session_id) };
  });
  if (caches.client) {
    await caches.client.del(customerMemoryCacheKey(storeId, customerId));
    for (const s of out.sessionIds) await caches.client.del(experienceCacheKey(storeId, s));
  }
  return { removed: out.removed, memoryVersion: out.memoryVersion };
}

/** Grant personalization explicitly (never implied by purchase or authentication). */
export async function grantCustomerPersonalization(pool: Pool, storeId: string, customerId: string): Promise<void> {
  await scopedStoreTransaction(pool, storeId, async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`experience:${storeId}:${customerId}`]);
    const active = await client.query(`SELECT 1 FROM customers WHERE store_id=$1 AND customer_id=$2 AND status='active' AND erased_at IS NULL`, [storeId, customerId]);
    if (!active.rowCount) throw new PrivacyError('CUSTOMER_NOT_FOUND');
    await client.query(
      `INSERT INTO consent_records (store_id, customer_id, purpose, granted, source, version, note)
       VALUES ($1,$2,'personalization',true,'user_action',
         COALESCE((SELECT version FROM marketing_permissions WHERE store_id=$1 AND customer_id=$2 AND purpose='personalization'),0)+1,'account_settings')`,
      [storeId, customerId],
    );
    await client.query(
      `INSERT INTO marketing_permissions (store_id, customer_id, purpose, granted, version) VALUES ($1,$2,'personalization',true,1)
       ON CONFLICT (store_id, customer_id, purpose) DO UPDATE SET granted=true, version=marketing_permissions.version+1, updated_at=now()`,
      [storeId, customerId],
    );
    await client.query(
      `INSERT INTO customer_timeline (store_id, customer_id, kind, ref, dedupe_key, occurred_at)
       VALUES ($1,$2,'CONSENT_CHANGED','personalization:true',$3,now()) ON CONFLICT (store_id, dedupe_key) DO NOTHING`,
      [storeId, customerId, `consent:personalization:grant:${Date.now()}`],
    );
  });
}
