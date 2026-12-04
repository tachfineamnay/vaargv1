import { z } from 'zod';

/**
 * FL09 — Customer identity, CDP and persistent memory contracts (PRD SH-07,
 * SH-08, MEM-01..03). Framework-free. Shopify remains the transaction
 * authority; PostgreSQL is the CDP/memory authority; nothing here performs I/O.
 */

// ---------------------------------------------------------------------------
// Primitive references
// ---------------------------------------------------------------------------

export const shopifyCustomerGidSchema = z
  .string()
  .regex(/^gid:\/\/shopify\/Customer\/\d{1,20}$/, 'Expected Shopify Customer GID');
export const shopifyOrderGidSchema = z
  .string()
  .regex(/^gid:\/\/shopify\/Order\/\d{1,20}$/, 'Expected Shopify Order GID');
export const shopifyRefundGidSchema = z.string().regex(/^gid:\/\/shopify\/Refund\/\d{1,20}$/);
export const shopifyReturnGidSchema = z.string().regex(/^gid:\/\/shopify\/Return\/\d{1,20}$/);
export const shopifyLineItemGidSchema = z.string().regex(/^gid:\/\/shopify\/LineItem\/\d{1,20}$/);

/** Exact decimal string: never parsed into binary floating point for sums. */
export const decimalAmountSchema = z.string().regex(/^-?\d{1,14}(\.\d{1,6})?$/);
export const currencyCodeSchema = z.string().regex(/^[A-Z]{3}$/);
export const exactMoneySchema = z.strictObject({
  amount: decimalAmountSchema,
  currencyCode: currencyCodeSchema,
});
export type ExactMoney = z.infer<typeof exactMoneySchema>;

export function toShopifyGid(
  kind: 'Customer' | 'Order' | 'Product' | 'InventoryItem',
  numericId: number | string,
): string {
  const id = String(numericId);
  if (!/^\d{1,20}$/.test(id)) throw new Error('INVALID_SHOPIFY_NUMERIC_ID');
  return `gid://shopify/${kind}/${id}`;
}

// ---------------------------------------------------------------------------
// Availability / degradation
// ---------------------------------------------------------------------------

/** Honest capability states; never silently fall back to fabricated data. */
export const customerIntegrationStatusSchema = z.enum([
  'NOT_CONFIGURED',
  'LIMITED_SCOPE',
  'READY',
  'UNAVAILABLE',
]);
export type CustomerIntegrationStatus = z.infer<typeof customerIntegrationStatusSchema>;

/**
 * Purpose-separated data permissions. Identity and transactional processing
 * rely on the account/contract basis (never on marketing consent); personalization
 * and marketing are consent-gated and independently withdrawable.
 */
export const customerDataPurposeSchema = z.enum([
  'IDENTITY',
  'TRANSACTIONAL',
  'PERSONALIZATION',
  'MARKETING',
]);
export type CustomerDataPurpose = z.infer<typeof customerDataPurposeSchema>;

export interface CustomerPermissionInputs {
  /** Customer exists, is active and not erased. */
  accountActive: boolean;
  personalization: boolean | null;
  marketingEmail: boolean | null;
  marketingPush: boolean | null;
}

export function isCustomerPurposeAllowed(
  purpose: CustomerDataPurpose,
  inputs: CustomerPermissionInputs,
): boolean {
  if (!inputs.accountActive) return false;
  switch (purpose) {
    case 'IDENTITY':
    case 'TRANSACTIONAL':
      return true;
    case 'PERSONALIZATION':
      return inputs.personalization === true;
    case 'MARKETING':
      return inputs.marketingEmail === true || inputs.marketingPush === true;
  }
}

// ---------------------------------------------------------------------------
// Memory model (MEM-01..03)
// ---------------------------------------------------------------------------

export const memoryProvenanceSchema = z.enum(['DECLARED', 'OBSERVED', 'INFERRED', 'TRANSACTION']);
export type MemoryProvenance = z.infer<typeof memoryProvenanceSchema>;
export const memorySubjectSchema = z.enum(['SELF', 'GIFT', 'UNKNOWN']);
export type MemorySubject = z.infer<typeof memorySubjectSchema>;
export const memoryPolaritySchema = z.enum(['POSITIVE', 'NEGATIVE', 'NEUTRAL']);
export type MemoryPolarity = z.infer<typeof memoryPolaritySchema>;
/** Processing purpose of a memory record (separate from consent purpose names). */
export const memoryPurposeSchema = z.enum(['PERSONALIZATION', 'SERVICE']);
export type MemoryPurpose = z.infer<typeof memoryPurposeSchema>;
export const memoryScopeSchema = z.enum([
  'PREFERENCE',
  'AVERSION',
  'SIZE',
  'BUDGET',
  'STYLE',
  'OCCASION',
  'PURCHASE_PATTERN',
]);
export type MemoryScope = z.infer<typeof memoryScopeSchema>;
export const memoryStatusSchema = z.enum(['ACTIVE', 'SUPERSEDED', 'REJECTED', 'DELETED', 'EXPIRED']);
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;
export const memorySourceKindSchema = z.enum([
  'ACCOUNT_FORM',
  'CONVERSATION',
  'AGENT_PROPOSAL',
  'ORDER',
  'CORRECTION',
]);
export type MemorySourceKind = z.infer<typeof memorySourceKindSchema>;

