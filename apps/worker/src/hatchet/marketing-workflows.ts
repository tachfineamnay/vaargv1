import { NonRetryableError } from '@hatchet-dev/typescript-sdk';
import type { Pool } from 'pg';
import {
  campaignDispatchInputSchema,
  campaignDispatchOutputSchema,
  campaignPreparationInputSchema,
  campaignPreparationOutputSchema,
  type CampaignDispatchOutput,
  type CampaignPreparationOutput,
} from '@vaarg/shared';
import {
  CampaignError,
  createEmailPortForConfig,
  describeEmailPortConfig,
  dispatchRecipientsBatch,
  issueUnsubscribeToken,
  listUnknownRecipients,
  prepareCampaignRevision,
  reclaimExpiredLeases,
  reconcileUnknownRecipient,
  renderCampaignEmail,
  resendUnknownIdempotent,
  resolveDraftGenerator,
  resolveEmailPortConfig,
  safeStorefrontOrigin,
  scopedStoreTransaction,
  settleCampaignAfterDispatch,
  type DispatchEmailPort,
  type DispatchRuntime,
  type StorefrontBinding,
} from '@vaarg/persistence';

/**
 * FL11 Hatchet workflow handlers (registered by hatchet-workflows.ts):
 *  - `vaarg.marketing.campaign_preparation`: audience snapshot → consent-gated
 *    features → verified claims → DraftGenerationPort → immutable revision.
 *  - `vaarg.marketing.campaign_dispatch`: durable, bounded recipient batches
 *    with atomic admission, provider idempotency keys, lease recovery and
 *    UNKNOWN reconciliation. No blind retries: uncertainty resolves only with
 *    provider evidence. Worker restarts are safe: leases expire and the
 *    recovery mode reclaims them without resending blindly.
 */

export interface MarketingWorkflowTaskExecutionContext {
  workflowRunId?: string;
  signal?: AbortSignal;
  cancelled?: () => boolean;
}

export interface MarketingWorkflowDeps {
  pool: Pool;
  env: NodeJS.ProcessEnv;
  bindings: StorefrontBinding[];
}

async function renderRecipientEmailFor(
  pool: Pool,
  storeId: string,
  args: { storeId: string; campaignId: string; revision: number; customerId: string; token: string },
  origin: string,
): Promise<{ html: string; text: string; subject: string }> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const revision = await client.query<{ content: { subject: string; preheader: string; blocks: unknown }; product_claims: unknown }>(
      `SELECT content, product_claims FROM campaign_revisions WHERE store_id = $1 AND campaign_id = $2 AND revision = $3`,
      [storeId, args.campaignId, args.revision],
    );
    const rev = revision.rows[0];
    if (!rev) throw new NonRetryableError('CAMPAIGN_REVISION_MISSING');
    const campaign = await client.query<{ language: string }>(`SELECT language FROM campaigns WHERE store_id = $1 AND campaign_id = $2`, [storeId, args.campaignId]);
    const variation = await client.query<{ subject: string; content: { subject?: string; preheader?: string; blocks: unknown } }>(
      `SELECT subject, content FROM campaign_draft_variations
       WHERE store_id = $1 AND campaign_id = $2 AND revision = $3 AND (customer_id = $4 OR scope IN ('BASELINE','PROFILE'))
       ORDER BY CASE WHEN customer_id = $4 THEN 0 WHEN scope = 'PROFILE' THEN 1 ELSE 2 END, variation_id LIMIT 1`,
      [storeId, args.campaignId, args.revision, args.customerId],
    );
    const v = variation.rows[0];
    const content = (v?.content ?? rev.content) as { subject?: string; preheader?: string; blocks: unknown };
    const languageBase = (campaign.rows[0]?.language ?? 'en').slice(0, 2).toLowerCase();
    const language = languageBase === 'fr' ? 'fr' : languageBase === 'de' ? 'de' : 'en';
    return renderCampaignEmail({
      subject: String(content.subject ?? rev.content.subject).slice(0, 200),
      preheader: String(content.preheader ?? '').slice(0, 300),
      blocks: content.blocks as never,
      productClaims: (rev.product_claims ?? []) as never,
      language,
      storefrontOrigin: origin,
      unsubscribeUrl: `${origin || 'https://localhost'}/api/marketing/unsubscribe?token=${args.token}`,
    });
  });
}

