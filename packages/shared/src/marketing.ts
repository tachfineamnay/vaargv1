import { z } from 'zod';
import { segmentGroupSchema } from './merchant.js';
import { decimalAmountSchema } from './customer.js';

/**
 * FL11 marketing contracts: campaigns, immutable revisions, human approval,
 * audience snapshots, recipient ledger, durable dispatch, unsubscribe, email
 * provider events, the provider-independent EmailPort and the draft-generation
 * port. Framework independent; no NestJS, Drizzle or provider SDK imports.
 *
 * Invariants encoded here:
 * - Marketing email is separated from transactional Shopify communication; the
 *   only purpose is the explicit `marketing_email` consent purpose.
 * - Campaign content references verified catalog products only; commercial
 *   claims are snapshots of catalog evidence, never free merchant/agent text.
 * - Approval binds the exact revision: content hash, audience policy, maximum
 *   recipients, cost ceiling and schedule. Editing approved content requires
 *   a new revision and a new approval.
 * - Exactly one logical dispatch per (store, campaign revision, recipient).
 * - Agents never approve or dispatch: those permissions are human-only.
 */

const isoSchema = z.iso.datetime();
const uuidSchema = z.string().uuid();
const shortText = (max: number) => z.string().trim().min(1).max(max);
const marketCountrySchema = z.string().regex(/^[A-Z]{2}$/);
const campaignLanguageSchema = z.string().regex(/^[a-z]{2,3}$/);
const productGidSchema = z.string().regex(/^gid:\/\/shopify\/Product\/\d{1,20}$/);
const priceSchema = decimalAmountSchema;

// ---------------------------------------------------------------------------
// Campaign identity and lifecycle
// ---------------------------------------------------------------------------

export const campaignObjectiveSchema = z.enum([
  'NEWSLETTER',
  'REACTIVATION',
  'NEW_COLLECTION',
  'ACCESSORY_RECOMMENDATION',
  'ANNOUNCEMENT',
]);
export type CampaignObjective = z.infer<typeof campaignObjectiveSchema>;

/**
 * DRAFT → PREPARING (workflow running) → READY_FOR_REVIEW (revision with
 * drafts persisted) → APPROVED → SCHEDULED → DISPATCHING → COMPLETED.
 * CANCELLED and FAILED are terminal from any pre-completed state.
 */
export const campaignStatusSchema = z.enum([
  'DRAFT',
  'PREPARING',
  'READY_FOR_REVIEW',
  'APPROVED',
  'SCHEDULED',
  'DISPATCHING',
  'COMPLETED',
  'CANCELLED',
  'FAILED',
]);
export type CampaignStatus = z.infer<typeof campaignStatusSchema>;

export const campaignFailureReasonSchema = z.enum([
  'PRODUCT_CLAIMS_CHANGED',
  'AUDIENCE_STALE',
  'BUDGET_EXCEEDED',
  'RECIPIENT_CEILING_EXCEEDED',
  'EMAIL_PROVIDER_UNAVAILABLE',
  'WORKFLOW_ERROR',
]);
export type CampaignFailureReason = z.infer<typeof campaignFailureReasonSchema>;

/** Bounded campaign frequency + scheduling policy (validated at the boundary). */
export const campaignFrequencyPolicySchema = z
  .strictObject({
    /** Minimum days between marketing sends to the same recipient, 0–90. */
    minIntervalDays: z.number().int().min(0).max(90).default(7),
    /** Market-local hour window in which sends are admitted (UTC offsets resolved server-side). */
    sendWindowStartHourUtc: z.number().int().min(0).max(23).default(8),
    sendWindowEndHourUtc: z.number().int().min(0).max(23).default(18),
  })
  .refine((p) => p.sendWindowStartHourUtc <= p.sendWindowEndHourUtc, {
    message: 'SEND_WINDOW_INVALID',
    path: ['sendWindowStartHourUtc'],
  });
export type CampaignFrequencyPolicy = z.infer<typeof campaignFrequencyPolicySchema>;

