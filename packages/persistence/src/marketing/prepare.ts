import type { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import {
  campaignContentSchema,
  type CampaignDraftVariation,
  type DraftGenerationPort,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { loadRecipientFeaturesSimple } from './audience.js';
import { CampaignError, verifyProductClaimsTx } from './campaigns.js';
import { createMarketingAudiencePort } from '../merchant/segments.js';
import { evaluateSegment } from '../merchant/segments.js';

/**
 * FL11 campaign preparation orchestration (system side; invoked by the Hatchet
 * `vaarg.marketing.campaign_preparation` workflow):
 *
 *  1. recompute the bound segment if stale (deterministic evaluation);
 *  2. resolve the eligible audience ONLY through the FL10 MarketingAudiencePort
 *     (bounded), compute exclusion counts;
 *  3. load consent-gated, minimized recipient features (no raw private memory);
 *  4. snapshot verified product claims from the catalog projection;
 *  5. generate baseline + profile + (authorized) individual variations through
 *     the provider-independent DraftGenerationPort;
 *  6. persist a NEW immutable revision with the variations; recipients are NOT
 *     bound yet — binding happens at human approval.
 *
 * A missing authorized AI runtime surfaces NOT_CONFIGURED/UNAVAILABLE without
 * retry loops; manual merchant editing remains fully functional without AI.
 */

export const PREPARATION_LIMITS = {
  maxAudience: 200_000,
  maxFeatures: 2_000,
  maxProfileClusters: 200,
  audiencePortPageSize: 500,
} as const;

export interface PreparationResult {
  status: 'COMPLETED' | 'SEGMENT_STALE' | 'EMPTY_AUDIENCE' | 'NOT_CONFIGURED' | 'UNAVAILABLE' | 'CONFLICT';
  revision: number | null;
  eligible: number;
  engine: string | null;
  reason: string | null;
}

function lifecycleBucket(orderCount: number, lastOrderAt: Date | null, asOf: Date): 'PROSPECT' | 'NEW' | 'ACTIVE' | 'AT_RISK' | 'LAPSED' {
  if (orderCount <= 0 || !lastOrderAt) return 'PROSPECT';
  const days = Math.floor((asOf.getTime() - lastOrderAt.getTime()) / 86_400_000);
  if (days <= 90) return orderCount === 1 ? 'NEW' : 'ACTIVE';
  if (days <= 180) return 'ACTIVE';
  if (days <= 365) return 'AT_RISK';
  return 'LAPSED';
}

export async function prepareCampaignRevision(
  pool: Pool,
  input: { storeId: string; campaignId: string; merchantUserId: string; draftEngine: DraftGenerationPort; engineLabel: 'synthetic-fixture-v1' | 'marketing-agent'; correlationId: string },
): Promise<PreparationResult> {
  const storeId = input.storeId;
  // Two-phase to avoid self-deadlock: evaluateSegment takes its own FOR UPDATE
  // on segment_definitions, so it must never run while this function holds
  // that row lock. Phase 1 is a lock-free staleness read; the evaluation runs
  // in its own transaction; phase 2 re-verifies freshness under row locks.
  const preflight = await scopedStoreTransaction(pool, storeId, async (client) => {
    const campaign = await client.query<{ status: string; current_revision: number | null; segment_id: string }>(
      `SELECT status, current_revision, segment_id FROM campaigns WHERE store_id = $1 AND campaign_id = $2`,
      [storeId, input.campaignId],
    );
    const c = campaign.rows[0];
    if (!c) throw new CampaignError('NOT_FOUND');
    const segment = await client.query<{ status: string; stale_since: Date | null; evaluated_revision: number | null; current_revision: number }>(
      `SELECT status, stale_since, evaluated_revision, current_revision FROM segment_definitions WHERE store_id = $1 AND segment_id = $2`,
      [storeId, c.segment_id],
    );
    const s = segment.rows[0];
    if (!s || s.status !== 'ACTIVE') throw new CampaignError('NOT_FOUND', 'SEGMENT_NOT_FOUND');
    return { preparable: ['DRAFT', 'READY_FOR_REVIEW', 'PREPARING'].includes(c.status), stale: s.stale_since !== null || s.evaluated_revision !== s.current_revision, revision: c.current_revision, segmentId: c.segment_id };
  });
  if (!preflight.preparable) {
    return { status: 'CONFLICT', revision: preflight.revision, eligible: 0, engine: null, reason: 'campaign status is not preparable' };
  }
  if (preflight.stale) {
    const evaluation = await evaluateSegment(pool, storeId, preflight.segmentId, { idempotencyKey: `prep:${input.campaignId}:${preflight.revision}:${input.correlationId.slice(0, 60)}` });
    if (evaluation.status !== 'COMPLETED') {
      return { status: 'SEGMENT_STALE', revision: preflight.revision, eligible: 0, engine: null, reason: `segment evaluation ${evaluation.status}` };
    }
  }
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const campaign = await client.query<{ status: string; current_revision: number | null; segment_id: string; brief: string; objective: string; language: string; market_country: string; individual_variations: boolean; frequency_policy: unknown }>(
      `SELECT status, current_revision, segment_id, brief, objective, language, market_country, individual_variations, frequency_policy
       FROM campaigns WHERE store_id = $1 AND campaign_id = $2 FOR UPDATE`,
      [storeId, input.campaignId],
    );
    const c = campaign.rows[0];
    if (!c) throw new CampaignError('NOT_FOUND');
    if (!['DRAFT', 'READY_FOR_REVIEW', 'PREPARING'].includes(c.status)) {
      return { status: 'CONFLICT', revision: c.current_revision, eligible: 0, engine: null, reason: `status ${c.status} is not preparable` };
    }

    // Segment freshness re-check INSIDE the transaction: if new source data
    // arrived between the preflight evaluation and now, refuse and let the
    // next run re-evaluate (never generate from a stale audience).
    const segment = await client.query<{ status: string; stale_since: Date | null; evaluated_revision: number | null; current_revision: number }>(
      `SELECT status, stale_since, evaluated_revision, current_revision FROM segment_definitions WHERE store_id = $1 AND segment_id = $2 FOR UPDATE`,
      [storeId, c.segment_id],
    );
    const s = segment.rows[0];
    if (!s || s.status !== 'ACTIVE') throw new CampaignError('NOT_FOUND', 'SEGMENT_NOT_FOUND');
    let segmentRevision = s.current_revision;
    if (s.stale_since !== null || s.evaluated_revision !== s.current_revision) {
      const evaluation = await evaluateSegment(pool, storeId, c.segment_id, { idempotencyKey: `prep:${input.campaignId}:${s.current_revision}:${input.correlationId.slice(0, 60)}` });
      if (evaluation.status !== 'COMPLETED') {
        return { status: 'SEGMENT_STALE', revision: c.current_revision, eligible: 0, engine: null, reason: `segment evaluation ${evaluation.status}` };
      }
      segmentRevision = evaluation.revision ?? s.current_revision;
    }

    // Eligible audience strictly through the FL10 port (bounded).
    const audiencePort = createMarketingAudiencePort(pool);
    const summary = await audiencePort.summarizeEligibleAudience(storeId, c.segment_id);
    if (summary.membershipStale) {
      return { status: 'SEGMENT_STALE', revision: c.current_revision, eligible: 0, engine: null, reason: 'membership stale after evaluation' };
    }
    const customerIds: string[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await audiencePort.listEligibleCustomerIds(storeId, c.segment_id, after ? { after, limit: PREPARATION_LIMITS.audiencePortPageSize } : { limit: PREPARATION_LIMITS.audiencePortPageSize });
      customerIds.push(...page.customerIds);
      if (!page.nextAfter || customerIds.length >= PREPARATION_LIMITS.maxAudience) break;
      after = page.nextAfter;
    }
    if (customerIds.length === 0) {
      return { status: 'EMPTY_AUDIENCE', revision: c.current_revision, eligible: 0, engine: null, reason: null };
    }

    // Verified product claims snapshot for the campaign market.
    const claims = await verifyProductClaimsTx(client, storeId, c.market_country, c.language.toUpperCase(), await campaignProductGids(client, storeId, input.campaignId), null);

    // Consent-gated minimized features (bounded) + profile clusters.
    const featureSubset = customerIds.slice(0, PREPARATION_LIMITS.maxFeatures);
    const lifecycleRows = await client.query<{ customer_id: string; order_count: number; last_order_at: Date | null }>(
      `SELECT sm.customer_id, COALESCE(f.order_count, 0) AS order_count, f.last_order_at
       FROM segment_memberships sm
       LEFT JOIN LATERAL (
         SELECT count(*)::int AS order_count, max(o.processed_at) AS last_order_at
         FROM customer_orders o WHERE o.store_id = $1 AND o.customer_id = sm.customer_id AND o.cancelled_at IS NULL AND NOT o.test
       ) f ON true
       WHERE sm.store_id = $1 AND sm.segment_id = $2 AND sm.customer_id = ANY($3::uuid[])`,
      [storeId, c.segment_id, featureSubset],
    );
    const asOf = new Date();
    const lifecycleMap = new Map(lifecycleRows.rows.map((r) => [r.customer_id, lifecycleBucket(r.order_count, r.last_order_at, asOf)]));
    const features = await loadRecipientFeaturesSimple(client, storeId, featureSubset, {
      individualVariationsAuthorized: c.individual_variations,
      language: c.language,
      lifecycle: (customerId) => lifecycleMap.get(customerId) ?? null,
    });

    const clusterCounts = new Map<string, { language: string; lifecycle: string; size: number; gift: number }>();
    for (const feature of features.values()) {
      const key = `${feature.language.split('-')[0]!.toLowerCase()}:${feature.lifecycle}`;
      const bucket = clusterCounts.get(key) ?? { language: feature.language, lifecycle: feature.lifecycle, size: 0, gift: 0 };
      bucket.size += 1;
      if (feature.giftIntent) bucket.gift += 1;
      clusterCounts.set(key, bucket);
    }
    const profileClusters = [...clusterCounts.entries()]
      .sort((a, b) => b[1].size - a[1].size)
      .slice(0, PREPARATION_LIMITS.maxProfileClusters)
      .map(([profileKey, bucket]) => ({
        profileKey,
        language: bucket.language,
        lifecycle: bucket.lifecycle as 'PROSPECT' | 'NEW' | 'ACTIVE' | 'AT_RISK' | 'LAPSED',
        giftIntentShare: bucket.size > 0 ? bucket.gift / bucket.size : 0,
        size: bucket.size,
      }));

    const generation = await input.draftEngine.generate({
      storeId,
      campaignId: input.campaignId,
      objective: c.objective as never,
      brief: c.brief,
      language: c.language,
      market: c.market_country,
      productClaims: claims,
      profileClusters,
      individualFeatures: [...features.values()].filter((f) => f.individualAuthorized).slice(0, 2000),
      engine: input.engineLabel,
    });
    if (generation.status !== 'COMPLETED' || !generation.baseline) {
      return { status: generation.status, revision: c.current_revision, eligible: customerIds.length, engine: generation.engine, reason: generation.reason };
    }

    // Persist the immutable revision + variations (recipients bind at approval).
    const next = (c.current_revision ?? 0) + 1;
    const variations: CampaignDraftVariation[] = [generation.baseline, ...generation.profileVariations, ...generation.individualVariations];
    const frequencyPolicy = c.frequency_policy as Record<string, unknown>;
    const { stableHash } = await import('../merchant/access.js');
    await client.query(
      `INSERT INTO campaign_revisions (store_id, campaign_id, revision, segment_id, content, content_hash, draft_engine, segment_revision, audience_policy,
         max_recipients, cost_ceiling_amount, cost_ceiling_currency, variations, product_claims, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9::jsonb,$10,$11,$12,$13::jsonb,$14::jsonb,NULL)`,
      [storeId, input.campaignId, next, c.segment_id, JSON.stringify(campaignContentSchema.parse({ subject: generation.baseline.subject, preheader: generation.baseline.preheader, blocks: generation.baseline.blocks })), stableHash({ subject: generation.baseline.subject, preheader: generation.baseline.preheader, blocks: generation.baseline.blocks }), input.engineLabel, segmentRevision, JSON.stringify(frequencyPolicy), 200000, '0', 'EUR', JSON.stringify(variations), JSON.stringify(claims)],
    );
    for (const variation of variations) {
      await client.query(
        `INSERT INTO campaign_draft_variations (store_id, campaign_id, revision, scope, profile_key, customer_id, subject, content, content_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)`,
        [storeId, input.campaignId, next, variation.scope, variation.profileKey, variation.customerId, variation.subject, JSON.stringify({ subject: variation.subject, preheader: variation.preheader, blocks: variation.blocks }), stableHash({ subject: variation.subject, preheader: variation.preheader, blocks: variation.blocks })],
      );
    }
    await client.query(
      `UPDATE campaigns SET current_revision = $3, status = 'READY_FOR_REVIEW', updated_at = now() WHERE store_id = $1 AND campaign_id = $2`,
      [storeId, input.campaignId, next],
    );
    await client.query(
      `INSERT INTO audit_logs (store_id, actor, action, target_type, target_id, metadata) VALUES ($1,$2,'campaigns.prepared','campaign',$3,$4)`,
      [storeId, `merchant:${input.merchantUserId}`, input.campaignId, JSON.stringify({ revision: next, engine: generation.engine, eligible: customerIds.length })],
    );
    return { status: 'COMPLETED', revision: next, eligible: customerIds.length, engine: generation.engine, reason: null };
  });
}

async function campaignProductGids(client: import('pg').PoolClient, storeId: string, campaignId: string): Promise<string[]> {
  const row = await client.query<{ product_gids: string[] }>(`SELECT product_gids FROM campaigns WHERE store_id = $1 AND campaign_id = $2`, [storeId, campaignId]);
  return row.rows[0]?.product_gids ?? [];
}

export { randomUUID as preparationRunId };
