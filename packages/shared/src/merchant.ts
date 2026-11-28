import { z } from 'zod';
import { consentPurposeSchema, permissionSchema, merchantRoleSchema } from './application.js';
import {
  currencyCodeSchema,
  decimalAmountSchema,
  exactMoneySchema,
  memoryPolaritySchema,
  memoryProvenanceSchema,
  memoryScopeSchema,
  memorySubjectSchema,
  shopifyOrderGidSchema,
} from './customer.js';

/**
 * FL10 merchant workspace contracts: CRM directory + Customer 360, business
 * metrics, typed segmentation, support/SAV, verified merchant policies and
 * the marketing-audience port prepared for FL11. Framework independent.
 *
 * Invariants encoded here:
 * - Money is an exact decimal string with an explicit currency; there is no
 *   field that sums several currencies.
 * - Every metric carries its definition, window, currency and coverage, and
 *   may be NOT_AVAILABLE / LIMITED_SCOPE instead of a number.
 * - Segment rules are a bounded typed AST (no SQL, no expressions).
 * - Customer-facing support payloads have no internal-note field at all.
 */

export const uuidSchema = z.uuid();
const isoSchema = z.iso.datetime();
const shortTextSchema = (max: number) => z.string().trim().min(1).max(max);
const cursorSchema = z.string().min(1).max(400).regex(/^[A-Za-z0-9_-]+$/);

export const sectionAccessSchema = z.enum(['GRANTED', 'RESTRICTED']);
export type SectionAccess = z.infer<typeof sectionAccessSchema>;

/** Section wrapper: restricted sections carry no data (minimum necessary disclosure). */
export function accessSection<T extends z.ZodType>(data: T) {
  return z.discriminatedUnion('access', [
    z.strictObject({ access: z.literal('GRANTED'), data }),
    z.strictObject({ access: z.literal('RESTRICTED'), data: z.null(), permission: permissionSchema }),
  ]);
}

// ---------------------------------------------------------------------------
// Merchant workspace identity
// ---------------------------------------------------------------------------

export const merchantWorkspaceSchema = z.strictObject({
  merchantUserId: uuidSchema,
  role: merchantRoleSchema,
  permissions: z.array(permissionSchema),
  storeId: uuidSchema,
});
export type MerchantWorkspace = z.infer<typeof merchantWorkspaceSchema>;

export const merchantTeamMemberSchema = z.strictObject({
  merchantUserId: uuidSchema,
  displayName: z.string().max(200).nullable(),
  role: merchantRoleSchema,
});
export const merchantTeamResponseSchema = z.strictObject({ members: z.array(merchantTeamMemberSchema).max(200) });

// ---------------------------------------------------------------------------
// Lifecycle (deterministic, cross-currency by order count/recency only)
// ---------------------------------------------------------------------------

export const customerLifecycleSchema = z.enum(['PROSPECT', 'NEW', 'ACTIVE', 'AT_RISK', 'LAPSED']);
export type CustomerLifecycle = z.infer<typeof customerLifecycleSchema>;

/** Days used by the lifecycle model (exposed so the UI can show the definition). */
export const LIFECYCLE_MODEL = Object.freeze({
  version: 'lifecycle-v1',
  newMaxDays: 90,
  activeMaxDays: 180,
  atRiskMaxDays: 365,
  definition:
    'PROSPECT: no verified order. NEW: exactly one verified order, placed within 90 days. ACTIVE: last verified order within 180 days. AT_RISK: last order 181–365 days ago. LAPSED: last order more than 365 days ago. Counts verified, non-cancelled, non-test orders across currencies (no amounts).',
});

export function lifecycleOf(orderCount: number, lastOrderAt: Date | null, asOf: Date): CustomerLifecycle {
  if (orderCount <= 0 || !lastOrderAt) return 'PROSPECT';
  const days = Math.floor((asOf.getTime() - lastOrderAt.getTime()) / 86_400_000);
  if (orderCount === 1 && days <= LIFECYCLE_MODEL.newMaxDays) return 'NEW';
  if (days <= LIFECYCLE_MODEL.activeMaxDays) return 'ACTIVE';
  if (days <= LIFECYCLE_MODEL.atRiskMaxDays) return 'AT_RISK';
  return 'LAPSED';
}

// ---------------------------------------------------------------------------
// CRM directory
// ---------------------------------------------------------------------------