export const campaignCreateRequestSchema = z.strictObject({
  name: shortText(120),
  objective: campaignObjectiveSchema,
  brief: shortText(4000),
  segmentId: uuidSchema,
  language: campaignLanguageSchema,
  market: marketCountrySchema,
  productGids: z.array(productGidSchema).max(12).default([]),
  frequency: campaignFrequencyPolicySchema.default({ minIntervalDays: 7, sendWindowStartHourUtc: 8, sendWindowEndHourUtc: 18 }),
  scheduleAt: isoSchema.optional(),
  /** Merchant authorization for INDIVIDUAL draft variations (consent still required per recipient). */
  individualVariations: z.boolean().default(false),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9:._-]{8,120}$/),
});
export type CampaignCreateRequest = z.infer<typeof campaignCreateRequestSchema>;

export const campaignUpdateRequestSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  name: shortText(120).optional(),
  brief: shortText(4000).optional(),
  objective: campaignObjectiveSchema.optional(),
  segmentId: uuidSchema.optional(),
  language: campaignLanguageSchema.optional(),
  market: marketCountrySchema.optional(),
  productGids: z.array(productGidSchema).max(12).optional(),
  frequency: campaignFrequencyPolicySchema.optional(),
  scheduleAt: isoSchema.nullable().optional(),
  individualVariations: z.boolean().optional(),
});
export type CampaignUpdateRequest = z.infer<typeof campaignUpdateRequestSchema>;

// ---------------------------------------------------------------------------
// Content: merchant/agent-authored text + verified product references
// ---------------------------------------------------------------------------

export const campaignContentBlockSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('paragraph'), text: z.string().trim().min(1).max(600) }),
  z.strictObject({ kind: z.literal('heading'), text: z.string().trim().min(1).max(160) }),
  z.strictObject({
    kind: z.literal('productList'),
    /** Verified catalog products; rendered from the revision's claim snapshot, never free text. */
    productGids: z.array(productGidSchema).min(1).max(6),
  }),
  z.strictObject({
    kind: z.literal('cta'),
    label: z.string().trim().min(1).max(60),
    /** Same-origin path only (no arbitrary URLs); rendered against the storefront origin. */
    path: z.string().regex(/^\/[A-Za-z0-9/_%?.=&-]{0,300}$/),
  }),
]);
export type CampaignContentBlock = z.infer<typeof campaignContentBlockSchema>;

export const campaignContentSchema = z
  .strictObject({
    subject: z.string().trim().min(1).max(200),
    preheader: z.string().trim().max(300).default(''),
    blocks: z.array(campaignContentBlockSchema).min(1).max(20),
  })
  .superRefine((content, ctx) => {
    // Products may only be referenced when the campaign declares them; the
    // persistence layer cross-checks against the verified product set.
    if (content.blocks.filter((b) => b.kind === 'productList').length > 6) {
      ctx.addIssue({ code: 'custom', message: 'TOO_MANY_PRODUCT_LISTS' });
    }
  });
export type CampaignContent = z.infer<typeof campaignContentSchema>;

/**
 * Verified product claim snapshot captured from the catalog projection at
 * revision creation and revalidated at dispatch. No discount/scarcity fields
 * exist: they cannot be fabricated.
 */
export const verifiedProductClaimSchema = z.strictObject({
  productGid: productGidSchema,
  title: z.string().min(1).max(400),
  handle: z.string().min(1).max(255),
  price: priceSchema,
  currency: z.string().regex(/^[A-Z]{3}$/),
  availableForSale: z.boolean(),
  observedAt: isoSchema,
});
export type VerifiedProductClaim = z.infer<typeof verifiedProductClaimSchema>;

export const draftVariationScopeSchema = z.enum(['BASELINE', 'PROFILE', 'INDIVIDUAL']);
export type DraftVariationScope = z.infer<typeof draftVariationScopeSchema>;