export const memoryKeySchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z][a-z0-9_]{1,63}$/, 'Memory key must be a snake_case dimension');
export const memoryValueSchema = z.string().trim().min(1).max(160);

/** Maximum lifetime of temporary budget memory (MEM rule: budgets expire). */
export const BUDGET_MEMORY_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Default lifetime of inferred/observed memory before it must be re-observed. */
export const INFERRED_MEMORY_DEFAULT_TTL_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * Sensitive categories (GDPR art. 9 and similar) that must never be inferred
 * or stored as memory, even if declared in conversation.
 */
const SENSITIVE_MEMORY_PATTERN =
  /\b(health|medical|medication|diagnos\w*|illness|disease|pregnan\w*|disabilit\w*|religio\w*|faith|ethnic\w*|race|racial|sexual\w*|orientation|gender identity|political|politics|trade union|union member\w*|biometric|genetic|criminal|conviction|immigration|santé|maladie|enceinte|religion|ethnie|politique|krankheit|gesundheit|schwanger|religion|ethnie|politisch)\b/i;

export function isSensitiveMemoryContent(...values: string[]): boolean {
  return values.some((value) => SENSITIVE_MEMORY_PATTERN.test(value.replace(/_/g, ' ')));
}

/**
 * A memory candidate is a PROPOSAL (from account forms, the Memory Agent via
 * ToolBroker, or order projection). Only deterministic consolidation turns a
 * candidate into a memory record.
 */
export const memoryCandidateSchema = z
  .strictObject({
    key: memoryKeySchema,
    value: memoryValueSchema,
    scope: memoryScopeSchema,
    subject: memorySubjectSchema,
    polarity: memoryPolaritySchema,
    provenance: memoryProvenanceSchema,
    confidence: z.number().min(0).max(1),
    purpose: memoryPurposeSchema.default('PERSONALIZATION'),
    observedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime().nullable().default(null),
    evidence: z.strictObject({
      kind: memorySourceKindSchema,
      /** Opaque reference: message id, order GID, form submission id. */
      ref: z.string().min(1).max(200),
      /** Optional short redacted excerpt; never raw transcripts. */
      excerpt: z.string().max(300).nullable().default(null),
    }),
    /** When set, this candidate corrects an existing memory record. */
    correctsMemoryId: z.uuid().nullable().default(null),
  })
  .superRefine((value, ctx) => {
    if (isSensitiveMemoryContent(value.key, value.value, value.evidence.excerpt ?? '')) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: 'SENSITIVE_CATEGORY_REJECTED' });
    }
    if (value.scope === 'BUDGET' && !value.expiresAt) {
      ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'BUDGET_REQUIRES_EXPIRY' });
    }
    if (value.scope === 'AVERSION' && value.polarity !== 'NEGATIVE') {
      ctx.addIssue({ code: 'custom', path: ['polarity'], message: 'AVERSION_MUST_BE_NEGATIVE' });
    }
    if (value.provenance === 'TRANSACTION' && value.evidence.kind !== 'ORDER') {
      ctx.addIssue({ code: 'custom', path: ['evidence'], message: 'TRANSACTION_REQUIRES_ORDER' });
    }
    if (value.provenance === 'DECLARED' && value.evidence.kind === 'ORDER') {
      ctx.addIssue({ code: 'custom', path: ['provenance'], message: 'ORDER_CANNOT_DECLARE' });
    }
    if (value.correctsMemoryId && value.provenance !== 'DECLARED') {
      ctx.addIssue({ code: 'custom', path: ['provenance'], message: 'CORRECTION_MUST_BE_DECLARED' });
    }
  });
export type MemoryCandidate = z.input<typeof memoryCandidateSchema>;
export type ParsedMemoryCandidate = z.output<typeof memoryCandidateSchema>;