export const customerDirectorySortSchema = z.enum(['last_order_desc', 'last_seen_desc', 'created_desc', 'net_desc']);
export const customerDirectoryQuerySchema = z
  .strictObject({
    /** Shopify numeric customer id, internal id prefix, or an order name (#1001). Never email. */
    q: z.string().trim().min(1).max(64).regex(/^[#A-Za-z0-9-]+$/).optional(),
    lifecycle: customerLifecycleSchema.optional(),
    language: z.string().regex(/^[a-z]{2,3}$/).optional(),
    currency: currencyCodeSchema.optional(),
    minNet: decimalAmountSchema.optional(),
    personalization: z.enum(['granted', 'not_granted']).optional(),
    marketingEmail: z.enum(['granted', 'not_granted']).optional(),
    segmentId: uuidSchema.optional(),
    sort: customerDirectorySortSchema.default('last_order_desc'),
    limit: z.coerce.number().int().min(1).max(50).default(25),
    cursor: cursorSchema.optional(),
  })
  .refine((q) => q.minNet === undefined || q.currency !== undefined, { message: 'minNet requires currency', path: ['minNet'] })
  .refine((q) => q.sort !== 'net_desc' || q.currency !== undefined, { message: 'net_desc requires currency', path: ['sort'] });
export type CustomerDirectoryQuery = z.infer<typeof customerDirectoryQuerySchema>;

export const customerDirectoryItemSchema = z.strictObject({
  customerId: uuidSchema,
  shopifyCustomerId: z.string().regex(/^\d{1,20}$/).nullable(),
  locale: z.string().max(16).nullable(),
  lifecycle: customerLifecycleSchema,
  orderCount: z.number().int().nonnegative(),
  lastOrderAt: isoSchema.nullable(),
  lastSeenAt: isoSchema.nullable(),
  createdAt: isoSchema,
  accountLinked: z.boolean(),
  /** Only present when `currency` is requested AND the caller holds customers:value. */
  net: exactMoneySchema.nullable(),
});
export type CustomerDirectoryItem = z.infer<typeof customerDirectoryItemSchema>;

export const customerDirectoryResponseSchema = z.strictObject({
  items: z.array(customerDirectoryItemSchema).max(50),
  nextCursor: cursorSchema.nullable(),
  /** Bounded count (capped) for the current filter; `capped` true when more exist. */
  total: z.strictObject({ value: z.number().int().nonnegative(), capped: z.boolean() }),
});
export type CustomerDirectoryResponse = z.infer<typeof customerDirectoryResponseSchema>;

// ---------------------------------------------------------------------------
// Customer 360
// ---------------------------------------------------------------------------

export const crmOrderSummarySchema = z.strictObject({
  orderRef: shopifyOrderGidSchema,
  name: z.string().max(64),
  processedAt: isoSchema,
  financialStatus: z.string().max(64).nullable(),
  fulfillmentStatus: z.string().max(64),
  cancelled: z.boolean(),
  total: exactMoneySchema,
  refunded: exactMoneySchema,
  net: exactMoneySchema,
  itemCount: z.number().int().nonnegative(),
  refunds: z.array(z.strictObject({ amount: exactMoneySchema, createdAt: isoSchema })).max(50),
});
export type CrmOrderSummary = z.infer<typeof crmOrderSummarySchema>;

export const customerValueSchema = z.strictObject({
  currency: currencyCodeSchema,
  orderCount: z.number().int().nonnegative(),
  gross: exactMoneySchema,
  refunded: exactMoneySchema,
  net: exactMoneySchema,
  firstOrderAt: isoSchema.nullable(),
  lastOrderAt: isoSchema.nullable(),
  recencyDays: z.number().int().nonnegative().nullable(),
  rfm: z.strictObject({ r: z.number().int().min(1).max(5), f: z.number().int().min(1).max(5), m: z.number().int().min(1).max(5) }),
  model: z.string().max(80),
  computedAt: isoSchema,
});

export const crmPreferenceSchema = z.strictObject({
  key: z.string().max(64),
  value: z.string().max(160),
  scope: z.string().max(32),
  polarity: memoryPolaritySchema,
  provenance: memoryProvenanceSchema,
});

export const crmMemoryRecordSchema = z.strictObject({
  memoryId: uuidSchema,
  key: z.string().max(64),
  value: z.string().max(160),
  scope: memoryScopeSchema,
  subject: memorySubjectSchema,
  polarity: memoryPolaritySchema,
  provenance: memoryProvenanceSchema,
  confidence: z.number().min(0).max(1),
  observedAt: isoSchema,
  expiresAt: isoSchema.nullable(),
  /** Provenance only: evidence kind + date. Never excerpts or raw conversations. */
  evidence: z.array(z.strictObject({ kind: z.string().max(40), recordedAt: isoSchema })).max(10),
});

export const crmNoteCategorySchema = z.enum(['COMMERCIAL', 'SERVICE']);
export type CrmNoteCategory = z.infer<typeof crmNoteCategorySchema>;
export const crmNoteSchema = z.strictObject({
  noteId: uuidSchema,
  category: crmNoteCategorySchema,
  body: z.string().max(2000),
  authorMerchantUserId: uuidSchema.nullable(),
  createdAt: isoSchema,
});
export const crmNoteCreateRequestSchema = z.strictObject({
  category: crmNoteCategorySchema,
  body: shortTextSchema(2000),
});

export const crmConsentSchema = z.strictObject({
  purpose: consentPurposeSchema,
  granted: z.boolean().nullable(),
  version: z.number().int().nonnegative(),
  updatedAt: isoSchema.nullable(),
});

export const crmCoverageSchema = z.strictObject({
  orderHistory: z.strictObject({
    status: z.enum(['NOT_CONFIGURED', 'LIMITED_SCOPE', 'RUNNING', 'PARTIAL', 'COMPLETED', 'FAILED', 'NOT_AVAILABLE']),
    windowDays: z.number().int().positive().nullable(),
    readAllOrders: z.boolean(),
    coverageStart: isoSchema.nullable(),
    coverageEnd: isoSchema.nullable(),
    syncedAt: isoSchema.nullable(),
  }),
  profileUpdatedAt: isoSchema.nullable(),
  metricsComputedAt: isoSchema.nullable(),
  memoryVersion: z.number().int().nonnegative(),
});
export type CrmCoverage = z.infer<typeof crmCoverageSchema>;

export const customer360Schema = z.strictObject({
  generatedAt: isoSchema,
  identity: z.strictObject({
    customerId: uuidSchema,
    shopifyCustomerId: z.string().regex(/^\d{1,20}$/).nullable(),
    status: z.enum(['active', 'deleted']),
    locale: z.string().max(16).nullable(),
    accountLinked: z.boolean(),
    firstVerifiedAt: isoSchema.nullable(),
    lastSeenAt: isoSchema.nullable(),
    createdAt: isoSchema,
    lifecycle: customerLifecycleSchema,
  }),
  lastPurchase: accessSection(crmOrderSummarySchema.nullable()),
  orders: accessSection(z.strictObject({ items: z.array(crmOrderSummarySchema).max(25), nextCursor: cursorSchema.nullable() })),
  value: accessSection(z.array(customerValueSchema).max(20)),
  timeline: accessSection(z.array(z.strictObject({ kind: z.string().max(40), ref: z.string().max(200).nullable(), occurredAt: isoSchema })).max(50)),
  /** Declared SELF preferences/aversions; gift intent is a separate list and never merged. */
  preferences: accessSection(z.strictObject({ declared: z.array(crmPreferenceSchema).max(40), gift: z.array(crmPreferenceSchema).max(20) })),
  memory: accessSection(
    z.strictObject({
      status: z.enum(['GRANTED', 'CONSENT_NOT_GRANTED']),
      records: z.array(crmMemoryRecordSchema).max(100),
    }),
  ),
  consent: accessSection(z.array(crmConsentSchema).max(10)),
  coverage: crmCoverageSchema,
  commercialNotes: accessSection(z.array(crmNoteSchema).max(50)),
  serviceNotes: accessSection(z.array(crmNoteSchema).max(50)),
  supportCases: accessSection(z.array(z.lazy(() => supportCaseSummarySchema)).max(50)),
  segments: accessSection(
    z.array(z.strictObject({ segmentId: uuidSchema, name: z.string().max(120), revision: z.number().int().positive(), evaluatedAt: isoSchema, stale: z.boolean() })).max(100),
  ),
});
export type Customer360 = z.infer<typeof customer360Schema>;

export const customerOrdersPageQuerySchema = z.strictObject({ cursor: cursorSchema.optional() });

// ---------------------------------------------------------------------------
// Business metrics
// ---------------------------------------------------------------------------

export const metricStatusSchema = z.enum(['OK', 'LIMITED_SCOPE', 'NOT_AVAILABLE']);
export type MetricStatus = z.infer<typeof metricStatusSchema>;
export const metricUnitSchema = z.enum(['COUNT', 'MONEY', 'RATIO', 'DAYS']);

export const METRIC_KEYS = [
  'verified_orders',
  'gross_revenue',
  'refunds',
  'net_revenue',
  'average_order_value',
  'new_customers',
  'returning_customers',
  'unlinked_orders',
  'checkout_attempts',
  'confirmed_sales',
  'checkout_preparation_rate',
  'checkout_to_sale_conversion',
  'customer_retention',
] as const;
export const metricKeySchema = z.enum(METRIC_KEYS);
export type MetricKey = z.infer<typeof metricKeySchema>;

export const metricWindowSchema = z.strictObject({ from: isoSchema, to: isoSchema });

export const metricValueSchema = z.strictObject({
  key: metricKeySchema,
  status: metricStatusSchema,
  unit: metricUnitSchema,
  /** Exact decimal string (money/ratio) or integer string (count); null unless status OK/LIMITED_SCOPE with evidence. */
  value: z.string().max(40).nullable(),
  currency: currencyCodeSchema.nullable(),
  window: metricWindowSchema,
  definition: z.string().min(1).max(600),
  coverage: z.string().max(300),
  reason: z.string().max(120).nullable(),
});
export type MetricValue = z.infer<typeof metricValueSchema>;

export const dashboardQuerySchema = z
  .strictObject({
    from: isoSchema.optional(),
    to: isoSchema.optional(),
    currency: currencyCodeSchema.optional(),
  });
export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;

export const MAX_DASHBOARD_WINDOW_DAYS = 366;

export const syncStatusViewSchema = z.strictObject({
  key: z.string().max(40),
  status: z.string().max(20),
  windowDays: z.number().int().positive().nullable(),
  readAllOrders: z.boolean(),
  coverageStart: isoSchema.nullable(),
  coverageEnd: isoSchema.nullable(),
  syncedAt: isoSchema.nullable(),
  lastErrorCode: z.string().max(120).nullable(),
});

export const webhookHealthSchema = z.strictObject({
  window: metricWindowSchema,
  received: z.number().int().nonnegative(),
  processed: z.number().int().nonnegative(),
  retryScheduled: z.number().int().nonnegative(),
  deadLettered: z.number().int().nonnegative(),
  inFlight: z.number().int().nonnegative(),
  expiredLeases: z.number().int().nonnegative(),
  oldestPendingAt: isoSchema.nullable(),
  definition: z.string().max(400),
});

export const aiBudgetViewSchema = z.strictObject({
  status: metricStatusSchema,
  providers: z
    .array(
      z.strictObject({
        provider: z.string().max(40),
        periodStart: isoSchema.nullable(),
        limitUsd: decimalAmountSchema.nullable(),
        spentUsd: decimalAmountSchema.nullable(),
        reservedUsd: decimalAmountSchema.nullable(),
        calls: z.number().int().nonnegative(),
      }),
    )
    .max(10),
  usageWindow: metricWindowSchema,
  modelCalls: z.number().int().nonnegative(),
  hermesEnabled: z.boolean(),
  definition: z.string().max(400),
  reason: z.string().max(120).nullable(),
});

export const dashboardResponseSchema = z.strictObject({
  generatedAt: isoSchema,
  window: metricWindowSchema,
  currencies: z.array(currencyCodeSchema).max(20),
  metrics: z.array(metricValueSchema).max(400),
  sync: accessSection(z.array(syncStatusViewSchema).max(20)),
  webhooks: accessSection(webhookHealthSchema),
  ai: accessSection(aiBudgetViewSchema),
});
export type DashboardResponse = z.infer<typeof dashboardResponseSchema>;

// ---------------------------------------------------------------------------
// Segmentation (typed, bounded AST — never SQL or executable expressions)
// ---------------------------------------------------------------------------

export const SEGMENT_LIMITS = Object.freeze({ maxDepth: 3, maxConditions: 20, maxChildren: 10, previewLimit: 25, countCap: 100_000 });
const comparatorSchema = z.enum(['gte', 'lte', 'eq']);

export const segmentConditionSchema = z.discriminatedUnion('field', [
  z.strictObject({ field: z.literal('last_order_within_days'), value: z.number().int().min(0).max(3650) }),
  z.strictObject({ field: z.literal('last_order_older_than_days'), value: z.number().int().min(0).max(3650) }),
  z.strictObject({ field: z.literal('order_count'), cmp: comparatorSchema, value: z.number().int().min(0).max(100_000), currency: currencyCodeSchema.optional() }),
  z.strictObject({ field: z.literal('net_amount'), cmp: comparatorSchema, value: decimalAmountSchema, currency: currencyCodeSchema }),
  z.strictObject({ field: z.literal('rfm_score'), dimension: z.enum(['R', 'F', 'M']), cmp: comparatorSchema, value: z.number().int().min(1).max(5), currency: currencyCodeSchema }),
  z.strictObject({ field: z.literal('purchased_product'), productGid: z.string().regex(/^gid:\/\/shopify\/Product\/\d{1,20}$/) }),
  z.strictObject({ field: z.literal('purchased_product_type'), value: shortTextSchema(120) }),
  z.strictObject({ field: z.literal('purchased_collection'), handle: z.string().regex(/^[a-z0-9][a-z0-9-]{0,254}$/) }),
  z.strictObject({ field: z.literal('language'), value: z.string().regex(/^[a-z]{2,3}$/) }),
  z.strictObject({ field: z.literal('market_country'), value: z.string().regex(/^[A-Z]{2}$/) }),
  z.strictObject({ field: z.literal('order_currency'), value: currencyCodeSchema }),
  z.strictObject({ field: z.literal('lifecycle'), value: customerLifecycleSchema }),
  /** Verified SELF preference/aversion; requires the customer's current personalization consent. */
  z.strictObject({
    field: z.literal('preference'),
    key: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
    value: shortTextSchema(160).optional(),
    polarity: z.enum(['POSITIVE', 'NEGATIVE']),
    provenance: z.enum(['DECLARED', 'ANY']).default('DECLARED'),
  }),
  /** Known purchase intent (gift / occasion memory), consent-gated, never merged with personal taste. */
  z.strictObject({ field: z.literal('purchase_intent'), kind: z.enum(['GIFT', 'OCCASION']), value: shortTextSchema(160).optional() }),
  z.strictObject({ field: z.literal('permission'), purpose: consentPurposeSchema, granted: z.boolean() }),
]);
export type SegmentCondition = z.infer<typeof segmentConditionSchema>;

export interface SegmentGroup {
  op: 'AND' | 'OR';
  rules: (SegmentGroup | SegmentCondition)[];
}

export const segmentGroupSchema: z.ZodType<SegmentGroup> = z.lazy(() =>
  z.strictObject({
    op: z.enum(['AND', 'OR']),
    rules: z.array(z.union([segmentGroupSchema, segmentConditionSchema])).min(1).max(SEGMENT_LIMITS.maxChildren),
  }),
);

export function isSegmentGroup(node: SegmentGroup | SegmentCondition): node is SegmentGroup {
  return 'op' in node;
}

export type SegmentDependency = 'ORDERS' | 'METRICS' | 'PROFILE' | 'MEMORY' | 'CONSENT' | 'CATALOG';

/** Validates bounded complexity and returns the data dependencies used for invalidation. */
export function analyzeSegmentDefinition(root: SegmentGroup): { conditions: number; depth: number; dependencies: SegmentDependency[] } {
  const deps = new Set<SegmentDependency>();
  let conditions = 0;
  let maxDepth = 0;
  const visit = (node: SegmentGroup | SegmentCondition, depth: number) => {
    if (isSegmentGroup(node)) {
      maxDepth = Math.max(maxDepth, depth);
      if (depth > SEGMENT_LIMITS.maxDepth) throw new Error('SEGMENT_TOO_DEEP');
      for (const child of node.rules) visit(child, depth + 1);
      return;
    }
    conditions += 1;
    if (conditions > SEGMENT_LIMITS.maxConditions) throw new Error('SEGMENT_TOO_MANY_CONDITIONS');
    switch (node.field) {
      case 'last_order_within_days':
      case 'last_order_older_than_days':
      case 'order_currency':
      case 'lifecycle':
        deps.add('ORDERS');
        break;
      case 'order_count':
        deps.add('ORDERS');
        deps.add('METRICS');
        break;
      case 'net_amount':
      case 'rfm_score':
        deps.add('METRICS');
        break;
      case 'purchased_product':
        deps.add('ORDERS');
        break;
      case 'purchased_product_type':
      case 'purchased_collection':
        deps.add('ORDERS');
        deps.add('CATALOG');
        break;
      case 'language':
      case 'market_country':
        deps.add('PROFILE');
        break;
      case 'preference':
      case 'purchase_intent':
        deps.add('MEMORY');
        deps.add('CONSENT');
        break;
      case 'permission':
        deps.add('CONSENT');
        break;
    }
  };
  visit(root, 1);
  return { conditions, depth: maxDepth, dependencies: [...deps].sort() };
}

export const segmentDefinitionSchema = segmentGroupSchema.superRefine((root, ctx) => {
  try {
    analyzeSegmentDefinition(root);
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : 'SEGMENT_INVALID' });
  }
});