/** Draft provenance is always surfaced to the merchant (AC-29: labeled fixtures). */
export const draftEngineLabelSchema = z.enum(['manual', 'synthetic-fixture-v1', 'marketing-agent']);
export type DraftEngineLabel = z.infer<typeof draftEngineLabelSchema>;

export const campaignDraftVariationSchema = z.strictObject({
  variationId: uuidSchema,
  scope: draftVariationScopeSchema,
  /** PROFILE: deterministic profile key (e.g. `en-US:ACTIVE`); INDIVIDUAL: customer id. */
  profileKey: z.string().max(120).nullable(),
  customerId: uuidSchema.nullable(),
  subject: z.string().trim().min(1).max(200),
  preheader: z.string().trim().max(300).default(''),
  blocks: z.array(campaignContentBlockSchema).min(1).max(20),
});
export type CampaignDraftVariation = z.infer<typeof campaignDraftVariationSchema>;

// ---------------------------------------------------------------------------
// Revisions and approval
// ---------------------------------------------------------------------------

export const campaignRevisionSummarySchema = z.strictObject({
  revision: z.number().int().positive(),
  contentHash: z.string().length(64),
  draftEngine: draftEngineLabelSchema,
  segmentRevision: z.number().int().positive(),
  audiencePolicy: campaignFrequencyPolicySchema,
  maxRecipients: z.number().int().min(1).max(200_000),
  costCeiling: z.strictObject({ amount: priceSchema, currency: z.string().regex(/^[A-Z]{3}$/) }),
  createdAt: isoSchema,
  approvedAt: isoSchema.nullable(),
});
export type CampaignRevisionSummary = z.infer<typeof campaignRevisionSummarySchema>;

export const campaignRevisionDetailSchema = campaignRevisionSummarySchema.extend({
  content: campaignContentSchema,
  productClaims: z.array(verifiedProductClaimSchema).max(12),
  variations: z.array(campaignDraftVariationSchema).max(50_000),
});
export type CampaignRevisionDetail = z.infer<typeof campaignRevisionDetailSchema>;

export const campaignContentUpdateRequestSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  content: campaignContentSchema,
});
export type CampaignContentUpdateRequest = z.infer<typeof campaignContentUpdateRequestSchema>;

export const campaignApproveRequestSchema = z.strictObject({
  revision: z.number().int().positive(),
  /** The exact content hash shown to the approver; mismatch rejects the approval. */
  contentHash: z.string().length(64),
  maxRecipients: z.number().int().min(1).max(200_000),
  costCeiling: z.strictObject({ amount: priceSchema, currency: z.string().regex(/^[A-Z]{3}$/) }),
  scheduleAt: isoSchema.nullable().default(null),
  /** Bounded approval note; never free-form recipient data. */
  note: z.string().trim().max(500).optional(),
});
export type CampaignApproveRequest = z.infer<typeof campaignApproveRequestSchema>;

export const campaignApprovalSchema = z.strictObject({
  revision: z.number().int().positive(),
  contentHash: z.string().length(64),
  audiencePolicyHash: z.string().length(64),
  maxRecipients: z.number().int().min(1).max(200_000),
  costCeiling: z.strictObject({ amount: priceSchema, currency: z.string().regex(/^[A-Z]{3}$/) }),
  scheduleAt: isoSchema.nullable(),
  approvalSignature: z.string().length(64),
  approvedBy: uuidSchema,
  approvedAt: isoSchema,
});
export type CampaignApproval = z.infer<typeof campaignApprovalSchema>;

export const campaignScheduleRequestSchema = z.strictObject({
  expectedApprovalRevision: z.number().int().positive(),
  scheduleAt: isoSchema,
});
export type CampaignScheduleRequest = z.infer<typeof campaignScheduleRequestSchema>;

export const campaignCancelRequestSchema = z.strictObject({
  reason: z.string().trim().min(3).max(300),
});
export type CampaignCancelRequest = z.infer<typeof campaignCancelRequestSchema>;

// ---------------------------------------------------------------------------
// Audience snapshot and recipients
// ---------------------------------------------------------------------------