export const memoryRecordSchema = z.strictObject({
  memoryId: z.uuid(),
  key: memoryKeySchema,
  value: memoryValueSchema,
  scope: memoryScopeSchema,
  subject: memorySubjectSchema,
  polarity: memoryPolaritySchema,
  provenance: memoryProvenanceSchema,
  confidence: z.number().min(0).max(1),
  purpose: memoryPurposeSchema,
  status: memoryStatusSchema,
  version: z.number().int().min(1),
  supersedesMemoryId: z.uuid().nullable(),
  observedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type MemoryRecord = z.infer<typeof memoryRecordSchema>;

/** Minimal agent/browser-safe summary: no evidence, excerpts or raw PII. */
export const customerMemorySummaryItemSchema = z.strictObject({
  key: memoryKeySchema,
  value: memoryValueSchema,
  scope: memoryScopeSchema,
  subject: memorySubjectSchema,
  polarity: memoryPolaritySchema,
  provenance: memoryProvenanceSchema,
});
export type CustomerMemorySummaryItem = z.infer<typeof customerMemorySummaryItemSchema>;

export const customerMemorySummarySchema = z.strictObject({
  /** Monotonic per-customer memory version; stale versions are rejected. */
  memoryVersion: z.number().int().min(0),
  personalizationApplied: z.boolean(),
  /** Declared preferences + aversions (SELF only). */
  declared: z.array(customerMemorySummaryItemSchema).max(40),
  /** Consent-gated observed/inferred/transaction signals (SELF only). */
  inferred: z.array(customerMemorySummaryItemSchema).max(40),
  /** Gift context is kept apart and never merged into personal preferences. */
  gift: z.array(customerMemorySummaryItemSchema).max(20),
  generatedAt: z.iso.datetime(),
});
export type CustomerMemorySummary = z.infer<typeof customerMemorySummarySchema>;

interface PrecedenceRecord {
  key: string;
  value: string;
  subject: MemorySubject;
  polarity: MemoryPolarity;
  provenance: MemoryProvenance;
  confidence: number;
  observedAt: string;
  expiresAt: string | null;
}

const PROVENANCE_RANK: Record<MemoryProvenance, number> = {
  DECLARED: 4,
  TRANSACTION: 3,
  OBSERVED: 2,
  INFERRED: 1,
};

/** Normalized comparison value (case/whitespace insensitive). */
export function normalizeMemoryValue(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Deterministic precedence decision for a new candidate against the active
 * records of the same (key, subject). Returns which existing records the
 * candidate supersedes, or a rejection reason.
 *
 * Rules (FL09):
 *  - declarations/corrections win over every non-declared provenance;
 *  - a declared aversion (NEGATIVE) blocks any non-declared POSITIVE on the same value;
 *  - a non-declared candidate never overrides a declared record on the same key;
 *  - GIFT and UNKNOWN subjects are never merged into SELF (callers group by subject);
 *  - among equal provenance, the newer observation supersedes the older one.
 */
export function decideMemoryPrecedence<T extends PrecedenceRecord & { memoryId: string }>(
  candidate: PrecedenceRecord,
  active: readonly T[],
  now: Date = new Date(),
):
  | { outcome: 'ACCEPT'; supersedes: string[] }
  | { outcome: 'REJECT'; reason: string } {
  const live = active.filter(
    (r) =>
      r.key === candidate.key &&
      r.subject === candidate.subject &&
      (!r.expiresAt || Date.parse(r.expiresAt) > now.getTime()),
  );
  const cValue = normalizeMemoryValue(candidate.value);
  if (candidate.expiresAt && Date.parse(candidate.expiresAt) <= now.getTime()) {
    return { outcome: 'REJECT', reason: 'ALREADY_EXPIRED' };
  }
  if (candidate.provenance !== 'DECLARED') {
    const declaredAversion = live.find(
      (r) =>
        r.provenance === 'DECLARED' &&
        r.polarity === 'NEGATIVE' &&
        normalizeMemoryValue(r.value) === cValue,
    );
    if (declaredAversion && candidate.polarity !== 'NEGATIVE') {
      return { outcome: 'REJECT', reason: 'DECLARED_AVERSION_OVERRIDES' };
    }
    const declaredSameValue = live.find(
      (r) => r.provenance === 'DECLARED' && normalizeMemoryValue(r.value) === cValue,
    );
    if (declaredSameValue) return { outcome: 'REJECT', reason: 'DECLARED_ALREADY_AUTHORITATIVE' };
  }
  const supersedes: string[] = [];
  for (const record of live) {
    const sameValue = normalizeMemoryValue(record.value) === cValue;
    const recordRank = PROVENANCE_RANK[record.provenance];
    const candidateRank = PROVENANCE_RANK[candidate.provenance];
    if (sameValue) {
      if (candidateRank > recordRank) supersedes.push(record.memoryId);
      else if (candidateRank === recordRank) {
        if (Date.parse(candidate.observedAt) >= Date.parse(record.observedAt))
          supersedes.push(record.memoryId);
        else return { outcome: 'REJECT', reason: 'STALE_OBSERVATION' };
      } else return { outcome: 'REJECT', reason: 'LOWER_PROVENANCE_THAN_EXISTING' };
    } else if (candidate.provenance === 'DECLARED' && record.provenance !== 'DECLARED') {
      // A declaration on a dimension invalidates conflicting inferred values with
      // the opposite polarity on the same key (e.g. declared aversion vs inferred like).
      if (record.polarity !== candidate.polarity && candidate.polarity !== 'NEUTRAL') {
        supersedes.push(record.memoryId);
      }
    }
  }
  return { outcome: 'ACCEPT', supersedes };
}

// ---------------------------------------------------------------------------
// Deterministic RFM per currency (no cross-currency aggregation)
// ---------------------------------------------------------------------------

export const RFM_MODEL_VERSION = 'vaarg-rfm-v1' as const;
const MICRO = 1_000_000n;

export function decimalToMicros(value: string): bigint {
  const parsed = decimalAmountSchema.parse(value);
  const negative = parsed.startsWith('-');
  const [whole, fraction = ''] = (negative ? parsed.slice(1) : parsed).split('.');
  const micros = BigInt(whole!) * MICRO + BigInt((fraction + '000000').slice(0, 6));
  return negative ? -micros : micros;
}

export function microsToDecimal(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / MICRO;
  const fraction = (abs % MICRO).toString().padStart(6, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole.toString()}${fraction ? `.${fraction}` : ''}`;
}

export interface MetricsOrderInput {
  orderRef: string;
  currency: string;
  totalAmount: string;
  refundedAmount: string;
  processedAt: string;
  cancelled: boolean;
}

export const customerCurrencyMetricsSchema = z.strictObject({
  currency: currencyCodeSchema,
  orderCount: z.number().int().nonnegative(),
  grossAmount: decimalAmountSchema,
  refundedAmount: decimalAmountSchema,
  netAmount: decimalAmountSchema,
  firstOrderAt: z.iso.datetime().nullable(),
  lastOrderAt: z.iso.datetime().nullable(),
  recencyDays: z.number().int().nonnegative().nullable(),
  recencyScore: z.number().int().min(1).max(5),
  frequencyScore: z.number().int().min(1).max(5),
  monetaryScore: z.number().int().min(1).max(5),
  model: z.literal(RFM_MODEL_VERSION),
});
export type CustomerCurrencyMetrics = z.infer<typeof customerCurrencyMetricsSchema>;

function recencyScore(days: number | null): number {
  if (days === null) return 1;
  if (days <= 30) return 5;
  if (days <= 90) return 4;
  if (days <= 180) return 3;
  if (days <= 365) return 2;
  return 1;
}
function frequencyScore(count: number): number {
  if (count >= 10) return 5;
  if (count >= 5) return 4;
  if (count >= 3) return 3;
  if (count >= 2) return 2;
  return 1;
}
/** Major-unit bins applied independently per currency (never converted). */
function monetaryScore(net: bigint): number {
  if (net >= 1000n * MICRO) return 5;
  if (net >= 500n * MICRO) return 4;
  if (net >= 200n * MICRO) return 3;
  if (net >= 50n * MICRO) return 2;
  return 1;
}

/**
 * Deterministic per-currency metrics, net of refunds. Cancelled orders do not
 * count towards frequency or monetary value. Refunds never drive net < 0.
 * Orders are deduplicated by reference so replays never double count.
 */
export function computeCurrencyMetrics(
  orders: readonly MetricsOrderInput[],
  asOf: Date,
): CustomerCurrencyMetrics[] {
  const unique = new Map<string, MetricsOrderInput>();
  for (const order of orders) unique.set(order.orderRef, order);
  const byCurrency = new Map<string, MetricsOrderInput[]>();
  for (const order of unique.values()) {
    const currency = currencyCodeSchema.parse(order.currency);
    byCurrency.set(currency, [...(byCurrency.get(currency) ?? []), order]);
  }
  return [...byCurrency.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, list]) => {
      const counted = list.filter((o) => !o.cancelled);
      let gross = 0n;
      let refunded = 0n;
      let first: number | null = null;
      let last: number | null = null;
      for (const order of counted) {
        const total = decimalToMicros(order.totalAmount);
        const refund = decimalToMicros(order.refundedAmount);
        gross += total;
        refunded += refund > total ? total : refund;
        const at = Date.parse(order.processedAt);
        first = first === null ? at : Math.min(first, at);
        last = last === null ? at : Math.max(last, at);
      }
      const net = gross - refunded < 0n ? 0n : gross - refunded;
      const fullyRefunded = counted.filter(
        (o) => decimalToMicros(o.refundedAmount) >= decimalToMicros(o.totalAmount) && decimalToMicros(o.totalAmount) > 0n,
      ).length;
      const effectiveCount = counted.length - fullyRefunded;
      const recencyDays =
        last === null ? null : Math.max(0, Math.floor((asOf.getTime() - last) / 86_400_000));
      return customerCurrencyMetricsSchema.parse({
        currency,
        orderCount: effectiveCount,
        grossAmount: microsToDecimal(gross),
        refundedAmount: microsToDecimal(refunded),
        netAmount: microsToDecimal(net),
        firstOrderAt: first === null ? null : new Date(first).toISOString(),
        lastOrderAt: last === null ? null : new Date(last).toISOString(),
        recencyDays,
        recencyScore: recencyScore(recencyDays),
        frequencyScore: frequencyScore(effectiveCount),
        monetaryScore: monetaryScore(net),
        model: RFM_MODEL_VERSION,
      });
    });
}

// ---------------------------------------------------------------------------
// Customer account HTTP contracts (BFF ⇄ API)
// ---------------------------------------------------------------------------

export const accountSessionStateSchema = z.enum([
  'NOT_CONFIGURED',
  'ANONYMOUS',
  'AUTHENTICATED',
  'REAUTH_REQUIRED',
]);

export const accountOverviewResponseSchema = z.strictObject({
  state: accountSessionStateSchema,
  customer: z
    .strictObject({
      customerId: z.uuid(),
      displayName: z.string().max(200).nullable(),
      email: z.string().max(320).nullable(),
    })
    .nullable(),
  personalization: z.boolean().nullable(),
  ordersCoverage: z
    .strictObject({
      status: customerIntegrationStatusSchema,
      windowDays: z.number().int().positive().nullable(),
      syncedAt: z.iso.datetime().nullable(),
    })
    .nullable(),
});
export type AccountOverviewResponse = z.infer<typeof accountOverviewResponseSchema>;

export const accountLoginStartResponseSchema = z.strictObject({
  authorizationUrl: z.url(),
});
export const accountLogoutResponseSchema = z.strictObject({
  loggedOut: z.literal(true),
  endSessionUrl: z.url().nullable(),
});
export const accountLoginRequestSchema = z.strictObject({
  returnPath: z.string().regex(/^\/(?!\/)[A-Za-z0-9/_-]{0,200}$/).optional(),
});
export const accountOrdersQuerySchema = z.strictObject({ after: z.string().min(1).max(500).optional() });
/** Numeric Shopify order id used in account URLs (GID is rebuilt server-side). */
export const accountOrderIdParamSchema = z.string().regex(/^\d{1,20}$/);
export const accountMemoryIdParamSchema = z.uuid();

export const accountCallbackRequestSchema = z.strictObject({
  code: z.string().min(1).max(4096),
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export const accountFulfillmentSchema = z.strictObject({
  status: z.string().max(64),
  carrier: z.string().max(120).nullable(),
  trackingNumber: z.string().max(120).nullable(),
  trackingUrl: z.url().nullable(),
  estimatedDeliveryAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime().nullable(),
});

export const accountOrderSummarySchema = z.strictObject({
  orderRef: shopifyOrderGidSchema,
  name: z.string().max(64),
  processedAt: z.iso.datetime(),
  financialStatus: z.string().max(64).nullable(),
  fulfillmentStatus: z.string().max(64),
  cancelled: z.boolean(),
  total: exactMoneySchema,
  totalRefunded: exactMoneySchema,
});
export type AccountOrderSummary = z.infer<typeof accountOrderSummarySchema>;

export const accountOrderDetailSchema = accountOrderSummarySchema.extend({
  lines: z
    .array(
      z.strictObject({
        title: z.string().max(300),
        variantTitle: z.string().max(300).nullable(),
        quantity: z.number().int().nonnegative(),
        total: exactMoneySchema,
      }),
    )
    .max(250),
  fulfillments: z.array(accountFulfillmentSchema).max(50),
  refunds: z.array(z.strictObject({ amount: exactMoneySchema, createdAt: z.iso.datetime() })).max(50),
  statusPageUrl: z.url().nullable(),
});
export type AccountOrderDetail = z.infer<typeof accountOrderDetailSchema>;

export const accountOrdersResponseSchema = z.strictObject({
  status: customerIntegrationStatusSchema,
  source: z.enum(['CUSTOMER_ACCOUNT_API', 'NONE']),
  orders: z.array(accountOrderSummarySchema).max(50),
  nextCursor: z.string().max(500).nullable(),
});

export const accountAddressSchema = z.strictObject({
  addressRef: z.string().max(200),
  isDefault: z.boolean(),
  lines: z.array(z.string().max(300)).max(8),
});
export const accountAddressesResponseSchema = z.strictObject({
  status: customerIntegrationStatusSchema,
  addresses: z.array(accountAddressSchema).max(50),
});

export const accountMemoryListResponseSchema = z.strictObject({
  memoryVersion: z.number().int().min(0),
  personalization: z.boolean().nullable(),
  records: z.array(memoryRecordSchema).max(200),
});

export const accountDeclarePreferenceRequestSchema = z.strictObject({
  key: memoryKeySchema,
  value: memoryValueSchema,
  scope: z.enum(['PREFERENCE', 'AVERSION', 'SIZE', 'BUDGET', 'STYLE', 'OCCASION']),
  subject: memorySubjectSchema.default('SELF'),
  /** Only for BUDGET (temporary); capped server-side at 30 days. */
  expiresInDays: z.number().int().min(1).max(30).optional(),
});
export type AccountDeclarePreferenceRequest = z.input<typeof accountDeclarePreferenceRequestSchema>;

export const accountCorrectMemoryRequestSchema = z.strictObject({
  value: memoryValueSchema,
  polarity: memoryPolaritySchema,
});

export const accountPersonalizationRequestSchema = z.strictObject({ granted: z.boolean() });

/** Same-origin relative return path (no scheme, no protocol-relative `//`). */
export const accountReturnPathSchema = z.string().regex(/^\/(?!\/)[A-Za-z0-9/_-]{0,200}$/);

export const accountCallbackResponseSchema = z.strictObject({
  authenticated: z.literal(true),
  returnPath: accountReturnPathSchema.nullable(),
  linkedOrders: z.number().int().nonnegative(),
});
export type AccountCallbackResponse = z.infer<typeof accountCallbackResponseSchema>;

export const accountMemoryMutationResponseSchema = z.strictObject({
  accepted: z.number().int().nonnegative(),
  duplicates: z.number().int().nonnegative(),
  rejected: z.array(z.string().max(120)).max(50),
  memoryVersion: z.number().int().nonnegative().nullable(),
});
export type AccountMemoryMutationResponse = z.infer<typeof accountMemoryMutationResponseSchema>;

export const accountMemoryDeleteResponseSchema = z.strictObject({
  memoryVersion: z.number().int().nonnegative(),
});

export const accountPersonalizationResponseSchema = z.strictObject({
  granted: z.boolean(),
  removed: z.number().int().nonnegative(),
  memoryVersion: z.number().int().nonnegative().optional(),
});

export const accountPrivacyRequestListResponseSchema = z.strictObject({
  requests: z
    .array(
      z.strictObject({
        requestId: z.uuid(),
        type: z.enum(['access', 'rectification', 'erasure', 'portability', 'objection']),
        status: z.enum(['pending', 'in_progress', 'completed', 'denied']),
        createdAt: z.iso.datetime(),
        completedAt: z.iso.datetime().nullable(),
      }),
    )
    .max(50),
});
export type AccountPrivacyRequestList = z.infer<typeof accountPrivacyRequestListResponseSchema>;

export const accountPrivacyRequestSchema = z.strictObject({
  type: z.enum(['erasure', 'rectification', 'objection']),
  detail: z.string().max(1000).optional(),
});
export const accountPrivacyRequestResponseSchema = z.strictObject({
  requestId: z.uuid(),
  type: z.enum(['access', 'rectification', 'erasure', 'portability', 'objection']),
  status: z.enum(['pending', 'in_progress', 'completed', 'denied']),
});

/**
 * Customer data export (access/portability). The envelope is validated; the
 * export body is the persistence-owned `vaarg-customer-export-v1` document,
 * delivered to the authenticated customer only (downloaded, never cached).
 */
export const accountExportResponseSchema = z.object({
  requestId: z.uuid(),
  export: z
    .object({
      format: z.literal('vaarg-customer-export-v1'),
      generatedAt: z.iso.datetime(),
      storeId: z.uuid(),
    })
    .loose(),
});
export type AccountExportResponse = z.infer<typeof accountExportResponseSchema>;

// ---------------------------------------------------------------------------
// Shopify webhook topics and minimized payload contracts
// ---------------------------------------------------------------------------

export const SHOPIFY_CDP_WEBHOOK_TOPICS = [
  'customers/create',
  'customers/update',
  'customers/delete',
  'orders/create',
  'orders/updated',
  'orders/paid',
  'orders/cancelled',
  'orders/fulfilled',
  'refunds/create',
  'customers/data_request',
  'customers/redact',
  'shop/redact',
] as const;
export const shopifyCdpWebhookTopicSchema = z.enum(SHOPIFY_CDP_WEBHOOK_TOPICS);
export type ShopifyCdpWebhookTopic = z.infer<typeof shopifyCdpWebhookTopicSchema>;

/** Catalog freshness topics (product and inventory changes). */
export const SHOPIFY_CATALOG_WEBHOOK_TOPICS = ['products/update', 'inventory_levels/update'] as const;
/** App lifecycle topics (merchant uninstalled the app). */
export const SHOPIFY_APP_WEBHOOK_TOPICS = ['app/uninstalled'] as const;
export const SHOPIFY_WEBHOOK_TOPICS = [
  ...SHOPIFY_CDP_WEBHOOK_TOPICS,
  ...SHOPIFY_CATALOG_WEBHOOK_TOPICS,
  ...SHOPIFY_APP_WEBHOOK_TOPICS,
] as const;
export const shopifyWebhookTopicSchema = z.enum(SHOPIFY_WEBHOOK_TOPICS);
export type ShopifyWebhookTopic = z.infer<typeof shopifyWebhookTopicSchema>;
export const PRIVACY_WEBHOOK_TOPICS: readonly ShopifyWebhookTopic[] = [
  'customers/data_request',
  'customers/redact',
  'shop/redact',
];

const numericIdSchema = z.union([z.number().int().positive().safe(), z.string().regex(/^\d{1,20}$/)]);
const isoLike = z.string().min(10).max(40).refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid timestamp');

/** Shopify order webhook payload: only identity/ordering fields are trusted. */
export const shopifyOrderWebhookPayloadSchema = z.object({
  id: numericIdSchema,
  admin_graphql_api_id: shopifyOrderGidSchema,
  updated_at: isoLike,
  customer: z.object({ id: numericIdSchema }).nullable().optional(),
});
export const shopifyRefundWebhookPayloadSchema = z.object({
  id: numericIdSchema,
  order_id: numericIdSchema,
  created_at: isoLike.optional(),
});
export const shopifyCustomerWebhookPayloadSchema = z.object({
  id: numericIdSchema,
  admin_graphql_api_id: shopifyCustomerGidSchema.optional(),
  updated_at: isoLike.optional(),
});
export const shopifyCustomersDataRequestPayloadSchema = z.object({
  shop_id: numericIdSchema,
  shop_domain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/),
  orders_requested: z.array(numericIdSchema).max(10_000).default([]),
  customer: z.object({ id: numericIdSchema }),
  data_request: z.object({ id: numericIdSchema }),
});
export const shopifyCustomersRedactPayloadSchema = z.object({
  shop_id: numericIdSchema,
  shop_domain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/),
  customer: z.object({ id: numericIdSchema }),
  orders_to_redact: z.array(numericIdSchema).max(10_000).default([]),
});
export const shopifyShopRedactPayloadSchema = z.object({
  shop_id: numericIdSchema,
  shop_domain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/),
});
export const shopifyProductWebhookPayloadSchema = z.object({
  id: numericIdSchema,
  admin_graphql_api_id: z.string().regex(/^gid:\/\/shopify\/Product\/\d{1,20}$/).optional(),
  updated_at: isoLike,
});
export const shopifyInventoryLevelWebhookPayloadSchema = z.object({
  inventory_item_id: numericIdSchema,
  available: z.number().int().optional(),
  updated_at: isoLike.optional(),
});
export const shopifyAppUninstalledPayloadSchema = z.object({
  shop_id: numericIdSchema,
  shop_domain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/),
});