export const segmentStatusSchema = z.enum(['ACTIVE', 'ARCHIVED']);
export const segmentEvaluationStatusSchema = z.enum(['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'SUPERSEDED']);

export const segmentCreateRequestSchema = z.strictObject({
  name: shortTextSchema(120),
  description: z.string().trim().max(500).optional(),
  definition: segmentDefinitionSchema,
  idempotencyKey: z.string().regex(/^[A-Za-z0-9:._-]{8,120}$/),
});
export const segmentReviseRequestSchema = z.strictObject({
  name: shortTextSchema(120).optional(),
  description: z.string().trim().max(500).optional(),
  definition: segmentDefinitionSchema,
  expectedRevision: z.number().int().positive(),
});
export const segmentPreviewRequestSchema = z.strictObject({ definition: segmentDefinitionSchema });
export const segmentArchiveRequestSchema = z.strictObject({ expectedRevision: z.number().int().positive() });

export const segmentSummarySchema = z.strictObject({
  segmentId: uuidSchema,
  name: z.string().max(120),
  description: z.string().max(500).nullable(),
  status: segmentStatusSchema,
  revision: z.number().int().positive(),
  dependencies: z.array(z.string().max(20)).max(10),
  memberCount: z.number().int().nonnegative().nullable(),
  evaluatedRevision: z.number().int().positive().nullable(),
  evaluatedAt: isoSchema.nullable(),
  /** True when the definition changed or relevant data changed since evaluation. */
  stale: z.boolean(),
  staleSince: isoSchema.nullable(),
  updatedAt: isoSchema,
});
export type SegmentSummary = z.infer<typeof segmentSummarySchema>;

export const segmentDetailSchema = segmentSummarySchema.extend({
  definition: segmentGroupSchema,
  revisions: z.array(z.strictObject({ revision: z.number().int().positive(), definitionHash: z.string().length(64), createdAt: isoSchema, createdBy: uuidSchema.nullable() })).max(100),
  lastEvaluation: z
    .strictObject({ status: segmentEvaluationStatusSchema, revision: z.number().int().positive(), memberCount: z.number().int().nonnegative().nullable(), asOf: isoSchema, completedAt: isoSchema.nullable(), errorCode: z.string().max(120).nullable() })
    .nullable(),
});
export type SegmentDetail = z.infer<typeof segmentDetailSchema>;

export const segmentPreviewResponseSchema = z.strictObject({
  asOf: isoSchema,
  count: z.strictObject({ value: z.number().int().nonnegative(), capped: z.boolean() }),
  sample: z.array(customerDirectoryItemSchema.pick({ customerId: true, lifecycle: true, orderCount: true, lastOrderAt: true, locale: true })).max(SEGMENT_LIMITS.previewLimit),
  dependencies: z.array(z.string().max(20)).max(10),
});
export type SegmentPreviewResponse = z.infer<typeof segmentPreviewResponseSchema>;

export const segmentListResponseSchema = z.strictObject({ segments: z.array(segmentSummarySchema).max(200) });

/** Segmentation never authorizes marketing: the eligible audience is computed separately from current permissions. */
export const marketingAudienceSummarySchema = z.strictObject({
  segmentId: uuidSchema,
  revision: z.number().int().positive(),
  purpose: z.literal('marketing_email'),
  asOf: isoSchema,
  members: z.number().int().nonnegative(),
  eligible: z.number().int().nonnegative(),
  excluded: z.strictObject({ noPermission: z.number().int().nonnegative(), withdrawn: z.number().int().nonnegative(), erased: z.number().int().nonnegative() }),
  membershipStale: z.boolean(),
  definition: z.string().max(400),
});
export type MarketingAudienceSummary = z.infer<typeof marketingAudienceSummarySchema>;

/** FL11 port: campaigns resolve recipients only through this boundary, re-checked at send time. */
export interface MarketingAudiencePort {
  summarizeEligibleAudience(storeId: string, segmentId: string): Promise<MarketingAudienceSummary>;
  /** Bounded keyset iteration of currently-eligible customer ids (never cached as authorization). */
  listEligibleCustomerIds(storeId: string, segmentId: string, options: { after?: string; limit: number }): Promise<{ customerIds: string[]; nextAfter: string | null }>;
}

// ---------------------------------------------------------------------------
// Merchant policies (verified store rules used by support)
// ---------------------------------------------------------------------------

export const merchantPolicyKindSchema = z.enum(['RETURN', 'REFUND', 'SHIPPING', 'WARRANTY']);
export type MerchantPolicyKind = z.infer<typeof merchantPolicyKindSchema>;
export const merchantPolicyStatusSchema = z.enum(['DRAFT', 'VERIFIED', 'ARCHIVED']);
export const policyLocaleSchema = z.string().regex(/^[a-z]{2,3}$/);

export const merchantPolicySchema = z.strictObject({
  policyId: uuidSchema,
  kind: merchantPolicyKindSchema,
  locale: policyLocaleSchema,
  version: z.number().int().positive(),
  status: merchantPolicyStatusSchema,
  title: z.string().max(160),
  body: z.string().max(8000),
  verifiedAt: isoSchema.nullable(),
  verifiedBy: uuidSchema.nullable(),
  createdAt: isoSchema,
});
export type MerchantPolicy = z.infer<typeof merchantPolicySchema>;

export const merchantPolicyDraftRequestSchema = z.strictObject({
  kind: merchantPolicyKindSchema,
  locale: policyLocaleSchema,
  title: shortTextSchema(160),
  body: shortTextSchema(8000),
});
export const merchantPolicyVerifyRequestSchema = z.strictObject({ expectedVersion: z.number().int().positive() });
export const merchantPolicyListResponseSchema = z.strictObject({ policies: z.array(merchantPolicySchema).max(100) });

/** What support may state about a policy: verified text only, otherwise human escalation. */
export const policyResolutionSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('VERIFIED'), policy: merchantPolicySchema.pick({ policyId: true, kind: true, locale: true, version: true, title: true, body: true, verifiedAt: true }) }),
  z.strictObject({ status: z.literal('MISSING'), kind: merchantPolicyKindSchema, escalation: z.literal('HUMAN_REQUIRED') }),
]);
export type PolicyResolution = z.infer<typeof policyResolutionSchema>;