export const audienceExclusionReasonSchema = z.enum([
  'NO_OPT_IN',
  'OPT_IN_WITHDRAWN',
  'ERASED',
  'SUPPRESSED',
  'NO_USABLE_EMAIL',
  'FREQUENCY_LIMITED',
  'SEGMENT_REMOVED',
]);
export type AudienceExclusionReason = z.infer<typeof audienceExclusionReasonSchema>;

export const campaignAudienceSnapshotSchema = z.strictObject({
  snapshotId: uuidSchema,
  campaignId: uuidSchema,
  revision: z.number().int().positive(),
  segmentId: uuidSchema,
  segmentRevision: z.number().int().positive(),
  membershipStale: z.boolean(),
  asOf: isoSchema,
  memberCount: z.number().int().nonnegative(),
  eligibleCount: z.number().int().nonnegative(),
  exclusions: z.record(z.string().max(40), z.number().int().nonnegative()),
  /** Recipient binding bounded: no more recipients than this may ever be stored. */
  boundRecipients: z.number().int().nonnegative(),
  bindingCapped: z.boolean(),
});
export type CampaignAudienceSnapshot = z.infer<typeof campaignAudienceSnapshotSchema>;

export const campaignRecipientStateSchema = z.enum([
  'PENDING',
  'EXECUTING',
  'ACCEPTED',
  'DELIVERED',
  'SUPPRESSED',
  'FAILED',
  'UNKNOWN',
  'RECONCILIATION_REQUIRED',
]);
export type CampaignRecipientState = z.infer<typeof campaignRecipientStateSchema>;

export const recipientSuppressionReasonSchema = z.enum([
  'NO_OPT_IN',
  'OPT_IN_WITHDRAWN',
  'ERASED',
  'SUPPRESSED_LIST',
  'HARD_BOUNCE',
  'COMPLAINT',
  'FREQUENCY_LIMIT',
  'NO_USABLE_EMAIL',
  'PRODUCT_CLAIMS_CHANGED',
  'CAMPAIGN_CANCELLED',
  'RECIPIENT_CEILING',
  'BUDGET_CEILING',
  'SEND_WINDOW',
]);
export type RecipientSuppressionReason = z.infer<typeof recipientSuppressionReasonSchema>;

export const campaignRecipientSchema = z.strictObject({
  customerId: uuidSchema,
  variationId: uuidSchema.nullable(),
  state: campaignRecipientStateSchema,
  suppressionReason: recipientSuppressionReasonSchema.nullable(),
  /** Never exposed: hashed reference only. */
  emailHash: z.string().length(64),
  providerMessageId: z.string().max(200).nullable(),
  dispatchAttempts: z.number().int().nonnegative(),
  lastStateAt: isoSchema,
});
export type CampaignRecipient = z.infer<typeof campaignRecipientSchema>;

export const campaignMetricsSchema = z.strictObject({
  campaignId: uuidSchema,
  revision: z.number().int().positive().nullable(),
  byState: z.record(z.string().max(30), z.number().int().nonnegative()),
  totalRecipients: z.number().int().nonnegative(),
  costSpent: z.strictObject({ amount: priceSchema, currency: z.string().regex(/^[A-Z]{3}$/) }),
  estimatedCost: z.strictObject({ amount: priceSchema, currency: z.string().regex(/^[A-Z]{3}$/) }),
  window: z.strictObject({ from: isoSchema.nullable(), to: isoSchema.nullable() }),
  providerEvents: z.record(z.string().max(40), z.number().int().nonnegative()),
});
export type CampaignMetrics = z.infer<typeof campaignMetricsSchema>;

// ---------------------------------------------------------------------------
// Campaign DTOs
// ---------------------------------------------------------------------------