/**
 * Minimized, PII-free projection persisted in the durable inbox. Emails,
 * phones, addresses and names from webhook payloads are never stored.
 */
export const minimizedWebhookPayloadSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('ORDER'),
    orderGid: shopifyOrderGidSchema,
    customerGid: shopifyCustomerGidSchema.nullable(),
    providerUpdatedAt: z.iso.datetime(),
  }),
  z.strictObject({
    kind: z.literal('REFUND'),
    orderGid: shopifyOrderGidSchema,
    refundGid: shopifyRefundGidSchema,
  }),
  z.strictObject({
    kind: z.literal('CUSTOMER'),
    customerGid: shopifyCustomerGidSchema,
    deleted: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal('DATA_REQUEST'),
    customerGid: shopifyCustomerGidSchema,
    providerRequestId: z.string().regex(/^\d{1,20}$/),
    orderGids: z.array(shopifyOrderGidSchema).max(10_000),
  }),
  z.strictObject({
    kind: z.literal('CUSTOMER_REDACT'),
    customerGid: shopifyCustomerGidSchema,
    orderGids: z.array(shopifyOrderGidSchema).max(10_000),
  }),
  z.strictObject({ kind: z.literal('SHOP_REDACT'), shopId: z.string().regex(/^\d{1,20}$/) }),
  z.strictObject({
    kind: z.literal('CATALOG'),
    resource: z.enum(['product', 'inventory_level']),
    productGid: z.string().nullable(),
    inventoryItemGid: z.string().nullable(),
  }),
  z.strictObject({ kind: z.literal('APP_UNINSTALLED'), shopId: z.string().regex(/^\d{1,20}$/) }),
]);
export type MinimizedWebhookPayload = z.infer<typeof minimizedWebhookPayloadSchema>;

