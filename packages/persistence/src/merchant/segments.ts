import type { Pool, PoolClient } from 'pg';
import {
  SEGMENT_LIMITS,
  analyzeSegmentDefinition,
  isSegmentGroup,
  marketingAudienceSummarySchema,
  segmentArchiveRequestSchema,
  segmentCreateRequestSchema,
  segmentDefinitionSchema,
  segmentDetailSchema,
  segmentGroupSchema,
  segmentPreviewRequestSchema,
  segmentPreviewResponseSchema,
  segmentReviseRequestSchema,
  segmentSummarySchema,
  type CustomerLifecycle,
  type MarketingAudiencePort,
  type MarketingAudienceSummary,
  type SegmentCondition,
  type SegmentDetail,
  type SegmentGroup,
  type SegmentPreviewResponse,
  type SegmentSummary,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { MerchantAccessError, iso, merchantAudit, requirePermission, stableHash, type MerchantPrincipal } from './access.js';
import { ORDER_FACTS_LATERAL, lifecycleSql } from './crm.js';

/**
 * FL10 segmentation engine. Definitions are a bounded typed AST (validated by
 * the shared schema) compiled here into parameterized SQL over a fixed field
 * whitelist — values are always bind parameters, never SQL text. Evaluation
 * is deterministic for a given data snapshot and `asOf` instant. PostgreSQL
 * holds definitions, immutable revisions, evaluations and memberships.
 *
 * Purpose boundaries: memory-based conditions (preferences, intent) only match
 * customers whose personalization consent is currently granted. Membership in
 * a segment never authorizes marketing: the eligible audience is computed
 * separately from current explicit marketing permissions.
 */

type Param = (value: unknown) => string;

const VERIFIED_ORDER = `o.store_id = c.store_id AND o.customer_id = c.customer_id AND o.cancelled_at IS NULL AND NOT o.test`;
const PERSONALIZATION_GRANTED = `EXISTS (SELECT 1 FROM marketing_permissions pg WHERE pg.store_id = c.store_id AND pg.customer_id = c.customer_id AND pg.purpose = 'personalization' AND pg.granted)`;
const cmpSql = (cmp: 'gte' | 'lte' | 'eq') => (cmp === 'gte' ? '>=' : cmp === 'lte' ? '<=' : '=');

function compileCondition(cond: SegmentCondition, p: Param, asOf: string): string {
  switch (cond.field) {
    case 'last_order_within_days':
      return `(f.last_order_at IS NOT NULL AND f.last_order_at >= ${asOf} - make_interval(days => ${p(cond.value)}::int))`;
    case 'last_order_older_than_days':
      return `(f.last_order_at IS NOT NULL AND f.last_order_at < ${asOf} - make_interval(days => ${p(cond.value)}::int))`;
    case 'order_count':
      return cond.currency
        ? `((SELECT count(*) FROM customer_orders o WHERE ${VERIFIED_ORDER} AND o.currency = ${p(cond.currency)}) ${cmpSql(cond.cmp)} ${p(cond.value)}::int)`
        : `(COALESCE(f.order_count, 0) ${cmpSql(cond.cmp)} ${p(cond.value)}::int)`;
    case 'net_amount':
      return `EXISTS (SELECT 1 FROM customer_metrics m WHERE m.store_id = c.store_id AND m.customer_id = c.customer_id AND m.currency = ${p(cond.currency)} AND m.net_amount ${cmpSql(cond.cmp)} ${p(cond.value)}::numeric)`;
    case 'rfm_score': {
      const column = cond.dimension === 'R' ? 'recency_score' : cond.dimension === 'F' ? 'frequency_score' : 'monetary_score';
      return `EXISTS (SELECT 1 FROM customer_metrics m WHERE m.store_id = c.store_id AND m.customer_id = c.customer_id AND m.currency = ${p(cond.currency)} AND m.${column} ${cmpSql(cond.cmp)} ${p(cond.value)}::int)`;
    }
    case 'purchased_product':
      return `EXISTS (SELECT 1 FROM customer_order_items i JOIN customer_orders o ON o.store_id = i.store_id AND o.order_id = i.order_id WHERE ${VERIFIED_ORDER} AND i.product_gid = ${p(cond.productGid)})`;
    case 'purchased_product_type':
      return `EXISTS (SELECT 1 FROM customer_order_items i JOIN customer_orders o ON o.store_id = i.store_id AND o.order_id = i.order_id
        JOIN catalog_products cp ON cp.store_id = i.store_id AND cp.product_gid = i.product_gid
        WHERE ${VERIFIED_ORDER} AND lower(cp.product_type) = lower(${p(cond.value)}))`;
    case 'purchased_collection':
      return `EXISTS (SELECT 1 FROM customer_order_items i JOIN customer_orders o ON o.store_id = i.store_id AND o.order_id = i.order_id
        JOIN catalog_collection_members cm ON cm.store_id = i.store_id AND cm.product_gid = i.product_gid
        JOIN catalog_collections cc ON cc.store_id = cm.store_id AND cc.country = cm.country AND cc.language = cm.language AND cc.collection_gid = cm.collection_gid
        WHERE ${VERIFIED_ORDER} AND cc.handle = ${p(cond.handle)})`;
    case 'language':
      return `(lower(split_part(p.locale, '-', 1)) = ${p(cond.value)})`;
    case 'market_country':
      return `(upper(split_part(p.locale, '-', 2)) = ${p(cond.value)})`;
    case 'order_currency':
      return `EXISTS (SELECT 1 FROM customer_orders o WHERE ${VERIFIED_ORDER} AND o.currency = ${p(cond.value)})`;
    case 'lifecycle':
      return `(${lifecycleSql('f.order_count', 'f.last_order_at', asOf)} = ${p(cond.value)})`;
    case 'preference': {
      const value = cond.value !== undefined ? ` AND lower(cp.value) = lower(${p(cond.value)})` : '';
      const provenance = cond.provenance === 'DECLARED' ? ` AND cp.provenance = 'DECLARED'` : '';
      return `(${PERSONALIZATION_GRANTED} AND EXISTS (SELECT 1 FROM customer_preferences cp WHERE cp.store_id = c.store_id AND cp.customer_id = c.customer_id
        AND cp.subject = 'SELF' AND cp.memory_key = ${p(cond.key)} AND cp.polarity = ${p(cond.polarity)}${value}${provenance}
        AND (cp.expires_at IS NULL OR cp.expires_at > ${asOf})))`;
    }
    case 'purchase_intent': {
      const value = cond.value !== undefined ? ` AND lower(cp.value) = lower(${p(cond.value)})` : '';
      const where = cond.kind === 'GIFT' ? `cp.subject = 'GIFT'` : `cp.scope = 'OCCASION' AND cp.subject IN ('SELF','GIFT')`;
      return `(${PERSONALIZATION_GRANTED} AND EXISTS (SELECT 1 FROM customer_preferences cp WHERE cp.store_id = c.store_id AND cp.customer_id = c.customer_id
        AND ${where}${value} AND (cp.expires_at IS NULL OR cp.expires_at > ${asOf})))`;
    }
    case 'permission': {
      const exists = `EXISTS (SELECT 1 FROM marketing_permissions mp WHERE mp.store_id = c.store_id AND mp.customer_id = c.customer_id AND mp.purpose = ${p(cond.purpose)} AND mp.granted)`;
      return cond.granted ? exists : `NOT ${exists}`;
    }
  }
}

function compileGroup(group: SegmentGroup, p: Param, asOf: string): string {
  const parts = group.rules.map((rule) => (isSegmentGroup(rule) ? compileGroup(rule, p, asOf) : compileCondition(rule, p, asOf)));
  return `(${parts.join(group.op === 'AND' ? ' AND ' : ' OR ')})`;
}

/** Compile to a WHERE fragment; `$1` = store id, `$2` = asOf. Params appended after. */
export function compileSegment(definition: SegmentGroup, params: unknown[]): string {
  analyzeSegmentDefinition(definition);
  const p: Param = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  return compileGroup(definition, p, '$2::timestamptz');
}

const SEGMENT_FROM = `FROM customers c
  LEFT JOIN customer_profiles p ON p.store_id = c.store_id AND p.customer_id = c.customer_id
  ${ORDER_FACTS_LATERAL}`;
const ELIGIBLE_BASE = `c.store_id = $1 AND $2::timestamptz IS NOT NULL AND c.status = 'active' AND c.erased_at IS NULL`;

// ---------------------------------------------------------------------------
// Preview / count (no persistence)
// ---------------------------------------------------------------------------

export async function previewSegment(pool: Pool, principal: MerchantPrincipal, storeId: string, raw: unknown, asOf = new Date()): Promise<SegmentPreviewResponse> {
  requirePermission(principal, storeId, 'segments:read', 'customers:read');
  const { definition } = segmentPreviewRequestSchema.parse(raw);
  const analysis = analyzeSegmentDefinition(definition);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const params: unknown[] = [storeId, asOf];
    const where = compileSegment(definition, params);
    const count = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (SELECT 1 ${SEGMENT_FROM} WHERE ${ELIGIBLE_BASE} AND ${where} LIMIT ${SEGMENT_LIMITS.countCap + 1}) t`,
      params,
    );
    const sample = await client.query<{ customer_id: string; lifecycle: CustomerLifecycle; order_count: number; last_order_at: Date | null; locale: string | null }>(
      `SELECT c.customer_id, ${lifecycleSql('f.order_count', 'f.last_order_at', '$2::timestamptz')} AS lifecycle, COALESCE(f.order_count, 0) AS order_count, f.last_order_at, p.locale
       ${SEGMENT_FROM} WHERE ${ELIGIBLE_BASE} AND ${where} ORDER BY c.customer_id LIMIT ${SEGMENT_LIMITS.previewLimit}`,
      params,
    );
    const n = count.rows[0]?.n ?? 0;
    return segmentPreviewResponseSchema.parse({
      asOf: asOf.toISOString(),
      count: { value: Math.min(n, SEGMENT_LIMITS.countCap), capped: n > SEGMENT_LIMITS.countCap },
      sample: sample.rows.map((r) => ({ customerId: r.customer_id, lifecycle: r.lifecycle, orderCount: r.order_count, lastOrderAt: iso(r.last_order_at), locale: r.locale })),
      dependencies: analysis.dependencies,
    });
  });
}

// ---------------------------------------------------------------------------
// Definitions + immutable revisions
// ---------------------------------------------------------------------------

interface DefinitionRow {
  segment_id: string;
  name: string;
  description: string | null;
  status: 'ACTIVE' | 'ARCHIVED';
  current_revision: number;
  dependencies: string[];
  evaluated_revision: number | null;
  evaluated_at: Date | null;
  member_count: number | null;
  stale_since: Date | null;
  updated_at: Date;
}
const DEF_COLUMNS = 'segment_id, name, description, status, current_revision, dependencies, evaluated_revision, evaluated_at, member_count, stale_since, updated_at';

function toSummary(r: DefinitionRow): SegmentSummary {
  return segmentSummarySchema.parse({
    segmentId: r.segment_id,
    name: r.name,
    description: r.description,
    status: r.status,
    revision: r.current_revision,
    dependencies: r.dependencies,
    memberCount: r.member_count,
    evaluatedRevision: r.evaluated_revision,
    evaluatedAt: iso(r.evaluated_at),
    stale: r.status === 'ACTIVE' && (r.stale_since !== null || r.evaluated_revision !== r.current_revision),
    staleSince: iso(r.stale_since),
    updatedAt: r.updated_at.toISOString(),
  });
}

async function readDetailTx(client: PoolClient, storeId: string, segmentId: string): Promise<SegmentDetail> {
  const def = await client.query<DefinitionRow>(`SELECT ${DEF_COLUMNS} FROM segment_definitions WHERE store_id = $1 AND segment_id = $2`, [storeId, segmentId]);
  const d = def.rows[0];
  if (!d) throw new MerchantAccessError('NOT_FOUND');
  const revisions = await client.query<{ revision: number; definition: unknown; definition_hash: string; created_at: Date; created_by: string | null }>(
    `SELECT revision, definition, definition_hash, created_at, created_by FROM segment_revisions WHERE store_id = $1 AND segment_id = $2 ORDER BY revision DESC LIMIT 100`,
    [storeId, segmentId],
  );
  const current = revisions.rows.find((r) => r.revision === d.current_revision);
  const last = await client.query<{ status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SUPERSEDED'; revision: number; member_count: number | null; as_of: Date; completed_at: Date | null; error_code: string | null }>(
    `SELECT status, revision, member_count, as_of, completed_at, error_code FROM segment_evaluations WHERE store_id = $1 AND segment_id = $2 ORDER BY started_at DESC LIMIT 1`,
    [storeId, segmentId],
  );
  const l = last.rows[0];
  return segmentDetailSchema.parse({
    ...toSummary(d),
    definition: segmentGroupSchema.parse(current?.definition),
    revisions: revisions.rows.map((r) => ({ revision: r.revision, definitionHash: r.definition_hash, createdAt: r.created_at.toISOString(), createdBy: r.created_by })),
    lastEvaluation: l ? { status: l.status, revision: l.revision, memberCount: l.member_count, asOf: l.as_of.toISOString(), completedAt: iso(l.completed_at), errorCode: l.error_code } : null,
  });
}

export async function listSegments(pool: Pool, principal: MerchantPrincipal, storeId: string, includeArchived = false): Promise<SegmentSummary[]> {
  requirePermission(principal, storeId, 'segments:read');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rows = await client.query<DefinitionRow>(
      `SELECT ${DEF_COLUMNS} FROM segment_definitions WHERE store_id = $1 ${includeArchived ? '' : `AND status = 'ACTIVE'`} ORDER BY status, lower(name) LIMIT 200`,
      [storeId],
    );
    return rows.rows.map(toSummary);
  });
}

export async function readSegment(pool: Pool, principal: MerchantPrincipal, storeId: string, segmentId: string): Promise<SegmentDetail> {
  requirePermission(principal, storeId, 'segments:read');
  return scopedStoreTransaction(pool, storeId, (client) => readDetailTx(client, storeId, segmentId));
}

export async function createSegment(pool: Pool, principal: MerchantPrincipal, storeId: string, raw: unknown): Promise<{ segment: SegmentDetail; created: boolean }> {
  requirePermission(principal, storeId, 'segments:write');
  const input = segmentCreateRequestSchema.parse(raw);
  const { dependencies } = analyzeSegmentDefinition(input.definition);
  const hash = stableHash(input.definition);
  const key = `merchant:${principal.merchantUserId}:${input.idempotencyKey}`;
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const existing = await client.query<{ segment_id: string; hash: string }>(
      `SELECT d.segment_id, r.definition_hash AS hash FROM segment_definitions d JOIN segment_revisions r ON r.store_id = d.store_id AND r.segment_id = d.segment_id AND r.revision = 1
       WHERE d.store_id = $1 AND d.idempotency_key = $2`,
      [storeId, key],
    );
    if (existing.rows[0]) {
      if (existing.rows[0].hash !== hash) throw new MerchantAccessError('CONFLICT', 'IDEMPOTENCY_KEY_REUSED');
      return { segment: await readDetailTx(client, storeId, existing.rows[0].segment_id), created: false };
    }
    const dup = await client.query(`SELECT 1 FROM segment_definitions WHERE store_id = $1 AND status = 'ACTIVE' AND lower(name) = lower($2)`, [storeId, input.name]);
    if (dup.rowCount) throw new MerchantAccessError('CONFLICT', 'SEGMENT_NAME_TAKEN');
    const def = await client.query<{ segment_id: string }>(
      `INSERT INTO segment_definitions (store_id, name, description, dependencies, idempotency_key, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING segment_id`,
      [storeId, input.name, input.description ?? null, dependencies, key, principal.merchantUserId],
    );
    const segmentId = def.rows[0]!.segment_id;
    await client.query(
      `INSERT INTO segment_revisions (store_id, segment_id, revision, definition, definition_hash, dependencies, created_by) VALUES ($1,$2,1,$3::jsonb,$4,$5,$6)`,
      [storeId, segmentId, JSON.stringify(input.definition), hash, dependencies, principal.merchantUserId],
    );
    await merchantAudit(client, principal, 'segments.created', 'segment', segmentId, { revision: 1 });
    return { segment: await readDetailTx(client, storeId, segmentId), created: true };
  });
}

export async function reviseSegment(pool: Pool, principal: MerchantPrincipal, storeId: string, segmentId: string, raw: unknown): Promise<SegmentDetail> {
  requirePermission(principal, storeId, 'segments:write');
  const input = segmentReviseRequestSchema.parse(raw);
  const { dependencies } = analyzeSegmentDefinition(input.definition);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const def = await client.query<DefinitionRow>(`SELECT ${DEF_COLUMNS} FROM segment_definitions WHERE store_id = $1 AND segment_id = $2 FOR UPDATE`, [storeId, segmentId]);
    const d = def.rows[0];
    if (!d) throw new MerchantAccessError('NOT_FOUND');
    if (d.status !== 'ACTIVE' || d.current_revision !== input.expectedRevision) throw new MerchantAccessError('CONFLICT');
    if (input.name && input.name.toLowerCase() !== d.name.toLowerCase()) {
      const dup = await client.query(`SELECT 1 FROM segment_definitions WHERE store_id = $1 AND status = 'ACTIVE' AND lower(name) = lower($2) AND segment_id <> $3`, [storeId, input.name, segmentId]);
      if (dup.rowCount) throw new MerchantAccessError('CONFLICT', 'SEGMENT_NAME_TAKEN');
    }
    const next = d.current_revision + 1;
    await client.query(
      `INSERT INTO segment_revisions (store_id, segment_id, revision, definition, definition_hash, dependencies, created_by) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7)`,
      [storeId, segmentId, next, JSON.stringify(input.definition), stableHash(input.definition), dependencies, principal.merchantUserId],
    );
    await client.query(
      `UPDATE segment_definitions SET current_revision = $3, dependencies = $4, name = COALESCE($5, name), description = COALESCE($6, description), updated_at = now()
       WHERE store_id = $1 AND segment_id = $2`,
      [storeId, segmentId, next, dependencies, input.name ?? null, input.description ?? null],
    );
    await client.query(
      `UPDATE segment_evaluations SET status = 'SUPERSEDED', completed_at = COALESCE(completed_at, now()) WHERE store_id = $1 AND segment_id = $2 AND status IN ('QUEUED','RUNNING')`,
      [storeId, segmentId],
    );
    await merchantAudit(client, principal, 'segments.revised', 'segment', segmentId, { revision: next });
    return readDetailTx(client, storeId, segmentId);
  });
}

export async function archiveSegment(pool: Pool, principal: MerchantPrincipal, storeId: string, segmentId: string, raw: unknown): Promise<SegmentDetail> {
  requirePermission(principal, storeId, 'segments:write');
  const input = segmentArchiveRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const def = await client.query<DefinitionRow>(`SELECT ${DEF_COLUMNS} FROM segment_definitions WHERE store_id = $1 AND segment_id = $2 FOR UPDATE`, [storeId, segmentId]);
    const d = def.rows[0];
    if (!d) throw new MerchantAccessError('NOT_FOUND');
    if (d.status !== 'ACTIVE' || d.current_revision !== input.expectedRevision) throw new MerchantAccessError('CONFLICT');
    await client.query(`DELETE FROM segment_memberships WHERE store_id = $1 AND segment_id = $2`, [storeId, segmentId]);
    await client.query(
      `UPDATE segment_definitions SET status = 'ARCHIVED', archived_at = now(), member_count = NULL, updated_at = now() WHERE store_id = $1 AND segment_id = $2`,
      [storeId, segmentId],
    );
    await merchantAudit(client, principal, 'segments.archived', 'segment', segmentId, {});
    return readDetailTx(client, storeId, segmentId);
  });
}

// ---------------------------------------------------------------------------
// Durable evaluation (Hatchet) — fenced, deterministic, erasure-safe
// ---------------------------------------------------------------------------

export interface SegmentEvaluationResult {
  segmentId: string;
  status: 'COMPLETED' | 'SKIPPED_ARCHIVED' | 'ALREADY_COMPLETED' | 'NOT_FOUND';
  revision: number | null;
  memberCount: number | null;
  asOf: string | null;
}

export async function evaluateSegment(pool: Pool, storeId: string, segmentId: string, options: { idempotencyKey: string; asOf?: Date }): Promise<SegmentEvaluationResult> {
  const asOf = options.asOf ?? new Date();
  return scopedStoreTransaction(pool, storeId, async (client) => {
    // Row lock: concurrent revisions/archival wait; data-change triggers that
    // fire during evaluation re-mark the segment stale after we commit.
    const def = await client.query<DefinitionRow>(`SELECT ${DEF_COLUMNS} FROM segment_definitions WHERE store_id = $1 AND segment_id = $2 FOR UPDATE`, [storeId, segmentId]);
    const d = def.rows[0];
    if (!d) return { segmentId, status: 'NOT_FOUND', revision: null, memberCount: null, asOf: null };
    if (d.status !== 'ACTIVE') return { segmentId, status: 'SKIPPED_ARCHIVED', revision: d.current_revision, memberCount: null, asOf: null };
    const prior = await client.query<{ status: string; member_count: number | null; as_of: Date; revision: number }>(
      `SELECT status, member_count, as_of, revision FROM segment_evaluations WHERE store_id = $1 AND idempotency_key = $2`,
      [storeId, options.idempotencyKey],
    );
    if (prior.rows[0]?.status === 'COMPLETED') {
      return { segmentId, status: 'ALREADY_COMPLETED', revision: prior.rows[0].revision, memberCount: prior.rows[0].member_count, asOf: prior.rows[0].as_of.toISOString() };
    }
    const rev = await client.query<{ definition: unknown }>(`SELECT definition FROM segment_revisions WHERE store_id = $1 AND segment_id = $2 AND revision = $3`, [storeId, segmentId, d.current_revision]);
    const definition = segmentDefinitionSchema.parse(rev.rows[0]?.definition);
    const evaluation = await client.query<{ evaluation_id: string }>(
      `INSERT INTO segment_evaluations (store_id, segment_id, revision, status, as_of, idempotency_key) VALUES ($1,$2,$3,'RUNNING',$4,$5)
       ON CONFLICT (store_id, idempotency_key) DO UPDATE SET status = 'RUNNING', as_of = EXCLUDED.as_of, revision = EXCLUDED.revision, started_at = now(), error_code = NULL
       RETURNING evaluation_id`,
      [storeId, segmentId, d.current_revision, asOf, options.idempotencyKey],
    );
    const evaluationId = evaluation.rows[0]!.evaluation_id;
    await client.query(`DELETE FROM segment_memberships WHERE store_id = $1 AND segment_id = $2`, [storeId, segmentId]);
    const params: unknown[] = [storeId, asOf];
    const where = compileSegment(definition, params);
    params.push(segmentId, d.current_revision, evaluationId);
    const n = params.length;
    // FOR SHARE OF c: an erasure holding the customer row lock is waited for and
    // the row is re-checked (status/erased_at) — erased customers never re-enter.
    const inserted = await client.query(
      `INSERT INTO segment_memberships (store_id, segment_id, customer_id, revision, evaluation_id, as_of)
       SELECT $1, $${n - 2}::uuid, x.customer_id, $${n - 1}::int, $${n}::uuid, $2::timestamptz FROM (
         SELECT c.customer_id ${SEGMENT_FROM} WHERE ${ELIGIBLE_BASE} AND ${where} FOR SHARE OF c
       ) x`,
      params,
    );
    const memberCount = inserted.rowCount ?? 0;
    await client.query(
      `UPDATE segment_evaluations SET status = 'COMPLETED', member_count = $3, completed_at = now() WHERE store_id = $1 AND evaluation_id = $2`,
      [storeId, evaluationId, memberCount],
    );
    await client.query(
      `UPDATE segment_definitions SET evaluated_revision = current_revision, evaluated_at = $3, member_count = $4, stale_since = NULL WHERE store_id = $1 AND segment_id = $2`,
      [storeId, segmentId, asOf, memberCount],
    );
    return { segmentId, status: 'COMPLETED', revision: d.current_revision, memberCount, asOf: asOf.toISOString() };
  });
}

export async function listSegmentsNeedingEvaluation(pool: Pool, storeId: string, limit = 10): Promise<{ segmentId: string; revision: number }[]> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rows = await client.query<{ segment_id: string; current_revision: number }>(
      `SELECT segment_id, current_revision FROM segment_definitions
       WHERE store_id = $1 AND status = 'ACTIVE' AND (stale_since IS NOT NULL OR evaluated_revision IS DISTINCT FROM current_revision)
       ORDER BY evaluated_at NULLS FIRST, stale_since NULLS LAST, segment_id LIMIT $2`,
      [storeId, Math.min(Math.max(limit, 1), 50)],
    );
    return rows.rows.map((r) => ({ segmentId: r.segment_id, revision: r.current_revision }));
  });
}

/** Bounded recomputation sweep (Hatchet `vaarg.crm.segment_recompute`). */
export async function recomputeSegments(
  pool: Pool,
  storeId: string,
  options: { runKey: string; segmentId?: string; limit?: number; cancelled?: () => boolean },
): Promise<{ evaluated: number; skipped: number; results: SegmentEvaluationResult[] }> {
  const targets = options.segmentId
    ? [{ segmentId: options.segmentId, revision: 0 }]
    : await listSegmentsNeedingEvaluation(pool, storeId, options.limit ?? 10);
  const results: SegmentEvaluationResult[] = [];
  for (const target of targets) {
    if (options.cancelled?.()) break;
    results.push(await evaluateSegment(pool, storeId, target.segmentId, { idempotencyKey: `${options.runKey}:${target.segmentId}:${target.revision}` }));
  }
  return {
    evaluated: results.filter((r) => r.status === 'COMPLETED').length,
    skipped: results.filter((r) => r.status !== 'COMPLETED').length,
    results,
  };
}

// ---------------------------------------------------------------------------
// Eligible marketing audience (separate from segmentation; FL11 port)
// ---------------------------------------------------------------------------

const AUDIENCE_DEFINITION =
  'Eligible = current segment members whose customer record is active (not erased) AND whose marketing_email permission is currently granted. Evaluated live at request time; segment membership alone never authorizes marketing. FL11 must re-check at send time.';

async function summarizeTx(client: PoolClient, storeId: string, segmentId: string): Promise<MarketingAudienceSummary> {
  const def = await client.query<DefinitionRow>(`SELECT ${DEF_COLUMNS} FROM segment_definitions WHERE store_id = $1 AND segment_id = $2`, [storeId, segmentId]);
  const d = def.rows[0];
  if (!d || d.status !== 'ACTIVE') throw new MerchantAccessError('NOT_FOUND');
  const counts = await client.query<{ members: number; eligible: number; withdrawn: number; no_permission: number; erased: number }>(
    `SELECT count(*)::int AS members,
            count(*) FILTER (WHERE c.status = 'active' AND c.erased_at IS NULL AND mp.granted IS TRUE)::int AS eligible,
            count(*) FILTER (WHERE c.status = 'active' AND c.erased_at IS NULL AND mp.granted IS FALSE)::int AS withdrawn,
            count(*) FILTER (WHERE c.status = 'active' AND c.erased_at IS NULL AND mp.granted IS NULL)::int AS no_permission,
            count(*) FILTER (WHERE c.status <> 'active' OR c.erased_at IS NOT NULL)::int AS erased
     FROM segment_memberships sm
     JOIN customers c ON c.store_id = sm.store_id AND c.customer_id = sm.customer_id
     LEFT JOIN marketing_permissions mp ON mp.store_id = sm.store_id AND mp.customer_id = sm.customer_id AND mp.purpose = 'marketing_email'
     WHERE sm.store_id = $1 AND sm.segment_id = $2`,
    [storeId, segmentId],
  );
  const c = counts.rows[0]!;
  return marketingAudienceSummarySchema.parse({
    segmentId,
    revision: d.current_revision,
    purpose: 'marketing_email',
    asOf: new Date().toISOString(),
    members: c.members,
    eligible: c.eligible,
    excluded: { noPermission: c.no_permission, withdrawn: c.withdrawn, erased: c.erased },
    membershipStale: d.stale_since !== null || d.evaluated_revision !== d.current_revision,
    definition: AUDIENCE_DEFINITION,
  });
}

export async function summarizeMarketingAudience(pool: Pool, principal: MerchantPrincipal, storeId: string, segmentId: string): Promise<MarketingAudienceSummary> {
  requirePermission(principal, storeId, 'audience:marketing', 'segments:read');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const summary = await summarizeTx(client, storeId, segmentId);
    await merchantAudit(client, principal, 'audience.summarized', 'segment', segmentId, { eligible: summary.eligible });
    return summary;
  });
}

/** FL11 port implementation (system use; callers must hold audience:marketing upstream). */
export function createMarketingAudiencePort(pool: Pool): MarketingAudiencePort {
  return {
    summarizeEligibleAudience: (storeId, segmentId) => scopedStoreTransaction(pool, storeId, (client) => summarizeTx(client, storeId, segmentId)),
    listEligibleCustomerIds: (storeId, segmentId, options) =>
      scopedStoreTransaction(pool, storeId, async (client) => {
        const limit = Math.min(Math.max(options.limit, 1), 500);
        const rows = await client.query<{ customer_id: string }>(
          `SELECT sm.customer_id FROM segment_memberships sm
           JOIN segment_definitions d ON d.store_id = sm.store_id AND d.segment_id = sm.segment_id AND d.status = 'ACTIVE'
           JOIN customers c ON c.store_id = sm.store_id AND c.customer_id = sm.customer_id AND c.status = 'active' AND c.erased_at IS NULL
           JOIN marketing_permissions mp ON mp.store_id = sm.store_id AND mp.customer_id = sm.customer_id AND mp.purpose = 'marketing_email' AND mp.granted
           WHERE sm.store_id = $1 AND sm.segment_id = $2 AND ($3::uuid IS NULL OR sm.customer_id > $3::uuid)
           ORDER BY sm.customer_id LIMIT $4`,
          [storeId, segmentId, options.after ?? null, limit + 1],
        );
        const page = rows.rows.slice(0, limit).map((r) => r.customer_id);
        return { customerIds: page, nextAfter: rows.rows.length > limit ? page[page.length - 1] ?? null : null };
      }),
  };
}