export const campaignSummarySchema = z.strictObject({
  campaignId: uuidSchema,
  name: z.string().max(120),
  objective: campaignObjectiveSchema,
  status: campaignStatusSchema,
  segmentId: uuidSchema,
  segmentName: z.string().max(120).nullable(),
  language: campaignLanguageSchema,
  market: marketCountrySchema,
  currentRevision: z.number().int().positive().nullable(),
  approvedRevision: z.number().int().positive().nullable(),
  scheduledAt: isoSchema.nullable(),
  audienceEligible: z.number().int().nonnegative().nullable(),
  cancelledAt: isoSchema.nullable(),
  failureReason: campaignFailureReasonSchema.nullable(),
  individualVariations: z.boolean().default(false),
  updatedAt: isoSchema,
});
export type CampaignSummary = z.infer<typeof campaignSummarySchema>;

export const campaignListResponseSchema = z.strictObject({
  campaigns: z.array(campaignSummarySchema).max(200),
});
export type CampaignListResponse = z.infer<typeof campaignListResponseSchema>;

export const campaignDetailSchema = campaignSummarySchema.extend({
  brief: z.string().max(4000),
  productGids: z.array(productGidSchema).max(12),
  frequency: campaignFrequencyPolicySchema,
  revision: campaignRevisionDetailSchema.nullable(),
  approval: campaignApprovalSchema.nullable(),
  audienceSnapshot: campaignAudienceSnapshotSchema.nullable(),
  metrics: campaignMetricsSchema.nullable(),
  segmentDefinition: segmentGroupSchema.nullable(),
  segmentStale: z.boolean(),
});
export type CampaignDetail = z.infer<typeof campaignDetailSchema>;

export const campaignRecipientPageSchema = z.strictObject({
  recipients: z.array(campaignRecipientSchema).max(200),
  nextAfter: z.string().nullable(),
  total: z.number().int().nonnegative(),
});
export type CampaignRecipientPage = z.infer<typeof campaignRecipientPageSchema>;

export const campaignPrepareResponseSchema = z.strictObject({
  status: z.enum(['QUEUED', 'NOT_CONFIGURED', 'UNAVAILABLE', 'CONFLICT']),
  workflowQueued: z.boolean(),
  reason: z.string().max(200).nullable(),
});
export type CampaignPrepareResponse = z.infer<typeof campaignPrepareResponseSchema>;

/** Manual (non-AI) preparation runs synchronously with the labeled synthetic engine disabled: only merchant-authored content is persisted. */
export const campaignManualContentSaveResponseSchema = z.strictObject({
  revision: z.number().int().positive(),
  contentHash: z.string().length(64),
  status: campaignStatusSchema,
});
export type CampaignManualContentSaveResponse = z.infer<typeof campaignManualContentSaveResponseSchema>;

export const campaignTestSendRequestSchema = z.strictObject({
  revision: z.number().int().positive(),
  recipientEmail: z.string().trim().email().max(320),
});
export type CampaignTestSendRequest = z.infer<typeof campaignTestSendRequestSchema>;

export const campaignTestSendResponseSchema = z.strictObject({
  status: z.enum(['SIMULATED', 'ALLOWLIST_SENT', 'REJECTED', 'EMAIL_MODE_DISABLED']),
  detail: z.string().max(300),
});
export type CampaignTestSendResponse = z.infer<typeof campaignTestSendResponseSchema>;

// ---------------------------------------------------------------------------
// EmailPort (provider independent) — implemented by the Resend adapter
// ---------------------------------------------------------------------------

export const EMAIL_MODES = ['DISABLED', 'SIMULATED', 'TEST_ALLOWLIST', 'LIVE'] as const;
export const emailModeSchema = z.enum(EMAIL_MODES);
export type EmailMode = z.infer<typeof emailModeSchema>;

export const emailTransportErrorSchema = z.strictObject({
  code: z.string().max(120),
  message: z.string().max(500),
  /** Definitive provider rejection (never retry): validation, policy, invalid address. */
  definitive: z.boolean(),
  /** Transport-level uncertainty (timeout, 5xx, network): must reconcile, never blind-retry. */
  uncertain: z.boolean(),
});
export type EmailTransportError = z.infer<typeof emailTransportErrorSchema>;

