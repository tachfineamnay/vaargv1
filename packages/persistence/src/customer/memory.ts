import type { Pool, PoolClient } from 'pg';
import {
  customerMemorySummarySchema,
  decideMemoryPrecedence,
  INFERRED_MEMORY_DEFAULT_TTL_MS,
  memoryCandidateSchema,
  type CustomerMemorySummary,
  type CustomerMemorySummaryItem,
  type MemoryCandidate,
  type MemoryPolarity,
  type MemoryProvenance,
  type MemoryRecord,
  type MemoryScope,
  type MemorySourceKind,
  type MemorySubject,
  type ParsedMemoryCandidate,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import type { ExperienceCacheClient } from '../experience/experience-context.js';
import { sha256Hex } from './config.js';

/**
 * FL09 persistent memory engine (MEM-01..03).
 *
 *  - Proposals (account forms, Memory Agent via ToolBroker, order projection)
 *    are stored as candidates; nothing becomes memory without deterministic
 *    consolidation (`consolidateCustomerMemory`), which is idempotent through
 *    a durable receipt key and serialized per customer by the same advisory
 *    lock used by consent/experience writes.
 *  - Declarations/corrections win, declared aversions override inferred
 *    values, gifts never become personal preferences, budgets expire, and
 *    sensitive categories are rejected by the shared contract.
 *  - Non-declared memory requires personalization consent at proposal AND at
 *    consolidation time; withdrawal clears it (see `purgeConsentGatedMemory`).
 *  - PostgreSQL is authoritative; the Valkey cache is bounded and versioned.
 */

export class CustomerMemoryError extends Error {
  constructor(
    readonly code: 'CUSTOMER_NOT_ACTIVE' | 'MEMORY_NOT_FOUND' | 'INVALID_CANDIDATE' | 'PERSONALIZATION_NOT_GRANTED',
    message?: string,
  ) {
    super(message ?? code);
  }
}

export function customerLockKey(storeId: string, customerId: string): string {
  return `experience:${storeId}:${customerId}`;
}

async function lockCustomer(client: PoolClient, storeId: string, customerId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [customerLockKey(storeId, customerId)]);
}

