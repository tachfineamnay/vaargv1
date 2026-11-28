import type { Pool, PoolClient } from 'pg';
import {
  campaignApproveRequestSchema,
  campaignCancelRequestSchema,
  campaignContentUpdateRequestSchema,
  campaignContentSchema,
  campaignCreateRequestSchema,
  campaignDetailSchema,
  campaignFrequencyPolicySchema,
  campaignListResponseSchema,
  campaignMetricsSchema,
  campaignRecipientPageSchema,
  campaignRevisionDetailSchema,
  campaignScheduleRequestSchema,
  campaignUpdateRequestSchema,
  type CampaignApproval,
  type CampaignContent,
  type CampaignDetail,
  type CampaignDraftVariation,
  type CampaignListResponse,
  type CampaignMetrics,
  type CampaignRecipientPage,
  type CampaignRevisionDetail,
  type CampaignStatus,
  type CampaignFrequencyPolicy,
  type VerifiedProductClaim,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { MerchantAccessError, iso, merchantAudit, normalizeDecimal, requirePermission, stableHash, type MerchantPrincipal } from '../merchant/access.js';
import { loadEmailCipher, marketingEmailHash } from './config.js';

/**
 * FL11 campaign domain: store-scoped campaigns with objective/brief, audience
 * binding, product references, frequency + scheduling policy, immutable
 * revisions, human approval bound to the exact revision (content hash,
 * audience policy, maximum recipients, cost ceiling, schedule), scheduled
 * execution, cancellation and the recipient delivery ledger.
 *
 * Authorization: every entry point re-checks the merchant principal (role →
 * permission → purpose) at the persistence boundary behind the API guards.
 * Support operators hold no campaigns:* permission, and there is no code path
 * that lets an agent principal approve or dispatch: approval and dispatch
 * functions require a verified human merchant principal.
 */

export class CampaignError extends Error {
  constructor(
    readonly code:
      | 'NOT_FOUND'
      | 'CONFLICT'
      | 'INVALID_TRANSITION'
      | 'APPROVAL_MISMATCH'
      | 'AUDIENCE_STALE'
      | 'PRODUCT_UNVERIFIED'
      | 'RECIPIENT_BOUND_LIMIT'
      | 'EMAIL_CIPHER_UNAVAILABLE',
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'CampaignError';
  }
}

const LIST_COLUMNS = `c.campaign_id, c.name, c.objective, c.status, c.segment_id, s.name AS segment_name,
  c.language, c.market_country, c.current_revision, c.scheduled_at, c.cancelled_at, c.failure_reason,
  c.individual_variations, c.updated_at`;

interface ListRow {
  campaign_id: string;
  name: string;
  objective: string;
  status: CampaignStatus;
  segment_id: string;
  segment_name: string | null;
  language: string;
  market_country: string;
  current_revision: number | null;
  scheduled_at: Date | null;
  cancelled_at: Date | null;
  failure_reason: string | null;
  individual_variations: boolean;
  updated_at: Date;
}

async function approvedRevisionTx(client: PoolClient, storeId: string, campaignId: string): Promise<number | null> {
  const row = await client.query<{ revision: number }>(
    `SELECT cr.revision FROM campaign_approvals a
     JOIN campaign_revisions cr ON cr.store_id = a.store_id AND cr.campaign_id = a.campaign_id AND cr.revision = a.revision
     WHERE a.store_id = $1 AND a.campaign_id = $2
     ORDER BY a.approved_at DESC LIMIT 1`,
    [storeId, campaignId],
  );
  return row.rows[0]?.revision ?? null;
}

async function eligibleCountTx(client: PoolClient, storeId: string, campaignId: string): Promise<number | null> {
  const row = await client.query<{ eligible: number }>(
    `SELECT eligible_count AS eligible FROM campaign_audience_snapshots
     WHERE store_id = $1 AND campaign_id = $2 ORDER BY created_at DESC LIMIT 1`,
    [storeId, campaignId],
  );
  return row.rows[0]?.eligible ?? null;
}

function toSummary(row: ListRow, approvedRevision: number | null, eligible: number | null) {
  return {
    campaignId: row.campaign_id,
    name: row.name,
    objective: row.objective,
    status: row.status,
    segmentId: row.segment_id,
    segmentName: row.segment_name,
    language: row.language,
    market: row.market_country,
    currentRevision: row.current_revision,
    approvedRevision,
    scheduledAt: iso(row.scheduled_at),
    audienceEligible: eligible,
    cancelledAt: iso(row.cancelled_at),
    failureReason: row.failure_reason,
    individualVariations: row.individual_variations,
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function listCampaigns(pool: Pool, principal: MerchantPrincipal, storeId: string): Promise<CampaignListResponse> {
  requirePermission(principal, storeId, 'campaigns:read');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rows = await client.query<ListRow>(
      `SELECT ${LIST_COLUMNS} FROM campaigns c
       LEFT JOIN segment_definitions s ON s.store_id = c.store_id AND s.segment_id = c.segment_id
       WHERE c.store_id = $1 ORDER BY c.updated_at DESC LIMIT 200`,
      [storeId],
    );
    const items = [];
    for (const row of rows.rows) {
      items.push(toSummary(row, await approvedRevisionTx(client, storeId, row.campaign_id), await eligibleCountTx(client, storeId, row.campaign_id)));
    }
    return campaignListResponseSchema.parse({ campaigns: items });
  });
}

interface RevisionRow {
  revision: number;
  segment_id: string;
  content: unknown;
  content_hash: string;
  draft_engine: 'manual' | 'synthetic-fixture-v1' | 'marketing-agent';
  segment_revision: number;
  audience_policy: unknown;
  max_recipients: number;
  cost_ceiling_amount: string;
  cost_ceiling_currency: string;
  variations: unknown;
  product_claims: unknown;
  created_at: Date;
}

interface ApprovalRow {
  revision: number;
  content_hash: string;
  audience_policy_hash: string;
  max_recipients: number;
  cost_ceiling_amount: string;
  cost_ceiling_currency: string;
  schedule_at: Date | null;
  approval_signature: string;
  approved_by: string;
  approved_at: Date;
}

function toRevisionDetail(row: RevisionRow, approvedAt: string | null): CampaignRevisionDetail {
  return campaignRevisionDetailSchema.parse({
    revision: row.revision,
    contentHash: row.content_hash,
    draftEngine: row.draft_engine,
    segmentRevision: row.segment_revision,
    audiencePolicy: campaignFrequencyPolicySchema.parse(row.audience_policy),
    maxRecipients: row.max_recipients,
    costCeiling: { amount: normalizeDecimal(row.cost_ceiling_amount), currency: row.cost_ceiling_currency },
    createdAt: row.created_at.toISOString(),
    approvedAt,
    content: campaignContentSchema.parse(row.content),
    productClaims: (row.product_claims as VerifiedProductClaim[]) ?? [],
    variations: (row.variations as CampaignDraftVariation[]) ?? [],
  });
}

async function readCampaignTx(client: PoolClient, storeId: string, campaignId: string): Promise<CampaignDetail> {
  const rows = await client.query<ListRow & { brief: string; product_gids: string[]; frequency_policy: unknown; dispatch_started_at: Date | null; completed_at: Date | null; created_at: Date }>(
    `SELECT ${LIST_COLUMNS}, c.brief, c.product_gids, c.frequency_policy, c.dispatch_started_at, c.completed_at, c.created_at
     FROM campaigns c
     LEFT JOIN segment_definitions s ON s.store_id = c.store_id AND s.segment_id = c.segment_id
     WHERE c.store_id = $1 AND c.campaign_id = $2`,
    [storeId, campaignId],
  );
  const row = rows.rows[0];
  if (!row) throw new MerchantAccessError('NOT_FOUND');

  const revisionRow = row.current_revision
    ? (
        await client.query<RevisionRow>(
          `SELECT revision, segment_id, content, content_hash, draft_engine, segment_revision, audience_policy,
                  max_recipients, cost_ceiling_amount, cost_ceiling_currency, variations, product_claims, created_at
           FROM campaign_revisions WHERE store_id = $1 AND campaign_id = $2 AND revision = $3`,
          [storeId, campaignId, row.current_revision],
        )
      ).rows[0]
    : undefined;
  const approvalRow = revisionRow
    ? (
        await client.query<ApprovalRow>(
          `SELECT * FROM campaign_approvals WHERE store_id = $1 AND campaign_id = $2 AND revision = $3`,
          [storeId, campaignId, revisionRow.revision],
        )
      ).rows[0]
    : undefined;

  const snapshotRow = (
    await client.query<{ snapshot_id: string; revision: number; segment_id: string; segment_revision: number; as_of: Date; member_count: number; eligible_count: number; exclusions: unknown; bound_recipients: number; binding_capped: boolean }>(
      `SELECT snapshot_id, revision, segment_id, segment_revision, as_of, member_count, eligible_count, exclusions, bound_recipients, binding_capped
       FROM campaign_audience_snapshots WHERE store_id = $1 AND campaign_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [storeId, campaignId],
    )
  ).rows[0];

  const segmentDef = (
    await client.query<{ definition: unknown; stale_since: Date | null; evaluated_revision: number | null; current_revision: number }>(
      `SELECT r.definition, d.stale_since, d.evaluated_revision, d.current_revision
       FROM segment_definitions d
       JOIN segment_revisions r ON r.store_id = d.store_id AND r.segment_id = d.segment_id AND r.revision = d.current_revision
       WHERE d.store_id = $1 AND d.segment_id = $2`,
      [storeId, row.segment_id],
    )
  ).rows[0];

  const approvedRevision = await approvedRevisionTx(client, storeId, campaignId);
  const eligible = await eligibleCountTx(client, storeId, campaignId);
  const metrics = await metricsTx(client, storeId, campaignId, approvedRevision, { unitCostAmount: '0', currency: revisionRow?.cost_ceiling_currency ?? 'EUR' }, revisionRow?.cost_ceiling_amount ?? null);

  return campaignDetailSchema.parse({
    ...toSummary(row, approvedRevision, eligible),
    brief: row.brief,
    productGids: row.product_gids,
    frequency: campaignFrequencyPolicySchema.parse(row.frequency_policy),
    revision: revisionRow ? toRevisionDetail(revisionRow, iso(approvalRow?.approved_at)) : null,
    approval: approvalRow
      ? ({
          revision: approvalRow.revision,
          contentHash: approvalRow.content_hash,
          audiencePolicyHash: approvalRow.audience_policy_hash,
          maxRecipients: approvalRow.max_recipients,
          costCeiling: { amount: normalizeDecimal(approvalRow.cost_ceiling_amount), currency: approvalRow.cost_ceiling_currency },
          scheduleAt: iso(approvalRow.schedule_at),
          approvalSignature: approvalRow.approval_signature,
          approvedBy: approvalRow.approved_by,
          approvedAt: approvalRow.approved_at.toISOString(),
        } satisfies CampaignApproval)
      : null,
    audienceSnapshot: snapshotRow
      ? {
          snapshotId: snapshotRow.snapshot_id,
          campaignId,
          revision: snapshotRow.revision,
          segmentId: snapshotRow.segment_id,
          segmentRevision: snapshotRow.segment_revision,
          membershipStale: segmentDef?.stale_since !== null || segmentDef?.evaluated_revision !== segmentDef?.current_revision,
          asOf: snapshotRow.as_of.toISOString(),
          memberCount: snapshotRow.member_count,
          eligibleCount: snapshotRow.eligible_count,
          exclusions: (snapshotRow.exclusions as Record<string, number>) ?? {},
          boundRecipients: snapshotRow.bound_recipients,
          bindingCapped: snapshotRow.binding_capped,
        }
      : null,
    metrics,
    segmentDefinition: (segmentDef?.definition as never) ?? null,
    segmentStale: segmentDef ? segmentDef.stale_since !== null || segmentDef.evaluated_revision !== segmentDef.current_revision : true,
  });
}

export async function readCampaign(pool: Pool, principal: MerchantPrincipal, storeId: string, campaignId: string): Promise<CampaignDetail> {
  requirePermission(principal, storeId, 'campaigns:read');
  return scopedStoreTransaction(pool, storeId, (client) => readCampaignTx(client, storeId, campaignId));
}

// ---------------------------------------------------------------------------
// Creation and bounded edits (pre-approval)
// ---------------------------------------------------------------------------

export async function createCampaign(pool: Pool, principal: MerchantPrincipal, storeId: string, raw: unknown): Promise<{ campaign: CampaignDetail; created: boolean }> {
  requirePermission(principal, storeId, 'campaigns:write');
  const input = campaignCreateRequestSchema.parse(raw);
  const key = `merchant:${principal.merchantUserId}:${input.idempotencyKey}`;
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const existing = await client.query<{ campaign_id: string }>(`SELECT campaign_id FROM campaigns WHERE store_id = $1 AND idempotency_key = $2`, [storeId, key]);
    if (existing.rows[0]) {
      return { campaign: await readCampaignTx(client, storeId, existing.rows[0].campaign_id), created: false };
    }
    const dup = await client.query(`SELECT 1 FROM campaigns WHERE store_id = $1 AND status <> 'CANCELLED' AND lower(name) = lower($2)`, [storeId, input.name]);
    if (dup.rowCount) throw new MerchantAccessError('CONFLICT', 'CAMPAIGN_NAME_TAKEN');
    const segment = await client.query<{ status: string }>(`SELECT status FROM segment_definitions WHERE store_id = $1 AND segment_id = $2`, [storeId, input.segmentId]);
    if (!segment.rows[0] || segment.rows[0].status !== 'ACTIVE') throw new CampaignError('NOT_FOUND', 'SEGMENT_NOT_FOUND');
    // Product references must exist in the verified catalog projection for the
    // campaign market; unverifiable references are rejected outright.
    for (const gid of input.productGids) {
      const product = await client.query(`SELECT 1 FROM catalog_products WHERE store_id = $1 AND country = $2 AND language = $3 AND product_gid = $4 AND visible`, [storeId, input.market, input.language.toUpperCase(), gid]);
      if (!product.rowCount) throw new CampaignError('PRODUCT_UNVERIFIED', gid);
    }
    const inserted = await client.query<{ campaign_id: string }>(
      `INSERT INTO campaigns (store_id, name, objective, brief, segment_id, language, market_country, product_gids, frequency_policy, individual_variations, scheduled_at, idempotency_key, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text[],$9::jsonb,$10,$11,$12,$13) RETURNING campaign_id`,
      [storeId, input.name, input.objective, input.brief, input.segmentId, input.language, input.market, input.productGids, JSON.stringify(input.frequency), input.individualVariations, input.scheduleAt ?? null, key, principal.merchantUserId],
    );
    await merchantAudit(client, principal, 'campaigns.created', 'campaign', inserted.rows[0]!.campaign_id, { objective: input.objective });
    return { campaign: await readCampaignTx(client, storeId, inserted.rows[0]!.campaign_id), created: true };
  });
}

export async function updateCampaign(pool: Pool, principal: MerchantPrincipal, storeId: string, campaignId: string, raw: unknown): Promise<CampaignDetail> {
  requirePermission(principal, storeId, 'campaigns:write');
  const input = campaignUpdateRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const current = await client.query<{ status: string; current_revision: number | null; name: string }>(
      `SELECT status, current_revision, name FROM campaigns WHERE store_id = $1 AND campaign_id = $2 FOR UPDATE`,
      [storeId, campaignId],
    );
    const c = current.rows[0];
    if (!c) throw new MerchantAccessError('NOT_FOUND');
    const editable = ['DRAFT', 'READY_FOR_REVIEW', 'APPROVED', 'SCHEDULED', 'PREPARING'].includes(c.status);
    if (!editable) throw new CampaignError('INVALID_TRANSITION', `status ${c.status} is not editable`);
    if ((c.current_revision ?? 1) !== input.expectedRevision) throw new MerchantAccessError('CONFLICT', 'EXPECTED_REVISION_MISMATCH');
    if (input.name && input.name.toLowerCase() !== c.name.toLowerCase()) {
      const dup = await client.query(`SELECT 1 FROM campaigns WHERE store_id = $1 AND status <> 'CANCELLED' AND lower(name) = lower($2) AND campaign_id <> $3`, [storeId, input.name, campaignId]);
      if (dup.rowCount) throw new MerchantAccessError('CONFLICT', 'CAMPAIGN_NAME_TAKEN');
    }
    if (input.segmentId) {
      const segment = await client.query<{ status: string }>(`SELECT status FROM segment_definitions WHERE store_id = $1 AND segment_id = $2`, [storeId, input.segmentId]);
      if (!segment.rows[0] || segment.rows[0].status !== 'ACTIVE') throw new CampaignError('NOT_FOUND', 'SEGMENT_NOT_FOUND');
    }
    // Editing anything that changes WHO or WHAT is sent invalidates approvals:
    // the approved revision remains approved but the campaign falls back to
    // READY_FOR_REVIEW for a new revision and a new human approval.
    const audienceChanged = input.segmentId !== undefined || input.language !== undefined || input.market !== undefined;
    const resolved = input.productGids
      ? await client.query<{ market_country: string; language: string }>(`SELECT market_country, language FROM campaigns WHERE store_id = $1 AND campaign_id = $2`, [storeId, campaignId])
      : null;
    const market = input.market ?? resolved?.rows[0]?.market_country;
    const language = input.language ?? resolved?.rows[0]?.language;
    for (const gid of input.productGids ?? []) {
      const product = await client.query(`SELECT 1 FROM catalog_products WHERE store_id = $1 AND country = $2 AND language = $3 AND product_gid = $4 AND visible`, [storeId, market, language?.toUpperCase(), gid]);
      if (!product.rowCount) throw new CampaignError('PRODUCT_UNVERIFIED', gid);
    }
    await client.query(
      `UPDATE campaigns SET
         name = COALESCE($3, name), objective = COALESCE($4, objective), brief = COALESCE($5, brief),
         segment_id = COALESCE($6, segment_id), language = COALESCE($7, language),
         market_country = COALESCE($8, market_country), product_gids = COALESCE($9::text[], product_gids),
         frequency_policy = COALESCE($10::jsonb, frequency_policy),
         individual_variations = COALESCE($13, individual_variations),
         scheduled_at = CASE WHEN $11::timestamptz IS NULL THEN scheduled_at ELSE $11::timestamptz END,
         status = CASE WHEN $12 THEN 'READY_FOR_REVIEW'::text WHEN status = 'APPROVED' AND $11::timestamptz IS NOT NULL THEN 'SCHEDULED' ELSE status END,
         updated_at = now()
       WHERE store_id = $1 AND campaign_id = $2`,
      [storeId, campaignId, input.name ?? null, input.objective ?? null, input.brief ?? null, input.segmentId ?? null, input.language ?? null, input.market ?? null,
        input.productGids ?? null, input.frequency ? JSON.stringify(input.frequency) : null, input.scheduleAt ?? null, audienceChanged, input.individualVariations ?? null],
    );
    await merchantAudit(client, principal, 'campaigns.updated', 'campaign', campaignId, {});
    return readCampaignTx(client, storeId, campaignId);
  });
}

/**
 * Manual content editing (independent from AI): persists merchant-authored
 * content as a NEW immutable revision with verified product claim snapshots.
 * An existing approval applies only to its own revision; the campaign returns
 * to READY_FOR_REVIEW.
 */
export async function saveCampaignContent(pool: Pool, principal: MerchantPrincipal, storeId: string, campaignId: string, raw: unknown): Promise<{ revision: number; contentHash: string; status: CampaignStatus }> {
  requirePermission(principal, storeId, 'campaigns:write');
  const input = campaignContentUpdateRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const current = await client.query<{ status: string; current_revision: number | null; segment_id: string; frequency_policy: unknown; language: string; market_country: string; current_segment_revision: number }>(
      `SELECT c.status, c.current_revision, c.segment_id, c.frequency_policy, c.language, c.market_country,
              s.current_revision AS current_segment_revision
       FROM campaigns c JOIN segment_definitions s ON s.store_id = c.store_id AND s.segment_id = c.segment_id
       WHERE c.store_id = $1 AND c.campaign_id = $2 FOR UPDATE OF c`,
      [storeId, campaignId],
    );
    const c = current.rows[0];
    if (!c) throw new MerchantAccessError('NOT_FOUND');
    if (['DISPATCHING', 'COMPLETED', 'CANCELLED', 'FAILED', 'SCHEDULED'].includes(c.status)) {
      throw new CampaignError('INVALID_TRANSITION', `content is locked in status ${c.status}`);
    }
    if ((c.current_revision ?? 1) !== input.expectedRevision) throw new MerchantAccessError('CONFLICT', 'EXPECTED_REVISION_MISMATCH');
    const claims = await verifyProductClaimsTx(client, storeId, c.market_country, c.language.toUpperCase(), contentProducts(input.content), null);
    const next = (c.current_revision ?? 0) + 1;
    const contentHash = stableHash(input.content);
    await client.query(
      `INSERT INTO campaign_revisions (store_id, campaign_id, revision, segment_id, content, content_hash, draft_engine, segment_revision, audience_policy,
         max_recipients, cost_ceiling_amount, cost_ceiling_currency, variations, product_claims, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,'manual',$7,$8::jsonb, $9, '0', $10, '[]'::jsonb, $11::jsonb, $12)`,
      [storeId, campaignId, next, c.segment_id, JSON.stringify(input.content), contentHash, c.current_segment_revision, c.frequency_policy, 200000, c.market_country === '' ? 'EUR' : 'EUR', JSON.stringify(claims), principal.merchantUserId],
    );
    await client.query(`UPDATE campaigns SET current_revision = $3, status = 'READY_FOR_REVIEW', updated_at = now() WHERE store_id = $1 AND campaign_id = $2`, [storeId, campaignId, next]);
    await merchantAudit(client, principal, 'campaigns.content_saved', 'campaign', campaignId, { revision: next });
    return { revision: next, contentHash, status: 'READY_FOR_REVIEW' };
  });
}

function contentProducts(content: CampaignContent): string[] {
  return [...new Set(content.blocks.flatMap((b) => (b.kind === 'productList' ? b.productGids : [])))];
}

/** Re-verified at revision creation AND at dispatch: claims must match the catalog projection exactly. */
export async function verifyProductClaimsTx(
  client: PoolClient,
  storeId: string,
  market: string,
  language: string,
  productGids: string[],
  expected: VerifiedProductClaim[] | null,
): Promise<VerifiedProductClaim[]> {
  if (productGids.length === 0) return [];
  const rows = await client.query<{ product_gid: string; title: string; handle: string; price_amount: string; currency: string; available_for_sale: boolean; observed_at: Date }>(
    `SELECT DISTINCT ON (p.product_gid) p.product_gid, p.title, p.handle, v.price_amount, v.currency, p.available_for_sale, p.observed_at
     FROM catalog_products p
     LEFT JOIN catalog_variants v ON v.store_id = p.store_id AND v.country = p.country AND v.language = p.language AND v.product_gid = p.product_gid AND v.position = 0
     WHERE p.store_id = $1 AND p.country = $2 AND p.language = $3 AND p.product_gid = ANY($4::text[]) AND p.visible`,
    [storeId, market, language, productGids],
  );
  const claims: VerifiedProductClaim[] = rows.rows.map((r) => ({
    productGid: r.product_gid,
    title: r.title.slice(0, 400),
    handle: r.handle.slice(0, 255),
    price: normalizeDecimal(r.price_amount ?? '0'),
    currency: r.currency,
    availableForSale: r.available_for_sale,
    observedAt: r.observed_at.toISOString(),
  }));
  if (claims.length !== productGids.length) {
    throw new CampaignError('PRODUCT_UNVERIFIED', `missing ${productGids.length - claims.length} verified products`);
  }
  if (expected && expected.length === claims.length) {
    for (let i = 0; i < claims.length; i += 1) {
      const e = expected[i]!;
      const a = claims.find((c) => c.productGid === e.productGid);
      if (!a || a.title !== e.title || a.price !== e.price || a.currency !== e.currency || a.availableForSale !== e.availableForSale) {
        throw new CampaignError('PRODUCT_UNVERIFIED', 'PRODUCT_CLAIMS_CHANGED');
      }
    }
  }
  return claims;
}

// ---------------------------------------------------------------------------
// Human approval (owner/authorized merchant only; agents have no path here)
// ---------------------------------------------------------------------------

export function approvalSignature(parts: { revision: number; contentHash: string; audiencePolicyHash: string; maxRecipients: number; ceilingAmount: string; ceilingCurrency: string; scheduleAt: string | null }): string {
  return stableHash({
    revision: parts.revision,
    contentHash: parts.contentHash,
    audiencePolicyHash: parts.audiencePolicyHash,
    maxRecipients: parts.maxRecipients,
    costCeiling: `${parts.ceilingAmount}:${parts.ceilingCurrency}`,
    scheduleAt: parts.scheduleAt,
    purpose: 'campaign_approval_v1',
  });
}

export async function approveCampaignRevision(pool: Pool, principal: MerchantPrincipal, storeId: string, campaignId: string, raw: unknown): Promise<CampaignDetail> {
  requirePermission(principal, storeId, 'campaigns:approve');
  const input = campaignApproveRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const campaign = await client.query<{ status: string; current_revision: number | null; segment_id: string; frequency_policy: unknown; market_country: string; language: string }>(
      `SELECT status, current_revision, segment_id, frequency_policy, market_country, language FROM campaigns WHERE store_id = $1 AND campaign_id = $2 FOR UPDATE`,
      [storeId, campaignId],
    );
    const c = campaign.rows[0];
    if (!c) throw new MerchantAccessError('NOT_FOUND');
    if (!['READY_FOR_REVIEW', 'APPROVED', 'SCHEDULED'].includes(c.status)) {
      throw new CampaignError('INVALID_TRANSITION', `cannot approve in status ${c.status}`);
    }
    if (c.current_revision !== input.revision) throw new CampaignError('APPROVAL_MISMATCH', 'revision is not the current revision');

    const rev = await client.query<RevisionRow & { content: CampaignContent }>(
      `SELECT revision, segment_id, content, content_hash, draft_engine, segment_revision, audience_policy, max_recipients, cost_ceiling_amount, cost_ceiling_currency, variations, product_claims, created_at
       FROM campaign_revisions WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 FOR UPDATE`,
      [storeId, campaignId, input.revision],
    );
    const revision = rev.rows[0];
    if (!revision) throw new MerchantAccessError('NOT_FOUND');

    // Approval binds the EXACT content shown to the approver.
    if (revision.content_hash !== input.contentHash) throw new CampaignError('APPROVAL_MISMATCH', 'content hash mismatch');

    // Segment membership freshness: a stale segment cannot approve an audience.
    const segment = await client.query<{ status: string; stale_since: Date | null; evaluated_revision: number | null; current_revision: number }>(
      `SELECT status, stale_since, evaluated_revision, current_revision FROM segment_definitions WHERE store_id = $1 AND segment_id = $2 FOR SHARE`,
      [storeId, revision.segment_id],
    );
    const s = segment.rows[0];
    if (!s || s.status !== 'ACTIVE' || s.stale_since !== null || s.evaluated_revision !== revision.segment_revision) {
      throw new CampaignError('AUDIENCE_STALE', 'segment membership is stale or segment revision changed; recompute before approval');
    }

    // Bind the audience at approval: recipients are materialized from the
    // snapshot and never silently extended afterwards.
    const frequency = campaignFrequencyPolicySchema.parse(c.frequency_policy);
    // Recipient emails are encrypted at binding time when the server-only key
    // is configured; without it, rows bind WITHOUT a usable address and the
    // dispatch admission fails closed (fail-closed privacy default).
    const cipher = loadEmailCipher();
    const binding = await bindRecipientsTx(client, storeId, campaignId, input.revision, revision.segment_id, input.maxRecipients, frequency, cipher);

    const audiencePolicyHash = stableHash(revision.audience_policy);
    const signature = approvalSignature({
      revision: input.revision,
      contentHash: revision.content_hash,
      audiencePolicyHash,
      maxRecipients: input.maxRecipients,
      ceilingAmount: input.costCeiling.amount,
      ceilingCurrency: input.costCeiling.currency,
      scheduleAt: input.scheduleAt,
    });
    await client.query(
      `INSERT INTO campaign_approvals (store_id, campaign_id, revision, content_hash, audience_policy_hash, max_recipients, cost_ceiling_amount, cost_ceiling_currency, schedule_at, approval_signature, approved_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (store_id, campaign_id, revision) DO NOTHING`,
      [storeId, campaignId, input.revision, revision.content_hash, audiencePolicyHash, input.maxRecipients, input.costCeiling.amount, input.costCeiling.currency, input.scheduleAt, signature, principal.merchantUserId],
    );
    await client.query(
      `INSERT INTO campaign_audience_snapshots (store_id, campaign_id, revision, segment_id, segment_revision, as_of, member_count, eligible_count, exclusions, bound_recipients, binding_capped)
       VALUES ($1,$2,$3,$4,$5,now(),$6,$7,$8::jsonb,$9,$10)`,
      [storeId, campaignId, input.revision, revision.segment_id, revision.segment_revision, binding.memberCount, binding.eligibleCount, JSON.stringify(binding.exclusions), binding.bound, binding.capped],
    );
    await client.query(
      `UPDATE campaigns SET status = CASE WHEN $3::timestamptz IS NOT NULL THEN 'SCHEDULED' ELSE 'APPROVED' END,
         scheduled_at = COALESCE($3::timestamptz, scheduled_at), updated_at = now()
       WHERE store_id = $1 AND campaign_id = $2`,
      [storeId, campaignId, input.scheduleAt],
    );
    await merchantAudit(client, principal, 'campaigns.approved', 'campaign', campaignId, { revision: input.revision, bound: binding.bound });
    return readCampaignTx(client, storeId, campaignId);
  });
}

async function bindRecipientsTx(
  client: PoolClient,
  storeId: string,
  campaignId: string,
  revision: number,
  segmentId: string,
  maxRecipients: number,
  frequency: CampaignFrequencyPolicy,
  cipher: import('../marketing/config.js').EmailCipher | null,
): Promise<{ memberCount: number; eligibleCount: number; exclusions: Record<string, number>; bound: number; capped: boolean }> {
  const members = await client.query<{ customer_id: string; email: string | null; email_verified_at: Date | null; status: string; erased_at: Date | null; granted: boolean | null }>(
    `WITH members AS (SELECT sm.customer_id FROM segment_memberships sm
        WHERE sm.store_id = $1 AND sm.segment_id = $2 AND sm.revision = (SELECT current_revision FROM segment_definitions WHERE store_id = $1 AND segment_id = $2))
     SELECT m.customer_id, c.email, c.email_verified_at, c.status, c.erased_at, mp.granted
     FROM members m
     JOIN customers c ON c.store_id = $1 AND c.customer_id = m.customer_id
     LEFT JOIN marketing_permissions mp ON mp.store_id = $1 AND mp.customer_id = m.customer_id AND mp.purpose = 'marketing_email'
     ORDER BY m.customer_id`,
    [storeId, segmentId],
  );
  // Suppression and recent-send checks run in one bounded SQL round trip over
  // the candidate emails (hashes computed identically to the suppression list).
  const emailHashes = members.rows.filter((m) => m.email).map((m) => marketingEmailHash(storeId, m.email!));
  const customerIds = members.rows.filter((m) => m.email).map((m) => m.customer_id);
  const blocked = new Set<string>();
  const frequencyBlocked = new Set<string>();
  if (emailHashes.length > 0) {
    const suppressedRows = await client.query<{ email_hash: string }>(
      `SELECT s.email_hash FROM campaign_suppressions s
       WHERE s.store_id = $1 AND s.email_hash = ANY($2::text[])`,
      [storeId, emailHashes],
    );
    const blockedHashes = new Set(suppressedRows.rows.map((r) => r.email_hash));
    for (let i = 0; i < customerIds.length; i += 1) {
      if (blockedHashes.has(emailHashes[i]!)) blocked.add(customerIds[i]!);
    }
    const recent = await client.query<{ customer_id: string }>(
      `SELECT DISTINCT customer_id FROM campaign_recipients
       WHERE store_id = $1 AND customer_id = ANY($2::uuid[]) AND state IN ('ACCEPTED','DELIVERED')
         AND sent_at > now() - make_interval(days => $3::int)`,
      [storeId, customerIds, frequency.minIntervalDays],
    );
    for (const row of recent.rows) frequencyBlocked.add(row.customer_id);
  }
  const exclusions: Record<string, number> = {
    NO_OPT_IN: 0,
    OPT_IN_WITHDRAWN: 0,
    ERASED: 0,
    SUPPRESSED: 0,
    NO_USABLE_EMAIL: 0,
    FREQUENCY_LIMITED: 0,
  } as Record<string, number> & { [K in string]: number };
  const bump = (key: keyof typeof exclusions) => {
    exclusions[key] = (exclusions[key] ?? 0) + 1;
  };
  let eligible = 0;
  const eligibleRows = [];
  for (const m of members.rows) {
    if (m.status !== 'active' || m.erased_at !== null) {
      bump('ERASED');
      continue;
    }
    if (m.granted === false) {
      bump('OPT_IN_WITHDRAWN');
      continue;
    }
    if (m.granted !== true) {
      bump('NO_OPT_IN');
      continue;
    }
    if (!m.email || !m.email_verified_at) {
      bump('NO_USABLE_EMAIL');
      continue;
    }
    if (blocked.has(m.customer_id)) {
      bump('SUPPRESSED');
      continue;
    }
    if (frequencyBlocked.has(m.customer_id)) {
      bump('FREQUENCY_LIMITED');
      continue;
    }
    eligible += 1;
    eligibleRows.push({ customerId: m.customer_id, email: m.email });
  }
  const capped = eligibleRows.length > maxRecipients;
  const bound = Math.min(eligibleRows.length, maxRecipients);
  for (const entry of eligibleRows.slice(0, maxRecipients)) {
    // The recipient ledger stores the address ONLY as AES-256-GCM ciphertext
    // (server-only key); plaintext lives solely in the verified customer row.
    const encrypted: { ciphertext: Buffer | null; nonce: Buffer | null; tag: Buffer | null; keyVersion: string | null } = cipher
      ? (() => { const e = cipher.encrypt(storeId, `${campaignId}:r${revision}`, entry.email); return { ciphertext: e.ciphertext, nonce: e.nonce, tag: e.tag, keyVersion: cipher.keyVersion }; })()
      : { ciphertext: null, nonce: null, tag: null, keyVersion: null };
    await client.query(
      `INSERT INTO campaign_recipients (store_id, campaign_id, revision, customer_id, state, email_hash, email_ciphertext, email_nonce, email_tag, email_key_version, provider_idempotency_key)
       VALUES ($1,$2,$3,$4,'PENDING',$5,$6,$7,$8,$9,$10)
       ON CONFLICT (store_id, campaign_id, revision, customer_id) DO NOTHING`,
      [storeId, campaignId, revision, entry.customerId, marketingEmailHash(storeId, entry.email), encrypted.ciphertext, encrypted.nonce, encrypted.tag, encrypted.keyVersion, `vaarg.mkt.v1.${storeId}.${campaignId}.r${revision}.${entry.customerId}`.slice(0, 256)],
    );
  }
  return { memberCount: members.rows.length, eligibleCount: eligible, exclusions, bound, capped };
}

// ---------------------------------------------------------------------------
// Scheduling, cancellation, dispatch triggering
// ---------------------------------------------------------------------------

export async function scheduleCampaign(pool: Pool, principal: MerchantPrincipal, storeId: string, campaignId: string, raw: unknown): Promise<CampaignDetail> {
  requirePermission(principal, storeId, 'campaigns:schedule');
  const input = campaignScheduleRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const campaign = await client.query<{ status: string; current_revision: number | null }>(`SELECT status, current_revision FROM campaigns WHERE store_id = $1 AND campaign_id = $2 FOR UPDATE`, [storeId, campaignId]);
    const c = campaign.rows[0];
    if (!c) throw new MerchantAccessError('NOT_FOUND');
    if (!['APPROVED', 'SCHEDULED'].includes(c.status)) throw new CampaignError('INVALID_TRANSITION', `cannot schedule in status ${c.status}`);
    const approval = await client.query<{ revision: number; content_hash: string }>(`SELECT revision, content_hash FROM campaign_approvals WHERE store_id = $1 AND campaign_id = $2 ORDER BY approved_at DESC LIMIT 1`, [storeId, campaignId]);
    const a = approval.rows[0];
    if (!a || a.revision !== input.expectedApprovalRevision || a.revision !== c.current_revision) {
      throw new CampaignError('APPROVAL_MISMATCH', 'approval does not bind the current revision');
    }
    await client.query(`UPDATE campaigns SET status = 'SCHEDULED', scheduled_at = $3, updated_at = now() WHERE store_id = $1 AND campaign_id = $2`, [storeId, campaignId, input.scheduleAt]);
    await merchantAudit(client, principal, 'campaigns.scheduled', 'campaign', campaignId, { scheduleAt: input.scheduleAt });
    return readCampaignTx(client, storeId, campaignId);
  });
}

export async function cancelCampaign(pool: Pool, principal: MerchantPrincipal, storeId: string, campaignId: string, raw: unknown): Promise<CampaignDetail> {
  requirePermission(principal, storeId, 'campaigns:cancel');
  const input = campaignCancelRequestSchema.parse(raw);
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const campaign = await client.query<{ status: string }>(`SELECT status FROM campaigns WHERE store_id = $1 AND campaign_id = $2 FOR UPDATE`, [storeId, campaignId]);
    const c = campaign.rows[0];
    if (!c) throw new MerchantAccessError('NOT_FOUND');
    if (['COMPLETED', 'CANCELLED'].includes(c.status)) throw new CampaignError('INVALID_TRANSITION', `cannot cancel in status ${c.status}`);
    // Cancel blocks future admissions; already provider-accepted emails cannot
    // be recalled and are reconciled by events as usual.
    await client.query(`UPDATE campaign_recipients SET state = 'SUPPRESSED', suppression_reason = 'CAMPAIGN_CANCELLED', last_state_at = now() WHERE store_id = $1 AND campaign_id = $2 AND state = 'PENDING'`, [storeId, campaignId]);
    await client.query(`UPDATE campaigns SET status = 'CANCELLED', cancelled_at = now(), cancellation_reason = $3, scheduled_at = NULL, updated_at = now() WHERE store_id = $1 AND campaign_id = $2`, [storeId, campaignId, input.reason.slice(0, 300)]);
    await merchantAudit(client, principal, 'campaigns.cancelled', 'campaign', campaignId, {});
    return readCampaignTx(client, storeId, campaignId);
  });
}

/**
 * Trigger dispatch NOW (human-only permission). Validates the approval
 * signature binding and transitions to DISPATCHING; the durable work happens
 * in the Hatchet workflow, which revalidates everything again.
 */
export async function triggerCampaignDispatch(pool: Pool, principal: MerchantPrincipal, storeId: string, campaignId: string): Promise<{ approvalSignature: string; approvedBy: string; revision: number }> {
  requirePermission(principal, storeId, 'campaigns:dispatch');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const campaign = await client.query<{ status: string; current_revision: number | null }>(`SELECT status, current_revision FROM campaigns WHERE store_id = $1 AND campaign_id = $2 FOR UPDATE`, [storeId, campaignId]);
    const c = campaign.rows[0];
    if (!c) throw new MerchantAccessError('NOT_FOUND');
    if (c.status !== 'APPROVED' && c.status !== 'SCHEDULED') throw new CampaignError('INVALID_TRANSITION', `cannot dispatch in status ${c.status}`);
    const approval = await client.query<{ revision: number; approval_signature: string; approved_by: string }>(`SELECT revision, approval_signature, approved_by FROM campaign_approvals WHERE store_id = $1 AND campaign_id = $2 ORDER BY approved_at DESC LIMIT 1 FOR UPDATE`, [storeId, campaignId]);
    const a = approval.rows[0];
    if (!a || a.revision !== c.current_revision) throw new CampaignError('APPROVAL_MISMATCH');
    await client.query(`UPDATE campaigns SET status = 'DISPATCHING', dispatch_started_at = now(), scheduled_at = NULL, updated_at = now() WHERE store_id = $1 AND campaign_id = $2`, [storeId, campaignId]);
    await merchantAudit(client, principal, 'campaigns.dispatch_triggered', 'campaign', campaignId, {});
    return { approvalSignature: a.approval_signature, approvedBy: a.approved_by, revision: a.revision };
  });
}

// ---------------------------------------------------------------------------
// Ledger reads and operational metrics (recipient emails never leave storage)
// ---------------------------------------------------------------------------

export async function readCampaignRecipients(pool: Pool, principal: MerchantPrincipal, storeId: string, campaignId: string, cursor?: string): Promise<CampaignRecipientPage> {
  requirePermission(principal, storeId, 'campaigns:read');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const after = cursor ? Buffer.from(cursor, 'base64url').toString('utf8') : null;
    const rows = await client.query<{ customer_id: string; variation_id: string | null; state: string; suppression_reason: string | null; provider_message_id: string | null; dispatch_attempts: number; last_state_at: Date; email_hash: string }>(
      `SELECT customer_id, variation_id, state, suppression_reason, provider_message_id, dispatch_attempts, last_state_at, email_hash
       FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND ($3::uuid IS NULL OR customer_id > $3::uuid)
       ORDER BY customer_id LIMIT 201`,
      [storeId, campaignId, after],
    );
    const totalRow = await client.query<{ total: number }>(`SELECT count(*)::int AS total FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2`, [storeId, campaignId]);
    const page = rows.rows.slice(0, 200);
    return campaignRecipientPageSchema.parse({
      recipients: page.map((r) => ({
        customerId: r.customer_id,
        variationId: r.variation_id,
        state: r.state,
        suppressionReason: r.suppression_reason,
        emailHash: r.email_hash,
        providerMessageId: r.provider_message_id,
        dispatchAttempts: r.dispatch_attempts,
        lastStateAt: r.last_state_at.toISOString(),
      })),
      nextAfter: rows.rows.length > 200 ? Buffer.from(page[page.length - 1]!.customer_id).toString('base64url') : null,
      total: totalRow.rows[0]?.total ?? 0,
    });
  });
}

async function metricsTx(client: PoolClient, storeId: string, campaignId: string, revision: number | null, cost: { unitCostAmount: string; currency: string }, ceilingAmount: string | null): Promise<CampaignMetrics> {
  const states = await client.query<{ state: string; n: number }>(
    `SELECT state, count(*)::int AS n FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 GROUP BY state`,
    [storeId, campaignId],
  );
  const events = await client.query<{ event_type: string; n: number }>(
    `SELECT e.event_type, count(*)::int AS n FROM email_provider_events e
     WHERE e.store_id = $1 AND e.matched_campaign_id = $2 GROUP BY e.event_type`,
    [storeId, campaignId],
  );
  const sentRow = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND state IN ('ACCEPTED','DELIVERED')`,
    [storeId, campaignId],
  );
  const byState: Record<string, number> = {};
  let total = 0;
  for (const row of states.rows) {
    byState[row.state] = row.n;
    total += row.n;
  }
  const providerEvents: Record<string, number> = {};
  for (const row of events.rows) providerEvents[row.event_type] = row.n;
  const sent = sentRow.rows[0]?.n ?? 0;
  const unit = Number(cost.unitCostAmount) || 0;
  return campaignMetricsSchema.parse({
    campaignId,
    revision,
    byState,
    totalRecipients: total,
    costSpent: { amount: normalizeDecimal((sent * unit).toFixed(6)), currency: cost.currency },
    estimatedCost: { amount: normalizeDecimal(ceilingAmount ?? (total * unit).toFixed(6)), currency: cost.currency },
    window: { from: null, to: iso(new Date()) },
    providerEvents,
  });
}

export async function readCampaignMetrics(
  pool: Pool,
  principal: MerchantPrincipal,
  storeId: string,
  campaignId: string,
  options: { unitCostAmount?: string; unitCostCurrency?: string } = {},
): Promise<CampaignMetrics> {
  requirePermission(principal, storeId, 'campaigns:read');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const campaign = await client.query<{ current_revision: number | null; cost_ceiling_amount: string | null; cost_ceiling_currency: string | null }>(
      `SELECT c.current_revision, r.cost_ceiling_amount, r.cost_ceiling_currency
       FROM campaigns c LEFT JOIN campaign_revisions r ON r.store_id = c.store_id AND r.campaign_id = c.campaign_id AND r.revision = c.current_revision
       WHERE c.store_id = $1 AND c.campaign_id = $2`,
      [storeId, campaignId],
    );
    if (!campaign.rows[0]) throw new MerchantAccessError('NOT_FOUND');
    return metricsTx(
      client,
      storeId,
      campaignId,
      campaign.rows[0].current_revision,
      { unitCostAmount: options.unitCostAmount ?? '0', currency: options.unitCostCurrency ?? campaign.rows[0].cost_ceiling_currency ?? 'EUR' },
      campaign.rows[0].cost_ceiling_amount,
    );
  });
}

/** System transition: the dispatch workflow settles the campaign when no further work remains. */
export async function settleCampaignAfterDispatch(pool: Pool, storeId: string, campaignId: string, outcome: { failed?: boolean; failureReason?: string; completed?: boolean }): Promise<'SETTLED' | 'STILL_DISPATCHING' | 'NOT_FOUND'> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const pending = await client.query<{ remaining: number }>(
      `SELECT count(*)::int AS remaining FROM campaign_recipients WHERE store_id = $1 AND campaign_id = $2 AND state IN ('PENDING','EXECUTING')`,
      [storeId, campaignId],
    );
    const remaining = pending.rows[0]?.remaining ?? 0;
    if (remaining > 0 && !outcome.failed) return 'STILL_DISPATCHING';
    const campaign = await client.query<{ status: string }>(`SELECT status FROM campaigns WHERE store_id = $1 AND campaign_id = $2 FOR UPDATE`, [storeId, campaignId]);
    const c = campaign.rows[0];
    if (!c) return 'NOT_FOUND';
    if (['COMPLETED', 'CANCELLED'].includes(c.status)) return 'SETTLED';
    if (outcome.failed) {
      await client.query(`UPDATE campaigns SET status = 'FAILED', failure_reason = $3, updated_at = now() WHERE store_id = $1 AND campaign_id = $2`, [storeId, campaignId, outcome.failureReason ?? 'WORKFLOW_ERROR']);
    } else {
      await client.query(`UPDATE campaigns SET status = 'COMPLETED', completed_at = now(), updated_at = now() WHERE store_id = $1 AND campaign_id = $2`, [storeId, campaignId]);
    }
    return 'SETTLED';
  });
}