export const marketingEmailHeadersSchema = z.strictObject({
  listUnsubscribe: z.string().max(500),
  /** RFC 8058 one-click: header present with value `One-Click` and POST endpoint. */
  listUnsubscribePost: z.literal('One-Click'),
  extra: z.record(z.string().max(80), z.string().max(900)).default({}),
});
export type MarketingEmailHeaders = z.infer<typeof marketingEmailHeadersSchema>;

export const emailSendRequestSchema = z.strictObject({
  /** Provider idempotency key ≤256 chars, derived from the logical dispatch. */
  idempotencyKey: z.string().min(8).max(256),
  from: z.string().min(3).max(320),
  to: z.string().trim().email().max(320),
  subject: z.string().min(1).max(200),
  html: z.string().min(1).max(200_000),
  text: z.string().min(1).max(100_000),
  headers: marketingEmailHeadersSchema,
  scheduledAt: isoSchema.optional(),
});
export type EmailSendRequest = z.infer<typeof emailSendRequestSchema>;

export const emailSendResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ACCEPTED'), providerMessageId: z.string().min(1).max(200) }),
  z.strictObject({ status: z.literal('REJECTED'), error: emailTransportErrorSchema }),
  z.strictObject({ status: z.literal('UNCERTAIN'), error: emailTransportErrorSchema }),
  z.strictObject({ status: z.literal('MODE_DISABLED'), detail: z.string().max(200) }),
  z.strictObject({ status: z.literal('SIMULATED'), providerMessageId: z.string().min(1).max(200), simulated: z.literal(true) }),
]);
export type EmailSendResult = z.infer<typeof emailSendResultSchema>;

export const providerDeliveryStatusSchema = z.enum([
  'UNKNOWN',
  'SENT',
  'DELIVERED',
  'BOUNCED',
  'COMPLAINED',
  'FAILED',
]);
export type ProviderDeliveryStatus = z.infer<typeof providerDeliveryStatusSchema>;

export const emailDeliveryLookupSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('FOUND'), delivery: providerDeliveryStatusSchema.exclude(['UNKNOWN']), observedAt: isoSchema, providerMessageId: z.string().max(200) }),
  z.strictObject({ status: z.literal('NOT_FOUND'), providerMessageId: z.string().max(200) }),
  z.strictObject({ status: z.literal('UNAVAILABLE'), reason: z.string().max(200) }),
]);
export type EmailDeliveryLookup = z.infer<typeof emailDeliveryLookupSchema>;

/**
 * Provider-independent email transport port. Implementations MUST NOT be
 * constructed with secrets in browser-facing code; configuration is server-only.
 * Marketing email is separate from transactional Shopify communications.
 */
export interface EmailPort {
  readonly mode: EmailMode;
  /** Provider display name for audit rows (e.g. 'resend', 'simulated'). */
  readonly provider: string;
  send(request: EmailSendRequest): Promise<EmailSendResult>;
  /** Authoritative delivery lookup where the provider supports it. */
  lookupDelivery(providerMessageId: string): Promise<EmailDeliveryLookup>;
}

/** Configuration contract resolved server-side from environment variables. */
export const emailPortConfigSchema = z.strictObject({
  mode: emailModeSchema,
  provider: z.enum(['resend', 'simulated']),
  apiKey: z.string().min(1).max(200).optional(),
  webhookSecret: z.string().min(16).max(200).optional(),
  fromAddress: z.string().min(3).max(320),
  replyTo: z.string().max(320).optional(),
  /** TEST_ALLOWLIST: exact addresses that may receive test sends, nothing else. */
  testAllowlist: z.array(z.string().trim().email().max(320)).max(50).default([]),
  /** LIVE requires an operator-verified sender domain (see MARKETING_EMAIL_OPS.md). */
  approvedSenderDomain: z.string().max(255).optional(),
  timeoutMs: z.number().int().min(1_000).max(60_000).default(15_000),
  /** Provider idempotency retention in hours (Resend documents 24). */
  idempotencyRetentionHours: z.number().int().min(1).max(72).default(24),
  /** Cost per recipient in the ceiling currency for estimates (0 in dev). */
  unitCostAmount: priceSchema.default('0'),
  unitCostCurrency: z.string().regex(/^[A-Z]{3}$/).default('EUR'),
});
export type EmailPortConfig = z.infer<typeof emailPortConfigSchema>;