// ---------------------------------------------------------------------------
// Support / SAV
// ---------------------------------------------------------------------------

export const supportCaseStatusSchema = z.enum(['OPEN', 'WAITING_CUSTOMER', 'ESCALATED', 'RESOLVED', 'CLOSED']);
export type SupportCaseStatus = z.infer<typeof supportCaseStatusSchema>;
export const supportCasePrioritySchema = z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']);
export const supportCaseCategorySchema = z.enum(['ORDER_STATUS', 'DELIVERY', 'RETURN', 'REFUND', 'PRODUCT', 'ACCOUNT', 'OTHER']);
export type SupportCaseCategory = z.infer<typeof supportCaseCategorySchema>;
export const supportCaseOriginSchema = z.enum(['CUSTOMER', 'MERCHANT', 'AGENT_CONFIRMED']);

/** Categories whose answer depends on a verified merchant policy. */
export const POLICY_DEPENDENT_CATEGORIES: Readonly<Partial<Record<SupportCaseCategory, MerchantPolicyKind>>> = Object.freeze({
  RETURN: 'RETURN',
  REFUND: 'REFUND',
  DELIVERY: 'SHIPPING',
});

/** Strict lifecycle. CLOSED is terminal; RESOLVED can be reopened. */
export const SUPPORT_TRANSITIONS: Readonly<Record<SupportCaseStatus, readonly SupportCaseStatus[]>> = Object.freeze({
  OPEN: ['WAITING_CUSTOMER', 'ESCALATED', 'RESOLVED'],
  WAITING_CUSTOMER: ['OPEN', 'ESCALATED', 'RESOLVED'],
  ESCALATED: ['OPEN', 'WAITING_CUSTOMER', 'RESOLVED'],
  RESOLVED: ['OPEN', 'CLOSED'],
  CLOSED: [],
});