/** Validate a parsed webhook body for its topic and minimize it (no PII kept). */
export function minimizeShopifyWebhookPayload(
  topic: ShopifyWebhookTopic,
  body: unknown,
): MinimizedWebhookPayload {
  switch (topic) {
    case 'orders/create':
    case 'orders/updated':
    case 'orders/paid':
    case 'orders/cancelled':
    case 'orders/fulfilled': {
      const p = shopifyOrderWebhookPayloadSchema.parse(body);
      return {
        kind: 'ORDER',
        orderGid: p.admin_graphql_api_id,
        customerGid: p.customer?.id ? toShopifyGid('Customer', p.customer.id) : null,
        providerUpdatedAt: new Date(p.updated_at).toISOString(),
      };
    }
    case 'refunds/create': {
      const p = shopifyRefundWebhookPayloadSchema.parse(body);
      return {
        kind: 'REFUND',
        orderGid: toShopifyGid('Order', p.order_id),
        refundGid: `gid://shopify/Refund/${String(p.id)}`,
      };
    }
    case 'customers/create':
    case 'customers/update':
    case 'customers/delete': {
      const p = shopifyCustomerWebhookPayloadSchema.parse(body);
      return {
        kind: 'CUSTOMER',
        customerGid: p.admin_graphql_api_id ?? toShopifyGid('Customer', p.id),
        deleted: topic === 'customers/delete',
      };
    }
    case 'customers/data_request': {
      const p = shopifyCustomersDataRequestPayloadSchema.parse(body);
      return {
        kind: 'DATA_REQUEST',
        customerGid: toShopifyGid('Customer', p.customer.id),
        providerRequestId: String(p.data_request.id),
        orderGids: p.orders_requested.map((id) => toShopifyGid('Order', id)),
      };
    }
    case 'customers/redact': {
      const p = shopifyCustomersRedactPayloadSchema.parse(body);
      return {
        kind: 'CUSTOMER_REDACT',
        customerGid: toShopifyGid('Customer', p.customer.id),
        orderGids: p.orders_to_redact.map((id) => toShopifyGid('Order', id)),
      };
    }
    case 'shop/redact': {
      const p = shopifyShopRedactPayloadSchema.parse(body);
      return { kind: 'SHOP_REDACT', shopId: String(p.shop_id) };
    }
    case 'products/update': {
      const p = shopifyProductWebhookPayloadSchema.parse(body);
      return {
        kind: 'CATALOG',
        resource: 'product',
        productGid: p.admin_graphql_api_id ?? toShopifyGid('Product', p.id),
        inventoryItemGid: null,
      };
    }
    case 'inventory_levels/update': {
      const p = shopifyInventoryLevelWebhookPayloadSchema.parse(body);
      return {
        kind: 'CATALOG',
        resource: 'inventory_level',
        productGid: null,
        inventoryItemGid: toShopifyGid('InventoryItem', p.inventory_item_id),
      };
    }
    case 'app/uninstalled': {
      const p = shopifyAppUninstalledPayloadSchema.parse(body);
      return { kind: 'APP_UNINSTALLED', shopId: String(p.shop_id) };
    }
  }
}