/** Validates operational gates: LIVE requires key + approved sender domain; allowlist non-empty in TEST_ALLOWLIST. */
export function validateEmailPortConfig(config: EmailPortConfig): string[] {
  const problems: string[] = [];
  if (config.mode === 'LIVE') {
    if (!config.apiKey) problems.push('LIVE requires an API key');
    if (!config.approvedSenderDomain) problems.push('LIVE requires an approved sender domain');
    if (!config.fromAddress.toLowerCase().endsWith(`@${config.approvedSenderDomain?.toLowerCase()}`)) {
      problems.push('LIVE from address must be on the approved sender domain');
    }
  }
  if (config.mode === 'TEST_ALLOWLIST' && config.testAllowlist.length === 0) {
    problems.push('TEST_ALLOWLIST requires at least one configured test address');
  }
  if (config.mode !== 'DISABLED' && config.mode !== 'SIMULATED' && !config.apiKey) {
    problems.push(`${config.mode} requires an API key`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Draft generation port (Marketing Specialist activation seam)
// ---------------------------------------------------------------------------

/**
 * Minimized, consent-gated recipient features. NO raw conversation content,
 * NO sensitive inference, NO unnecessary personal data: labels and coarse
 * lifecycle facts only. Aversions are explicit negative preferences.
 */
export const draftRecipientFeaturesSchema = z.strictObject({
  customerId: uuidSchema,
  language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/),
  lifecycle: z.enum(['PROSPECT', 'NEW', 'ACTIVE', 'AT_RISK', 'LAPSED']),
  /** Consent-gated positive preference labels (max 6, ≤60 chars each). */
  preferences: z.array(z.string().max(60)).max(6).default([]),
  /** Explicit aversions (negative polarity), always respected in drafts. */
  aversions: z.array(z.string().max(60)).max(6).default([]),
  /** Gift intent is separated from personal taste and never merged. */
  giftIntent: z.boolean().default(false),
  /** Coarse purchased product types (catalog taxonomy), max 4. */
  purchasedCategories: z.array(z.string().max(80)).max(4).default([]),
  /** Individual variations require explicit merchant authorization AND consent. */
  individualAuthorized: z.boolean().default(false),
});
export type DraftRecipientFeatures = z.infer<typeof draftRecipientFeaturesSchema>;

export const draftGenerationRequestSchema = z.strictObject({
  storeId: uuidSchema,
  campaignId: uuidSchema,
  objective: campaignObjectiveSchema,
  brief: z.string().min(1).max(4000),
  language: campaignLanguageSchema,
  market: marketCountrySchema,
  /** Verified catalog claims only; the generator may not invent products/prices. */
  productClaims: z.array(verifiedProductClaimSchema).max(12),
  /** Segment-level (non-personal) profile clusters derived from the audience snapshot. */
  profileClusters: z
    .array(
      z.strictObject({
        profileKey: z.string().max(120),
        language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/),
        lifecycle: z.enum(['PROSPECT', 'NEW', 'ACTIVE', 'AT_RISK', 'LAPSED']),
        giftIntentShare: z.number().min(0).max(1),
        size: z.number().int().min(1),
      }),
    )
    .max(200),
  /** Bounded recipient features for INDIVIDUAL variations (authorized only). */
  individualFeatures: z.array(draftRecipientFeaturesSchema).max(2000).default([]),
  engine: z.enum(['synthetic-fixture-v1', 'marketing-agent']),
});
export type DraftGenerationRequest = z.infer<typeof draftGenerationRequestSchema>;

export const draftGenerationResultSchema = z.strictObject({
  engine: draftEngineLabelSchema,
  status: z.enum(['COMPLETED', 'NOT_CONFIGURED', 'UNAVAILABLE']),
  reason: z.string().max(200).nullable(),
  baseline: campaignDraftVariationSchema.nullable(),
  profileVariations: z.array(campaignDraftVariationSchema).max(200),
  individualVariations: z.array(campaignDraftVariationSchema).max(2000),
});
export type DraftGenerationResult = z.infer<typeof draftGenerationResultSchema>;

/**
 * Provider-independent draft generation port. The synthetic fixture engine is
 * clearly labeled `synthetic-fixture-v1` and used for development/tests only;
 * the marketing-agent engine returns NOT_CONFIGURED while Hermes inference is
 * disabled. No paid model calls in V1 Arena missions.
 */
export interface DraftGenerationPort {
  generate(request: DraftGenerationRequest): Promise<DraftGenerationResult>;
}

// ---------------------------------------------------------------------------
// Unsubscribe (public, login-free) and opt-in
// ---------------------------------------------------------------------------

export const unsubscribeTokenScopeSchema = z.literal('marketing_email_unsubscribe_v1');

export const unsubscribePostRequestSchema = z.strictObject({
  token: z.string().min(32).max(256),
});
export type UnsubscribePostRequest = z.infer<typeof unsubscribePostRequestSchema>;

export const unsubscribeResultSchema = z.strictObject({
  status: z.enum(['UNSUBSCRIBED', 'ALREADY_UNSUBSCRIBED', 'INVALID_TOKEN', 'SUPPRESSED']),
  language: z.enum(['en', 'fr', 'de']),
});
export type UnsubscribeResult = z.infer<typeof unsubscribeResultSchema>;

export const newsletterOptInRequestSchema = z.strictObject({
  email: z.string().trim().email().max(320),
  /** Explicit user action; never derived from purchase/login/personalization. */
  explicitConsent: z.literal(true),
  locale: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/).optional(),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9:._-]{8,120}$/),
});
export type NewsletterOptInRequest = z.infer<typeof newsletterOptInRequestSchema>;