export function canTransitionSupportCase(from: SupportCaseStatus, to: SupportCaseStatus): boolean {
  return SUPPORT_TRANSITIONS[from].includes(to);
}

const caseBodySchema = shortTextSchema(4000);
const supportIdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9:._-]{8,120}$/);

export const customerSupportCreateRequestSchema = z.strictObject({
  category: supportCaseCategorySchema,
  subject: shortTextSchema(160),
  message: caseBodySchema,
  /** Numeric Shopify order id; must belong to the verified customer. */
  orderId: z.string().regex(/^\d{1,20}$/).optional(),
  idempotencyKey: supportIdempotencyKeySchema,
});
export type CustomerSupportCreateRequest = z.infer<typeof customerSupportCreateRequestSchema>;
export const supportReplyRequestSchema = z.strictObject({ body: caseBodySchema, idempotencyKey: supportIdempotencyKeySchema });
export const customerSupportEscalateRequestSchema = z.strictObject({ reason: z.string().trim().max(500).optional(), expectedVersion: z.number().int().positive() });
export const customerSupportReopenRequestSchema = z.strictObject({ expectedVersion: z.number().int().positive() });

export const merchantSupportCreateRequestSchema = z.strictObject({
  customerId: uuidSchema,
  category: supportCaseCategorySchema,
  priority: supportCasePrioritySchema.default('NORMAL'),
  subject: shortTextSchema(160),
  message: caseBodySchema,
  orderId: z.string().regex(/^\d{1,20}$/).optional(),
  idempotencyKey: supportIdempotencyKeySchema,
});
export const supportTransitionRequestSchema = z.strictObject({
  to: supportCaseStatusSchema,
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().max(500).optional(),
});
export const supportAssignRequestSchema = z.strictObject({ assigneeMerchantUserId: uuidSchema.nullable(), expectedVersion: z.number().int().positive() });
export const supportUpdateRequestSchema = z
  .strictObject({ priority: supportCasePrioritySchema.optional(), category: supportCaseCategorySchema.optional(), expectedVersion: z.number().int().positive() })
  .refine((v) => v.priority !== undefined || v.category !== undefined, { message: 'Nothing to update' });