async function customerActive(client: PoolClient, storeId: string, customerId: string): Promise<boolean> {
  const r = await client.query(
    `SELECT 1 FROM customers WHERE store_id=$1 AND customer_id=$2 AND status='active' AND erased_at IS NULL`,
    [storeId, customerId],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function readPersonalizationGranted(client: PoolClient, storeId: string, customerId: string): Promise<boolean> {
  const r = await client.query<{ granted: boolean }>(
    `SELECT granted FROM marketing_permissions WHERE store_id=$1 AND customer_id=$2 AND purpose='personalization'`,
    [storeId, customerId],
  );
  return r.rows[0]?.granted === true;
}

function candidateHash(storeId: string, customerId: string, c: ParsedMemoryCandidate): string {
  return sha256Hex(
    JSON.stringify([
      storeId, customerId, c.key, c.value.trim().toLowerCase(), c.scope, c.subject, c.polarity, c.provenance,
      c.evidence.kind, c.evidence.ref, c.correctsMemoryId, c.observedAt,
    ]),
  );
}

export interface SubmitCandidatesResult {
  accepted: number;
  duplicates: number;
  rejected: { index: number; reason: string }[];
  candidateIds: string[];
}

/** Store validated proposals as PENDING candidates (no memory is written here). */
export async function submitMemoryCandidatesTx(
  client: PoolClient,
  storeId: string,
  customerId: string,
  sourceKind: MemorySourceKind,
  candidates: readonly MemoryCandidate[],
): Promise<SubmitCandidatesResult> {
  await lockCustomer(client, storeId, customerId);
  if (!(await customerActive(client, storeId, customerId))) throw new CustomerMemoryError('CUSTOMER_NOT_ACTIVE');
  const personalization = await readPersonalizationGranted(client, storeId, customerId);
  const result: SubmitCandidatesResult = { accepted: 0, duplicates: 0, rejected: [], candidateIds: [] };
  for (const [index, raw] of candidates.entries()) {
    const parsed = memoryCandidateSchema.safeParse(raw);
    if (!parsed.success) {
      result.rejected.push({ index, reason: (parsed.error.issues[0]?.message ?? 'INVALID_CANDIDATE').slice(0, 120) });
      continue;
    }
    const c = parsed.data;
    if (c.provenance !== 'DECLARED' && !personalization) {
      result.rejected.push({ index, reason: 'PERSONALIZATION_NOT_GRANTED' });
      continue;
    }
    const inserted = await client.query<{ candidate_id: string }>(
      `INSERT INTO customer_memory_candidates (store_id, customer_id, source_kind, proposal_hash, payload)
       VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (store_id, customer_id, proposal_hash) DO NOTHING RETURNING candidate_id`,
      [storeId, customerId, sourceKind, candidateHash(storeId, customerId, c), JSON.stringify(c)],
    );
    if (inserted.rows[0]) {
      result.accepted += 1;
      result.candidateIds.push(inserted.rows[0].candidate_id);
    } else result.duplicates += 1;
  }
  return result;
}

export async function submitMemoryCandidates(
  pool: Pool,
  storeId: string,
  customerId: string,
  sourceKind: MemorySourceKind,
  candidates: readonly MemoryCandidate[],
): Promise<SubmitCandidatesResult> {
  return scopedStoreTransaction(pool, storeId, (client) =>
    submitMemoryCandidatesTx(client, storeId, customerId, sourceKind, candidates),
  );
}

interface RecordRow {
  memory_id: string;
  memory_key: string;
  value: string;
  scope: MemoryScope;
  subject: MemorySubject;
  polarity: MemoryPolarity;
  provenance: MemoryProvenance;
  confidence: string;
  purpose: 'PERSONALIZATION' | 'SERVICE';
  status: MemoryRecord['status'];
  version: number;
  supersedes_memory_id: string | null;
  observed_at: Date;
  expires_at: Date | null;
  created_at: Date;
}

const RECORD_COLUMNS = `memory_id, memory_key, value, scope, subject, polarity, provenance, confidence::text, purpose, status, version,
  supersedes_memory_id, observed_at, expires_at, created_at`;

function toRecord(r: RecordRow): MemoryRecord {
  return {
    memoryId: r.memory_id,
    key: r.memory_key,
    value: r.value,
    scope: r.scope,
    subject: r.subject,
    polarity: r.polarity,
    provenance: r.provenance,
    confidence: Number(r.confidence),
    purpose: r.purpose,
    status: r.status,
    version: r.version,
    supersedesMemoryId: r.supersedes_memory_id,
    observedAt: r.observed_at.toISOString(),
    expiresAt: r.expires_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

async function bumpMemoryVersion(client: PoolClient, storeId: string, customerId: string): Promise<number> {
  const r = await client.query<{ memory_version: string }>(
    `UPDATE customer_profiles SET memory_version = memory_version + 1, updated_at=now()
     WHERE store_id=$1 AND customer_id=$2 RETURNING memory_version::text`,
    [storeId, customerId],
  );
  return Number(r.rows[0]?.memory_version ?? 0);
}

export async function readMemoryVersion(client: PoolClient, storeId: string, customerId: string): Promise<number> {
  const r = await client.query<{ memory_version: string }>(
    `SELECT memory_version::text FROM customer_profiles WHERE store_id=$1 AND customer_id=$2`,
    [storeId, customerId],
  );
  return Number(r.rows[0]?.memory_version ?? 0);
}

/** Deterministically rebuild the effective preference projection from ACTIVE records. */
async function rebuildPreferenceProjection(client: PoolClient, storeId: string, customerId: string, version: number): Promise<void> {
  await client.query(`DELETE FROM customer_preferences WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await client.query(
    `INSERT INTO customer_preferences (store_id, customer_id, memory_key, subject, value, polarity, provenance, scope, memory_id, memory_version, expires_at)
     SELECT DISTINCT ON (memory_key, subject, lower(value)) store_id, customer_id, memory_key, subject, value, polarity, provenance, scope, memory_id, $3, expires_at
     FROM customer_memory_records
     WHERE store_id=$1 AND customer_id=$2 AND status='ACTIVE' AND (expires_at IS NULL OR expires_at > now())
     ORDER BY memory_key, subject, lower(value),
       CASE provenance WHEN 'DECLARED' THEN 4 WHEN 'TRANSACTION' THEN 3 WHEN 'OBSERVED' THEN 2 ELSE 1 END DESC, observed_at DESC
     ON CONFLICT DO NOTHING`,
    [storeId, customerId, version],
  );
}

export interface ConsolidationResult {
  receiptId: string;
  status: 'COMPLETED' | 'SKIPPED_ERASED' | 'SKIPPED_NO_CANDIDATES';
  accepted: number;
  rejected: number;
  expired: number;
  memoryVersion: number;
  replayed: boolean;
}

/**
 * Deterministic consolidation (Hatchet `memory.consolidation` and inline
 * account-form path). Idempotent by `receiptKey`; serialized per customer.
 */
export async function consolidateCustomerMemoryTx(
  client: PoolClient,
  storeId: string,
  customerId: string,
  receiptKey: string,
  now: Date = new Date(),
): Promise<ConsolidationResult> {
  await lockCustomer(client, storeId, customerId);
  const prior = await client.query<{ receipt_id: string; status: ConsolidationResult['status']; accepted: number; rejected: number; expired: number; memory_version: string }>(
    `SELECT receipt_id, status, accepted, rejected, expired, memory_version::text FROM customer_memory_consolidations WHERE store_id=$1 AND receipt_key=$2`,
    [storeId, receiptKey],
  );
  if (prior.rows[0]) {
    const p = prior.rows[0];
    return { receiptId: p.receipt_id, status: p.status, accepted: p.accepted, rejected: p.rejected, expired: p.expired, memoryVersion: Number(p.memory_version), replayed: true };
  }
  const writeReceipt = async (status: ConsolidationResult['status'], accepted: number, rejected: number, expired: number, version: number) => {
    const r = await client.query<{ receipt_id: string }>(
      `INSERT INTO customer_memory_consolidations (store_id, customer_id, receipt_key, status, accepted, rejected, expired, memory_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING receipt_id`,
      [storeId, customerId, receiptKey, status, accepted, rejected, expired, version],
    );
    return r.rows[0]!.receipt_id;
  };
  if (!(await customerActive(client, storeId, customerId))) {
    // Erased/deleted subjects: drop pending proposals; never write memory.
    await client.query(
      `UPDATE customer_memory_candidates SET status='REJECTED', rejection_reason='SUBJECT_ERASED', processed_at=now()
       WHERE store_id=$1 AND customer_id=$2 AND status='PENDING'`,
      [storeId, customerId],
    );
    const id = await writeReceipt('SKIPPED_ERASED', 0, 0, 0, 0);
    return { receiptId: id, status: 'SKIPPED_ERASED', accepted: 0, rejected: 0, expired: 0, memoryVersion: 0, replayed: false };
  }
  const personalization = await readPersonalizationGranted(client, storeId, customerId);
  const expiredRows = await client.query(
    `UPDATE customer_memory_records SET status='EXPIRED', status_changed_at=now()
     WHERE store_id=$1 AND customer_id=$2 AND status='ACTIVE' AND expires_at IS NOT NULL AND expires_at <= $3`,
    [storeId, customerId, now],
  );
  const expired = expiredRows.rowCount ?? 0;
  const pending = await client.query<{ candidate_id: string; source_kind: MemorySourceKind; payload: unknown }>(
    `SELECT candidate_id, source_kind, payload FROM customer_memory_candidates
     WHERE store_id=$1 AND customer_id=$2 AND status='PENDING' ORDER BY created_at, candidate_id LIMIT 200 FOR UPDATE`,
    [storeId, customerId],
  );
  if (pending.rows.length === 0 && expired === 0) {
    const version = await readMemoryVersion(client, storeId, customerId);
    const id = await writeReceipt('SKIPPED_NO_CANDIDATES', 0, 0, 0, version);
    return { receiptId: id, status: 'SKIPPED_NO_CANDIDATES', accepted: 0, rejected: 0, expired: 0, memoryVersion: version, replayed: false };
  }
  let accepted = 0;
  let rejected = 0;
  const decisions: { candidateId: string; status: 'ACCEPTED' | 'REJECTED'; reason: string | null }[] = [];
  for (const row of pending.rows) {
    const reject = (reason: string) => {
      rejected += 1;
      decisions.push({ candidateId: row.candidate_id, status: 'REJECTED', reason });
    };
    const parsed = memoryCandidateSchema.safeParse(row.payload);
    if (!parsed.success) {
      reject('INVALID_CANDIDATE');
      continue;
    }
    const c = parsed.data;
    if (c.provenance !== 'DECLARED' && !personalization) {
      reject('PERSONALIZATION_NOT_GRANTED');
      continue;
    }
    // Inferred/observed memory never lives forever; budgets are bounded by contract.
    const expiresAt =
      c.expiresAt ??
      (c.provenance === 'INFERRED' || c.provenance === 'OBSERVED'
        ? new Date(Date.parse(c.observedAt) + INFERRED_MEMORY_DEFAULT_TTL_MS).toISOString()
        : null);
    let corrected: RecordRow | undefined;
    if (c.correctsMemoryId) {
      const target = await client.query<RecordRow>(
        `SELECT ${RECORD_COLUMNS} FROM customer_memory_records WHERE store_id=$1 AND customer_id=$2 AND memory_id=$3 FOR UPDATE`,
        [storeId, customerId, c.correctsMemoryId],
      );
      corrected = target.rows[0];
      if (!corrected || corrected.status !== 'ACTIVE') {
        reject('CORRECTION_TARGET_NOT_ACTIVE');
        continue;
      }
    }
    // A deletion tombstones the exact (key, subject, value) against older proposals.
    const deletedAfter = await client.query(
      `SELECT 1 FROM customer_memory_records WHERE store_id=$1 AND customer_id=$2 AND memory_key=$3 AND subject=$4
         AND lower(value)=lower($5) AND status='DELETED' AND status_changed_at >= $6::timestamptz LIMIT 1`,
      [storeId, customerId, c.key, c.subject, c.value, c.observedAt],
    );
    if (deletedAfter.rowCount && c.provenance !== 'DECLARED') {
      reject('DELETED_BY_CUSTOMER');
      continue;
    }
    const active = await client.query<RecordRow>(
      `SELECT ${RECORD_COLUMNS} FROM customer_memory_records WHERE store_id=$1 AND customer_id=$2 AND memory_key=$3 AND subject=$4 AND status='ACTIVE'`,
      [storeId, customerId, c.key, c.subject],
    );
    const decision = decideMemoryPrecedence(
      { key: c.key, value: c.value, subject: c.subject, polarity: c.polarity, provenance: c.provenance, confidence: c.confidence, observedAt: c.observedAt, expiresAt },
      active.rows
        .filter((r) => r.memory_id !== corrected?.memory_id)
        .map((r) => ({
          memoryId: r.memory_id, key: r.memory_key, value: r.value, subject: r.subject, polarity: r.polarity, provenance: r.provenance,
          confidence: Number(r.confidence), observedAt: r.observed_at.toISOString(), expiresAt: r.expires_at?.toISOString() ?? null,
        })),
      now,
    );
    if (decision.outcome === 'REJECT') {
      reject(decision.reason);
      continue;
    }
    const supersedes = corrected ? [corrected.memory_id, ...decision.supersedes] : decision.supersedes;
    const lineage = corrected ?? active.rows.find((r) => supersedes.includes(r.memory_id));
    const inserted = await client.query<{ memory_id: string }>(
      `INSERT INTO customer_memory_records (store_id, customer_id, memory_key, value, scope, subject, polarity, provenance, confidence, purpose,
         version, supersedes_memory_id, candidate_id, observed_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING memory_id`,
      [storeId, customerId, c.key, c.value, c.scope, c.subject, c.polarity, c.provenance, c.confidence.toFixed(3), c.purpose,
        (lineage?.version ?? 0) + 1, lineage?.memory_id ?? null, row.candidate_id, c.observedAt, expiresAt],
    );
    const memoryId = inserted.rows[0]!.memory_id;
    if (supersedes.length > 0) {
      await client.query(
        `UPDATE customer_memory_records SET status='SUPERSEDED', superseded_by_memory_id=$3, status_changed_at=now()
         WHERE store_id=$1 AND customer_id=$2 AND memory_id = ANY($4::uuid[]) AND status='ACTIVE'`,
        [storeId, customerId, memoryId, supersedes],
      );
    }
    await client.query(
      `INSERT INTO customer_memory_evidence (store_id, memory_id, kind, ref, excerpt) VALUES ($1,$2,$3,$4,$5)`,
      [storeId, memoryId, c.evidence.kind, c.evidence.ref, c.evidence.excerpt],
    );
    if (c.correctsMemoryId || c.provenance === 'DECLARED') {
      await client.query(
        `INSERT INTO customer_timeline (store_id, customer_id, kind, ref, dedupe_key, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (store_id, dedupe_key) DO NOTHING`,
        [storeId, customerId, c.correctsMemoryId ? 'MEMORY_CORRECTED' : 'PREFERENCE_DECLARED', memoryId, `memory:${memoryId}`, now],
      );
    }
    accepted += 1;
    decisions.push({ candidateId: row.candidate_id, status: 'ACCEPTED', reason: null });
  }
  const version = accepted > 0 || expired > 0 ? await bumpMemoryVersion(client, storeId, customerId) : await readMemoryVersion(client, storeId, customerId);
  if (accepted > 0 || expired > 0) await rebuildPreferenceProjection(client, storeId, customerId, version);
  const receiptId = await writeReceipt('COMPLETED', accepted, rejected, expired, version);
  for (const d of decisions) {
    await client.query(
      `UPDATE customer_memory_candidates SET status=$3, rejection_reason=$4, receipt_id=$5, processed_at=now()
       WHERE store_id=$1 AND candidate_id=$2`,
      [storeId, d.candidateId, d.status, d.reason, receiptId],
    );
  }
  return { receiptId, status: 'COMPLETED', accepted, rejected, expired, memoryVersion: version, replayed: false };
}

export async function consolidateCustomerMemory(
  pool: Pool,
  storeId: string,
  customerId: string,
  receiptKey: string,
  options: { now?: Date; cache?: CustomerMemoryCache | null } = {},
): Promise<ConsolidationResult> {
  const result = await scopedStoreTransaction(pool, storeId, (client) =>
    consolidateCustomerMemoryTx(client, storeId, customerId, receiptKey, options.now),
  );
  if (!result.replayed && options.cache) await options.cache.invalidate(storeId, customerId);
  return result;
}

/** Account-form declaration: submit + inline deterministic consolidation. */
export async function declareCustomerMemory(
  pool: Pool,
  storeId: string,
  customerId: string,
  candidate: MemoryCandidate,
  options: { now?: Date; cache?: CustomerMemoryCache | null } = {},
): Promise<{ submitted: SubmitCandidatesResult; consolidation: ConsolidationResult | null }> {
  const result = await scopedStoreTransaction(pool, storeId, async (client) => {
    const submitted = await submitMemoryCandidatesTx(
      client, storeId, customerId, candidate.correctsMemoryId ? 'CORRECTION' : 'ACCOUNT_FORM', [candidate],
    );
    if (submitted.accepted === 0) return { submitted, consolidation: null };
    const consolidation = await consolidateCustomerMemoryTx(
      client, storeId, customerId, `account:${submitted.candidateIds[0]}`, options.now,
    );
    return { submitted, consolidation };
  });
  if (result.consolidation && options.cache) await options.cache.invalidate(storeId, customerId);
  return result;
}

/** Customer-initiated deletion of one memory record (and its derived copies). */
export async function deleteCustomerMemory(
  pool: Pool,
  storeId: string,
  customerId: string,
  memoryId: string,
  options: { cache?: CustomerMemoryCache | null } = {},
): Promise<{ memoryVersion: number }> {
  const version = await scopedStoreTransaction(pool, storeId, async (client) => {
    await lockCustomer(client, storeId, customerId);
    const target = await client.query<{ memory_key: string; subject: string; value: string }>(
      `UPDATE customer_memory_records SET status='DELETED', status_changed_at=now()
       WHERE store_id=$1 AND customer_id=$2 AND memory_id=$3 AND status IN ('ACTIVE','EXPIRED','SUPERSEDED')
       RETURNING memory_key, subject, value`,
      [storeId, customerId, memoryId],
    );
    const t = target.rows[0];
    if (!t) throw new CustomerMemoryError('MEMORY_NOT_FOUND');
    // Remove the full lineage of the same value so older versions cannot resurface.
    await client.query(
      `UPDATE customer_memory_records SET status='DELETED', status_changed_at=now()
       WHERE store_id=$1 AND customer_id=$2 AND memory_key=$3 AND subject=$4 AND lower(value)=lower($5) AND status <> 'DELETED'`,
      [storeId, customerId, t.memory_key, t.subject, t.value],
    );
    await client.query(
      `DELETE FROM customer_memory_evidence e USING customer_memory_records r
       WHERE e.store_id=r.store_id AND e.memory_id=r.memory_id AND r.store_id=$1 AND r.customer_id=$2 AND r.status='DELETED'`,
      [storeId, customerId],
    );
    await client.query(`DELETE FROM customer_memory_embeddings WHERE store_id=$1 AND customer_id=$2 AND memory_id IN
      (SELECT memory_id FROM customer_memory_records WHERE store_id=$1 AND customer_id=$2 AND status='DELETED')`, [storeId, customerId]);
    // Pending proposals of the deleted value are dropped (no restoration by stale jobs).
    await client.query(
      `UPDATE customer_memory_candidates SET status='REJECTED', rejection_reason='DELETED_BY_CUSTOMER', processed_at=now()
       WHERE store_id=$1 AND customer_id=$2 AND status='PENDING' AND payload->>'key'=$3 AND payload->>'subject'=$4
         AND lower(payload->>'value')=lower($5)`,
      [storeId, customerId, t.memory_key, t.subject, t.value],
    );
    const v = await bumpMemoryVersion(client, storeId, customerId);
    await rebuildPreferenceProjection(client, storeId, customerId, v);
    await client.query(
      `INSERT INTO customer_timeline (store_id, customer_id, kind, ref, dedupe_key, occurred_at)
       VALUES ($1,$2,'MEMORY_DELETED',$3,$4,now()) ON CONFLICT (store_id, dedupe_key) DO NOTHING`,
      [storeId, customerId, memoryId, `memory_deleted:${memoryId}`],
    );
    return v;
  });
  if (options.cache) await options.cache.invalidate(storeId, customerId);
  return { memoryVersion: version };
}

/**
 * Personalization withdrawal: remove consent-gated (non-declared) memory, its
 * derived embeddings, pending non-declared proposals, and bump the version so
 * any stale cached/agent context is rejected.
 */
export async function purgeConsentGatedMemoryTx(client: PoolClient, storeId: string, customerId: string): Promise<{ removed: number; memoryVersion: number }> {
  await lockCustomer(client, storeId, customerId);
  const removed = await client.query(
    `UPDATE customer_memory_records SET status='DELETED', status_changed_at=now()
     WHERE store_id=$1 AND customer_id=$2 AND provenance <> 'DECLARED' AND status <> 'DELETED'`,
    [storeId, customerId],
  );
  await client.query(
    `DELETE FROM customer_memory_evidence e USING customer_memory_records r
     WHERE e.store_id=r.store_id AND e.memory_id=r.memory_id AND r.store_id=$1 AND r.customer_id=$2 AND r.status='DELETED'`,
    [storeId, customerId],
  );
  await client.query(`DELETE FROM customer_memory_embeddings WHERE store_id=$1 AND customer_id=$2`, [storeId, customerId]);
  await client.query(
    `UPDATE customer_memory_candidates SET status='REJECTED', rejection_reason='PERSONALIZATION_WITHDRAWN', processed_at=now()
     WHERE store_id=$1 AND customer_id=$2 AND status='PENDING' AND payload->>'provenance' <> 'DECLARED'`,
    [storeId, customerId],
  );
  const v = await bumpMemoryVersion(client, storeId, customerId);
  await rebuildPreferenceProjection(client, storeId, customerId, v);
  return { removed: removed.rowCount ?? 0, memoryVersion: v };
}

export async function listCustomerMemory(pool: Pool, storeId: string, customerId: string): Promise<{ memoryVersion: number; records: MemoryRecord[] }> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rows = await client.query<RecordRow>(
      `SELECT ${RECORD_COLUMNS} FROM customer_memory_records
       WHERE store_id=$1 AND customer_id=$2 AND status='ACTIVE' AND (expires_at IS NULL OR expires_at > now())
       ORDER BY memory_key, subject, created_at DESC LIMIT 200`,
      [storeId, customerId],
    );
    return { memoryVersion: await readMemoryVersion(client, storeId, customerId), records: rows.rows.map(toRecord) };
  });
}

/**
 * Minimal agent/browser-safe summary. Declared SELF memory is honoured for the
 * authenticated owner; observed/inferred/transaction memory only with
 * personalization consent; GIFT kept separate; UNKNOWN subjects never surface.
 */
export async function readCustomerMemorySummaryTx(
  client: PoolClient,
  storeId: string,
  customerId: string,
  now: Date = new Date(),
): Promise<CustomerMemorySummary | null> {
  if (!(await customerActive(client, storeId, customerId))) return null;
  const personalization = await readPersonalizationGranted(client, storeId, customerId);
  const version = await readMemoryVersion(client, storeId, customerId);
  const prefs = await client.query<{ memory_key: string; value: string; scope: MemoryScope; subject: MemorySubject; polarity: MemoryPolarity; provenance: MemoryProvenance }>(
    `SELECT memory_key, value, scope, subject, polarity, provenance FROM customer_preferences
     WHERE store_id=$1 AND customer_id=$2 AND subject <> 'UNKNOWN' AND (expires_at IS NULL OR expires_at > $3)
     ORDER BY memory_key, subject, value LIMIT 200`,
    [storeId, customerId, now],
  );
  const item = (r: (typeof prefs.rows)[number]): CustomerMemorySummaryItem => ({
    key: r.memory_key, value: r.value, scope: r.scope, subject: r.subject, polarity: r.polarity, provenance: r.provenance,
  });
  const declared = prefs.rows.filter((r) => r.subject === 'SELF' && r.provenance === 'DECLARED').slice(0, 40).map(item);
  const inferred = personalization
    ? prefs.rows.filter((r) => r.subject === 'SELF' && r.provenance !== 'DECLARED').slice(0, 40).map(item)
    : [];
  const gift = prefs.rows.filter((r) => r.subject === 'GIFT' && (r.provenance === 'DECLARED' || personalization)).slice(0, 20).map(item);
  return customerMemorySummarySchema.parse({
    memoryVersion: version,
    personalizationApplied: personalization,
    declared,
    inferred,
    gift,
    generatedAt: now.toISOString(),
  });
}

export async function readCustomerMemorySummary(pool: Pool, storeId: string, customerId: string): Promise<CustomerMemorySummary | null> {
  return scopedStoreTransaction(pool, storeId, (client) => readCustomerMemorySummaryTx(client, storeId, customerId));
}

// ---------------------------------------------------------------------------
// Bounded active-context cache (Valkey). Never authoritative.
// ---------------------------------------------------------------------------

export function customerMemoryCacheKey(storeId: string, customerId: string): string {
  return `customer-memory:${storeId}:${customerId}`;
}

export const CUSTOMER_MEMORY_CACHE_TTL_SECONDS = 300;

export class CustomerMemoryCache {
  constructor(private readonly client: ExperienceCacheClient) {}

  /** Returns a cached summary only if it is not older than `minVersion`. */
  async get(storeId: string, customerId: string, minVersion: number): Promise<CustomerMemorySummary | null> {
    const raw = await this.client.get(customerMemoryCacheKey(storeId, customerId));
    if (!raw) return null;
    try {
      const parsed = customerMemorySummarySchema.parse(JSON.parse(raw));
      if (parsed.memoryVersion < minVersion) {
        await this.client.del(customerMemoryCacheKey(storeId, customerId));
        return null;
      }
      return parsed;
    } catch {
      await this.client.del(customerMemoryCacheKey(storeId, customerId));
      return null;
    }
  }

  /** Monotonic set: an older memoryVersion never overwrites a newer one. */
  async set(storeId: string, customerId: string, summary: CustomerMemorySummary): Promise<boolean> {
    if (!this.client.eval) return false;
    const result = await this.client.eval(
      `
      local old = redis.call('GET', KEYS[1])
      if old then
        local ok, current = pcall(cjson.decode, old)
        if ok and current.memoryVersion and current.memoryVersion > tonumber(ARGV[3]) then return 0 end
      end
      redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
      return 1`,
      1,
      customerMemoryCacheKey(storeId, customerId),
      JSON.stringify(summary),
      String(CUSTOMER_MEMORY_CACHE_TTL_SECONDS),
      String(summary.memoryVersion),
    );
    return result === 1;
  }

  async invalidate(storeId: string, customerId: string): Promise<void> {
    await this.client.del(customerMemoryCacheKey(storeId, customerId));
  }
}