function marketingRuntime(deps: MarketingWorkflowDeps, storeId: string, host: string | null): DispatchRuntime {
  const config = resolveEmailPortConfig(deps.env);
  const port = createEmailPortForConfig(config);
  const emailPort: DispatchEmailPort = Object.assign(port, {
    idempotencyRetentionHours: config.idempotencyRetentionHours,
  });
  const origin = safeStorefrontOrigin(host ? `https://${host}` : '') || safeStorefrontOrigin(deps.env.MARKETING_PUBLIC_BASE_URL ?? '');
  return {
    emailPort,
    fromAddress: config.fromAddress,
    unsubscribeBaseUrl: origin ? `${origin}/api/marketing/unsubscribe` : '',
    issueUnsubscribeToken: async (customerId) => {
      // Issued through a bounded store-scoped transaction; the raw token exists
      // only inside the email link, the hash is persisted server-side.
      const link = await issueUnsubscribeToken(deps.pool, storeId, customerId);
      return link.token;
    },
    renderRecipientEmail: (args) => renderRecipientEmailFor(deps.pool, storeId, args, origin),
  };
}

export async function runCampaignPreparationWorkflowHandler(
  deps: MarketingWorkflowDeps,
  rawInput: unknown,
  _execCtx: MarketingWorkflowTaskExecutionContext = {},
): Promise<CampaignPreparationOutput> {
  const parsed = campaignPreparationInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new NonRetryableError(`INVALID_CAMPAIGN_PREPARATION_INPUT: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  const input = parsed.data;
  const { port, engine } = resolveDraftGenerator(deps.env);
  try {
    const result = await prepareCampaignRevision(deps.pool, {
      storeId: input.storeId,
      campaignId: input.campaignId,
      merchantUserId: input.merchantUserId,
      draftEngine: port,
      engineLabel: engine,
      correlationId: input.idempotencyKey,
    });
    return campaignPreparationOutputSchema.parse(result);
  } catch (error) {
    if (error instanceof CampaignError) {
      return campaignPreparationOutputSchema.parse({ status: 'CONFLICT', revision: null, eligible: 0, engine, reason: error.code });
    }
    throw error;
  }
}

export async function runCampaignDispatchWorkflowHandler(
  deps: MarketingWorkflowDeps,
  rawInput: unknown,
  execCtx: MarketingWorkflowTaskExecutionContext = {},
): Promise<CampaignDispatchOutput> {
  const parsed = campaignDispatchInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new NonRetryableError(`INVALID_CAMPAIGN_DISPATCH_INPUT: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  const input = parsed.data;
  const config = resolveEmailPortConfig(deps.env);
  const diagnostics = describeEmailPortConfig(config);
  if (diagnostics.problems.length > 0 && config.mode !== 'DISABLED' && config.mode !== 'SIMULATED') {
    // Fail closed: a broken operational configuration must never half-send.
    throw new NonRetryableError(`MARKETING_EMAIL_CONFIG_INVALID: ${diagnostics.problems.join('; ')}`);
  }

  const totals = { admitted: 0, accepted: 0, suppressed: 0, failed: 0, unknown: 0, reconciled: 0 };
  let remaining = false;
  let blockedReason: string | null = null;
  let status: CampaignDispatchOutput['status'] = 'COMPLETED';

  const campaign = await scopedStoreTransaction(deps.pool, input.storeId, async (client) => {
    const row = await client.query<{ campaign_id: string; status: string; current_revision: number | null; approved_by: string | null; approval_signature: string | null }>(
      `SELECT c.campaign_id, c.status::text, c.current_revision, a.approved_by::text, a.approval_signature
       FROM campaigns c
       LEFT JOIN campaign_approvals a ON a.store_id = c.store_id AND a.campaign_id = c.campaign_id AND a.revision = c.current_revision
       WHERE c.store_id = $1 AND c.campaign_id = $2 FOR UPDATE OF c`,
      [input.storeId, input.campaignId],
    );
    return row.rows[0] ?? null;
  });
  if (!campaign || !campaign.current_revision) {
    return campaignDispatchOutputSchema.parse({ status: 'NOTHING_TO_DO', ...totals, blockedReason: null, remaining: 0 });
  }
  // Dispatch authorization binds to the EXACT approval the merchant made.
  if (campaign.approval_signature !== input.approvalSignature || campaign.approved_by !== input.approvedByMerchantUserId) {
    throw new NonRetryableError('CAMPAIGN_APPROVAL_SIGNATURE_MISMATCH');
  }
  if (['CANCELLED', 'COMPLETED', 'FAILED'].includes(campaign.status)) {
    return campaignDispatchOutputSchema.parse({ status: 'NOTHING_TO_DO', ...totals, blockedReason: null, remaining: 0 });
  }

  const revision = campaign.current_revision;
  const retention = config.idempotencyRetentionHours;

  if (input.mode === 'RECOVERY') {
    const reclaimed = await reclaimExpiredLeases(deps.pool, input.storeId, input.campaignId, revision, retention);
    totals.unknown += reclaimed;
    // Reconcile UNKNOWN rows: authoritative evidence first, then one
    // idempotent re-send (same key) strictly inside the retention window.
    const unknowns = await listUnknownRecipients(deps.pool, input.storeId, input.campaignId, revision, 100);
    const runtime = marketingRuntime(deps, input.storeId, hostFor(deps, input.storeId));
    for (const customerId of unknowns.slice(0, 100)) {
      if (execCtx.cancelled?.()) break;
      const decision = await reconcileUnknownRecipient(deps.pool, input.storeId, input.campaignId, revision, customerId, runtime.emailPort);
      if (decision.action === 'SET_DELIVERED' || decision.action === 'SET_ACCEPTED' || decision.action === 'SET_FAILED') {
        totals.reconciled += 1;
      } else if (decision.action === 'KEEP_UNKNOWN') {
        const outcome = await resendUnknownIdempotent(deps.pool, input.storeId, input.campaignId, revision, customerId, runtime);
        if (outcome.state === 'ACCEPTED') {
          totals.accepted += 1;
          totals.unknown -= 1;
        } else if (outcome.state === 'FAILED') {
          totals.failed += 1;
          totals.unknown -= 1;
        }
      } else if (decision.action === 'BLOCKED') {
        totals.unknown += 1;
      }
    }
  }

  if (config.mode === 'DISABLED') {
    return campaignDispatchOutputSchema.parse({ status: 'MODE_DISABLED', ...totals, blockedReason: 'EMAIL_MODE_DISABLED', remaining: 1 });
  }
  const runtime = marketingRuntime(deps, input.storeId, hostFor(deps, input.storeId));
  for (let round = 0; round < 3 && !execCtx.cancelled?.(); round += 1) {
    const batch = await dispatchRecipientsBatch(deps.pool, input.storeId, input.campaignId, revision, execCtx.cancelled ? { limit: input.maxRecipientsPerRun, runtime, cancelled: execCtx.cancelled } : { limit: input.maxRecipientsPerRun, runtime });
    for (const outcome of batch.outcomes) {
      if (outcome.state === 'ACCEPTED') totals.accepted += 1;
      else if (outcome.state === 'SUPPRESSED') totals.suppressed += 1;
      else if (outcome.state === 'FAILED') totals.failed += 1;
      else if (outcome.state === 'UNKNOWN' || outcome.state === 'RECONCILIATION_REQUIRED') totals.unknown += 1;
    }
    remaining = batch.remaining;
    blockedReason = batch.blockedReason;
    if (batch.blockedReason === 'PRODUCT_CLAIMS_CHANGED') {
      await scopedStoreTransaction(deps.pool, input.storeId, async (client) => {
        await client.query(
          `UPDATE campaigns SET status = 'FAILED', failure_reason = 'PRODUCT_CLAIMS_CHANGED', updated_at = now() WHERE store_id = $1 AND campaign_id = $2`,
          [input.storeId, input.campaignId],
        );
      });
      status = 'BLOCKED';
      break;
    }
    if (batch.blockedReason === 'SEND_WINDOW') {
      status = 'CONTINUATION_REQUIRED';
      break;
    }
    if (batch.blockedReason === 'UNSUBSCRIBE_UNAVAILABLE') {
      status = 'BLOCKED';
      break;
    }
    if (!remaining) break;
  }

  if (!remaining && status !== 'BLOCKED') {
    await settleCampaignAfterDispatch(deps.pool, input.storeId, input.campaignId, {});
    if (status !== 'CONTINUATION_REQUIRED') status = 'COMPLETED';
  } else if (remaining && status === 'COMPLETED') {
    status = 'CONTINUATION_REQUIRED';
  }

  return campaignDispatchOutputSchema.parse({ status, ...totals, blockedReason, remaining: remaining ? 1 : 0 });
}

function hostFor(deps: MarketingWorkflowDeps, storeId: string): string | null {
  const binding = deps.bindings.find((b) => b.storeId === storeId);
  return binding?.host ?? null;
}

export const MARKETING_WORKFLOW_NAMES = ['vaarg.marketing.campaign_preparation', 'vaarg.marketing.campaign_dispatch'] as const;
export type MarketingWorkflowName = (typeof MARKETING_WORKFLOW_NAMES)[number];