export const supportInternalNoteRequestSchema = z.strictObject({ body: caseBodySchema, idempotencyKey: supportIdempotencyKeySchema });

export const supportInboxQuerySchema = z.strictObject({
  status: supportCaseStatusSchema.optional(),
  priority: supportCasePrioritySchema.optional(),
  category: supportCaseCategorySchema.optional(),
  assignee: z.union([uuidSchema, z.enum(['me', 'unassigned'])]).optional(),
  escalated: z.enum(['true', 'false']).optional(),
  q: z.string().trim().min(1).max(80).optional(),
  customerId: uuidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(25),
  cursor: cursorSchema.optional(),
});

export const supportCaseSummarySchema = z.strictObject({
  caseId: uuidSchema,
  caseNumber: z.number().int().positive(),
  subject: z.string().max(160),
  category: supportCaseCategorySchema,
  priority: supportCasePrioritySchema,
  status: supportCaseStatusSchema,
  escalated: z.boolean(),
  origin: supportCaseOriginSchema,
  assigneeMerchantUserId: uuidSchema.nullable(),
  customerId: uuidSchema.nullable(),
  orderRef: shopifyOrderGidSchema.nullable(),
  version: z.number().int().positive(),
  createdAt: isoSchema,
  updatedAt: isoSchema,
  lastCustomerMessageAt: isoSchema.nullable(),
});
export type SupportCaseSummary = z.infer<typeof supportCaseSummarySchema>;