// ---------------------------------------------------------------------------
// ToolBroker FL09 capability contracts (no authority fields)
// ---------------------------------------------------------------------------

export const brokerGetCustomerContextInputSchema = z.strictObject({});
export const brokerGetCustomerContextOutputSchema = z.strictObject({
  authenticated: z.boolean(),
  personalizationGranted: z.boolean(),
  memory: customerMemorySummarySchema.nullable(),
});

export const brokerProposeMemoryUpdateInputSchema = z.strictObject({
  proposals: z
    .array(
      z.strictObject({
        key: memoryKeySchema,
        value: memoryValueSchema,
        scope: memoryScopeSchema,
        subject: memorySubjectSchema,
        polarity: memoryPolaritySchema,
        provenance: z.enum(['DECLARED', 'OBSERVED', 'INFERRED']),
        confidence: z.number().min(0).max(1),
        /** Message id the proposal is grounded in (verified server-side). */
        sourceMessageId: z.uuid(),
        expiresInDays: z.number().int().min(1).max(180).optional(),
      }),
    )
    .min(1)
    .max(12),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
});
export type BrokerProposeMemoryUpdateInput = z.infer<typeof brokerProposeMemoryUpdateInputSchema>;
export const brokerProposeMemoryUpdateOutputSchema = z.strictObject({
  accepted: z.number().int().nonnegative(),
  rejected: z.array(z.strictObject({ index: z.number().int(), reason: z.string().max(120) })).max(12),
  consolidation: z.enum(['QUEUED', 'NOT_CONFIGURED', 'NOT_APPLICABLE']),
});

export const brokerGetOrderStatusInputSchema = z.strictObject({
  orderRef: shopifyOrderGidSchema.optional(),
  limit: z.number().int().min(1).max(5).default(3),
});
export type BrokerGetOrderStatusInput = z.infer<typeof brokerGetOrderStatusInputSchema>;
export const brokerGetOrderStatusOutputSchema = z.strictObject({
  status: customerIntegrationStatusSchema,
  authenticated: z.boolean(),
  orders: z
    .array(
      z.strictObject({
        orderRef: shopifyOrderGidSchema,
        name: z.string().max(64),
        processedAt: z.iso.datetime(),
        fulfillmentStatus: z.string().max(64),
        cancelled: z.boolean(),
        carrier: z.string().max(120).nullable(),
        trackingNumber: z.string().max(120).nullable(),
        estimatedDeliveryAt: z.iso.datetime().nullable(),
        updatedAt: z.iso.datetime().nullable(),
      }),
    )
    .max(5),
});
export type BrokerGetOrderStatusOutput = z.infer<typeof brokerGetOrderStatusOutputSchema>;