export const newsletterOptInResultSchema = z.strictObject({
  status: z.enum(['PENDING_CONFIRMATION', 'ALREADY_PENDING', 'CONFLICT']),
  /** Confirmation token for the operator's transactional channel to deliver; never sent by marketing email. */
  confirmationIssued: z.boolean(),
});
export type NewsletterOptInResult = z.infer<typeof newsletterOptInResultSchema>;

export const optInConfirmRequestSchema = z.strictObject({
  token: z.string().min(32).max(256),
});
export type OptInConfirmRequest = z.infer<typeof optInConfirmRequestSchema>;

export const optInConfirmResultSchema = z.strictObject({
  status: z.enum(['CONFIRMED', 'ALREADY_CONFIRMED', 'INVALID_TOKEN', 'EXPIRED_TOKEN']),
});
export type OptInConfirmResult = z.infer<typeof optInConfirmResultSchema>;

// ---------------------------------------------------------------------------
// Provider events (webhooks)
// ---------------------------------------------------------------------------

export const providerEventTypeSchema = z.enum([
  'email.sent',
  'email.delivered',
  'email.delivery_delayed',
  'email.bounced',
  'email.complained',
  'email.failed',
]);
export type ProviderEventType = z.infer<typeof providerEventTypeSchema>;

/** Minimalized durable webhook event (persisted BEFORE acknowledgement). */
export const providerEventRecordSchema = z.strictObject({
  eventId: uuidSchema,
  provider: z.enum(['resend', 'simulated']),
  eventType: providerEventTypeSchema,
  providerMessageId: z.string().max(200),
  receivedAt: isoSchema,
  occurredAt: isoSchema.nullable(),
  processedAt: isoSchema.nullable(),
  ingestStatus: z.enum(['PENDING', 'PROCESSED', 'UNMATCHED', 'DUPLICATE']),
  /** Recipient reference when the event matched a ledger row (store-scoped). */
  matchedCampaignId: uuidSchema.nullable(),
});
export type ProviderEventRecord = z.infer<typeof providerEventRecordSchema>;