export const supportMessageSchema = z.strictObject({
  messageId: uuidSchema,
  authorKind: z.enum(['CUSTOMER', 'MERCHANT', 'SYSTEM']),
  body: z.string().max(8000),
  createdAt: isoSchema,
});
export const supportInternalNoteSchema = z.strictObject({
  noteId: uuidSchema,
  authorMerchantUserId: uuidSchema.nullable(),
  body: z.string().max(4000),
  createdAt: isoSchema,
});
export const supportEventSchema = z.strictObject({
  kind: z.string().max(40),
  actorKind: z.enum(['CUSTOMER', 'MERCHANT', 'SYSTEM', 'AGENT_CONFIRMED']),
  actorMerchantUserId: uuidSchema.nullable(),
  fromStatus: supportCaseStatusSchema.nullable(),
  toStatus: supportCaseStatusSchema.nullable(),
  createdAt: isoSchema,
});

export const supportOrderContextSchema = z.strictObject({
  orderRef: shopifyOrderGidSchema,
  name: z.string().max(64),
  processedAt: isoSchema,
  financialStatus: z.string().max(64).nullable(),
  fulfillmentStatus: z.string().max(64),
  cancelled: z.boolean(),
  total: exactMoneySchema,
  refunded: exactMoneySchema,
});

/** Customer-facing case view: structurally has no internal-note field. */
export const customerSupportCaseViewSchema = z.strictObject({
  case: supportCaseSummarySchema.omit({ assigneeMerchantUserId: true, customerId: true }),
  messages: z.array(supportMessageSchema).max(200),
  order: supportOrderContextSchema.nullable(),
  policy: policyResolutionSchema.nullable(),
  canReopen: z.boolean(),
  canEscalate: z.boolean(),
});
export type CustomerSupportCaseView = z.infer<typeof customerSupportCaseViewSchema>;
export const customerSupportListResponseSchema = z.strictObject({
  cases: z.array(supportCaseSummarySchema.omit({ assigneeMerchantUserId: true, customerId: true })).max(50),
});

export const merchantSupportCaseViewSchema = z.strictObject({
  case: supportCaseSummarySchema,
  messages: z.array(supportMessageSchema).max(200),
  internalNotes: accessSection(z.array(supportInternalNoteSchema).max(200)),
  events: z.array(supportEventSchema).max(300),
  order: supportOrderContextSchema.nullable(),
  policy: policyResolutionSchema.nullable(),
  customer: z.strictObject({ customerId: uuidSchema, shopifyCustomerId: z.string().max(20).nullable(), status: z.enum(['active', 'deleted']) }).nullable(),
  allowedTransitions: z.array(supportCaseStatusSchema),
});
export type MerchantSupportCaseView = z.infer<typeof merchantSupportCaseViewSchema>;
export const merchantSupportInboxResponseSchema = z.strictObject({
  cases: z.array(supportCaseSummarySchema).max(50),
  nextCursor: cursorSchema.nullable(),
  counts: z.record(supportCaseStatusSchema, z.number().int().nonnegative()),
});

// ---------------------------------------------------------------------------
// Support agent proposals (controlled confirmation boundary)
// ---------------------------------------------------------------------------

export const supportProposalPayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('CREATE_CASE'),
    category: supportCaseCategorySchema,
    subject: shortTextSchema(160),
    /** Agent-drafted text is untrusted: shown to the customer for review before submission. */
    message: caseBodySchema,
    orderRef: shopifyOrderGidSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('ESCALATE_CASE'),
    caseId: uuidSchema,
    reason: z.string().trim().max(500),
  }),
]);
export type SupportProposalPayload = z.infer<typeof supportProposalPayloadSchema>;

export const supportProposalViewSchema = z.strictObject({
  proposalId: uuidSchema,
  expiresAt: isoSchema,
  payload: supportProposalPayloadSchema,
});
export const supportProposalConfirmationSchema = z.strictObject({
  proposalId: uuidSchema,
  payload: supportProposalPayloadSchema,
});
export const supportProposalListResponseSchema = z.strictObject({ proposals: z.array(supportProposalViewSchema).max(10) });

// ---------------------------------------------------------------------------
// Merchant settings view
// ---------------------------------------------------------------------------

export const merchantSettingsResponseSchema = z.strictObject({
  workspace: merchantWorkspaceSchema,
  integrations: z.strictObject({
    customerAccount: z.string().max(40),
    adminApi: z.string().max(40),
    webhooks: z.string().max(40),
    hatchet: z.string().max(40),
    hermes: z.enum(['ENABLED', 'DISABLED']),
  }),
  retention: z.strictObject({ supportClosedDays: z.number().int().positive() }),
});

// ---------------------------------------------------------------------------
// ToolBroker support capabilities (verified customer; read/proposal only)
// ---------------------------------------------------------------------------

export const brokerGetMerchantPolicyInputSchema = z.strictObject({ kind: merchantPolicyKindSchema });
export const brokerGetMerchantPolicyOutputSchema = z.strictObject({ resolution: policyResolutionSchema });

export const brokerGetSupportCaseInputSchema = z.strictObject({ caseNumber: z.number().int().positive().max(1_000_000_000).optional() });
export const brokerGetSupportCaseOutputSchema = z.strictObject({
  authenticated: z.boolean(),
  cases: z
    .array(
      z.strictObject({
        caseId: uuidSchema,
        caseNumber: z.number().int().positive(),
        category: supportCaseCategorySchema,
        status: supportCaseStatusSchema,
        escalated: z.boolean(),
        orderRef: shopifyOrderGidSchema.nullable(),
        updatedAt: isoSchema,
      }),
    )
    .max(5),
});

export const brokerProposeSupportRequestInputSchema = z.strictObject({
  category: supportCaseCategorySchema,
  subject: shortTextSchema(160),
  message: caseBodySchema,
  orderRef: shopifyOrderGidSchema.optional(),
});
export const brokerProposeSupportEscalationInputSchema = z.strictObject({
  caseNumber: z.number().int().positive().max(1_000_000_000),
  reason: z.string().trim().min(1).max(500),
});
export const brokerSupportProposalOutputSchema = z.strictObject({
  status: z.enum(['PENDING_CONFIRMATION', 'REQUIRES_VERIFIED_CUSTOMER', 'NOT_FOUND']),
  proposalId: uuidSchema.nullable(),
  expiresAt: isoSchema.nullable(),
  /** Customer must explicitly confirm in the storefront; nothing was created yet. */
  requiresConfirmation: z.literal(true),
});

// ---------------------------------------------------------------------------
// Merchant API response envelopes (shared by API and web clients)
// ---------------------------------------------------------------------------

export const crmOrdersPageSchema = z.strictObject({ items: z.array(crmOrderSummarySchema).max(25), nextCursor: cursorSchema.nullable() });
export const segmentEvaluationEnqueueSchema = z.strictObject({ status: z.enum(['QUEUED', 'DEFERRED']), executionId: z.string().max(80).nullable() });
export const segmentCreateResponseSchema = z.strictObject({ segment: segmentDetailSchema, created: z.boolean(), evaluation: segmentEvaluationEnqueueSchema });
export const segmentReviseResponseSchema = z.strictObject({ segment: segmentDetailSchema, evaluation: segmentEvaluationEnqueueSchema });
export const segmentEvaluateResponseSchema = z.strictObject({ evaluation: segmentEvaluationEnqueueSchema });
