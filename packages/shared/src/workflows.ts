import { z } from 'zod';

export const HATCHET_PINNED_SDK_VERSION = '1.49.1' as const;

export const IMPLEMENTED_WORKFLOW_NAMES = [
  'vaarg.catalog.sync',
  'vaarg.embeddings.refresh',
  'vaarg.experience.retention_cleanup',
  // FL09 — customer identity, CDP and memory.
  'vaarg.shopify.webhook_reconciliation',
  'vaarg.shopify.order_history_sync',
  'vaarg.memory.consolidation',
  'vaarg.privacy.deletion_propagation',
  // FL09 — WooCommerce
  'vaarg.woocommerce.webhook_reconciliation',
  'vaarg.woocommerce.order_history_sync',
  // FL10 — merchant segmentation and support lifecycle.
  'vaarg.cdp.customer_segmentation',
  'vaarg.support.case_processing',
  // FL11 — agentic marketing preparation and durable dispatch.
  'vaarg.marketing.campaign_preparation',
  'vaarg.marketing.campaign_dispatch',
] as const;
export const implementedWorkflowNameSchema = z.enum(IMPLEMENTED_WORKFLOW_NAMES);
export type ImplementedWorkflowName = z.infer<typeof implementedWorkflowNameSchema>;

export const FUTURE_WORKFLOW_NAMES = [] as const;
export const futureWorkflowNameSchema = z.enum(FUTURE_WORKFLOW_NAMES.length > 0 ? FUTURE_WORKFLOW_NAMES : ['none'] as never);
export type FutureWorkflowName = z.infer<typeof futureWorkflowNameSchema>;

export const ALL_WORKFLOW_NAMES = [
  ...IMPLEMENTED_WORKFLOW_NAMES,
  ...FUTURE_WORKFLOW_NAMES,
] as const;
export const workflowNameSchema = z.enum(ALL_WORKFLOW_NAMES);
export type WorkflowName = z.infer<typeof workflowNameSchema>;

export const WORKFLOW_EXECUTION_STATUSES = [
  'pending_submission',
  'submission_unknown',
  'submitted',
  'running',
  'continuation_required',
  'authorization_expired',
  'completed',
  'failed',
  'cancelled',
  'not_implemented',
] as const;
export const workflowExecutionStatusSchema = z.enum(WORKFLOW_EXECUTION_STATUSES);
export type WorkflowExecutionStatus = z.infer<typeof workflowExecutionStatusSchema>;

const workflowEnvelopeFields = {
  storeId: z.string().uuid(),
  idempotencyKey: z.string().min(1).max(200),
  correlationId: z.string().min(1).max(128),
  concurrencyKey: z.string().min(1).max(200),
};

// ============================================================================
// Implemented Workflow Contracts (Task 8)
// ============================================================================

export const catalogSyncWorkflowInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    country: z.string().length(2),
    language: z.string().min(2).max(10),
    currency: z.string().length(3),
    // Accepted for already queued workflows; provider configuration is resolved at execution.
    shopifyDomain: z.string().min(3).max(255).optional(),
    tokenEnv: z.string().min(1).max(120).optional(),
    delegationTicket: z.string().min(16).max(4_096),
    initiateNewSweep: z.boolean().default(false),
    /** Original catalog generation this run/continuation is bound to. */
    generation: z.string().uuid().optional(),
    maxPages: z.number().int().min(1).max(250).default(50),
    rootIdempotencyKey: z.string().min(1).max(200).optional(),
    continuationIndex: z.number().int().min(0).max(50).default(0),
    maxContinuations: z.number().int().min(0).max(50).default(10),
  })
  .strict();
export type CatalogSyncWorkflowInput = z.input<typeof catalogSyncWorkflowInputSchema>;
export type ParsedCatalogSyncWorkflowInput = z.output<typeof catalogSyncWorkflowInputSchema>;

export const catalogSyncWorkflowOutputSchema = z.object({
  status: z.enum(['COMPLETED', 'CONTINUATION_REQUIRED']),
  pagesProcessed: z.number().int().nonnegative(),
  finalSyncStatus: z.string(),
  completedAt: z.string().datetime().nullable(),
  continuationDispatched: z.boolean().default(false),
  nextExecutionId: z.string().uuid().nullable().default(null),
});
export type CatalogSyncWorkflowOutput = z.infer<typeof catalogSyncWorkflowOutputSchema>;

export const embeddingRefreshWorkflowInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    country: z.string().length(2),
    language: z.string().min(2).max(10),
    batchSize: z.number().int().min(1).max(100).default(32),
    maxDocuments: z.number().int().min(1).max(2_000).default(256),
  })
  .strict();
export type EmbeddingRefreshWorkflowInput = z.infer<typeof embeddingRefreshWorkflowInputSchema>;

export const embeddingRefreshWorkflowOutputSchema = z.object({
  status: z.enum(['COMPLETED', 'NOT_CONFIGURED', 'PARTIAL']),
  processed: z.number().int().nonnegative(),
  skippedUnchanged: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
});
export type EmbeddingRefreshWorkflowOutput = z.infer<typeof embeddingRefreshWorkflowOutputSchema>;

export const retentionCleanupWorkflowInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    asOfIso: z.string().datetime().optional(),
  })
  .strict();
export type RetentionCleanupWorkflowInput = z.infer<typeof retentionCleanupWorkflowInputSchema>;

export const retentionCleanupWorkflowOutputSchema = z.object({
  status: z.literal('COMPLETED'),
  experiencePurged: z.record(z.string(), z.number().int().nonnegative()),
  intelligencePurged: z.record(z.string(), z.number().int().nonnegative()),
  executedAt: z.string().datetime(),
});
export type RetentionCleanupWorkflowOutput = z.infer<typeof retentionCleanupWorkflowOutputSchema>;

// ============================================================================
// Typed Future Durable Workflow Contracts (Task 9 — Unimplemented in FL06)
// ============================================================================

export const shopifyWebhookReconciliationInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    webhookInboxId: z.string().uuid(),
    topic: z.string().min(1).max(120),
    shopifyWebhookId: z.string().min(1).max(200),
  })
  .strict();

export const shopifyWebhookReconciliationOutputSchema = z.object({
  status: z.enum(['PROCESSED', 'DUPLICATE', 'SKIPPED', 'RETRY_SCHEDULED', 'FAILED']),
  inboxStatus: z.string(),
  outcome: z.string().max(120),
});
export type ShopifyWebhookReconciliationOutput = z.infer<typeof shopifyWebhookReconciliationOutputSchema>;

export const orderHistorySyncInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    /** Bounded pages per run; resumes from persisted cursor. */
    maxPages: z.number().int().min(1).max(50).default(10),
    restart: z.boolean().default(false),
    /**
     * FULL = bounded recovery sweep + Admin order-history page sync (operator).
     * RECOVERY = bounded recovery sweep only (worker schedule): due/stranded
     * webhook inbox rows, pending erasures, stranded memory candidates.
     */
    mode: z.enum(['FULL', 'RECOVERY']).default('FULL'),
  })
  .strict();
const recoveryCounterSchema = z.number().int().nonnegative();
export const customerRecoverySummarySchema = z.object({
  leasesDeadLettered: recoveryCounterSchema,
  webhooks: z.object({
    attempted: recoveryCounterSchema,
    processed: recoveryCounterSchema,
    retryScheduled: recoveryCounterSchema,
    deadLettered: recoveryCounterSchema,
    rejected: recoveryCounterSchema,
    skipped: recoveryCounterSchema,
  }),
  erasures: z.object({
    attempted: recoveryCounterSchema,
    completed: recoveryCounterSchema,
    inProgress: recoveryCounterSchema,
    failed: recoveryCounterSchema,
  }),
  memory: z.object({ customers: recoveryCounterSchema, consolidated: recoveryCounterSchema }),
});
export type CustomerRecoverySummary = z.infer<typeof customerRecoverySummarySchema>;
export const orderHistorySyncOutputSchema = z.object({
  status: z.enum(['COMPLETED', 'PARTIAL', 'NOT_CONFIGURED', 'LIMITED_SCOPE', 'FAILED', 'RECOVERY_ONLY']),
  pagesProcessed: z.number().int().nonnegative(),
  ordersProjected: z.number().int().nonnegative(),
  windowDays: z.number().int().positive().nullable(),
  cursor: z.string().nullable(),
  recovery: customerRecoverySummarySchema.optional(),
});
export type OrderHistorySyncOutput = z.infer<typeof orderHistorySyncOutputSchema>;

export const memoryConsolidationInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    customerId: z.string().uuid(),
    sessionId: z.string().uuid().nullable().default(null),
    conversationId: z.string().uuid().nullable().default(null),
    trigger: z
      .enum(['ACCOUNT_DECLARATION', 'AGENT_PROPOSAL', 'ORDER_PROJECTION', 'CORRECTION', 'SCHEDULED'])
      .default('SCHEDULED'),
  })
  .strict();
export const memoryConsolidationOutputSchema = z.object({
  status: z.enum(['COMPLETED', 'SKIPPED_ERASED', 'SKIPPED_NO_CANDIDATES']),
  accepted: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
  memoryVersion: z.number().int().nonnegative(),
});
export type MemoryConsolidationOutput = z.infer<typeof memoryConsolidationOutputSchema>;

/**
 * FL10 segment recomputation: one segment (after create/revise) or a bounded
 * sweep of stale segments (scheduled). Deterministic and idempotent per key.
 */
export const customerSegmentationInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    segmentId: z.string().uuid().nullable().default(null),
    reason: z.enum(['DEFINITION_CHANGED', 'SCHEDULED', 'MANUAL']).default('SCHEDULED'),
    maxSegments: z.number().int().min(1).max(50).default(10),
  })
  .strict();
export const customerSegmentationOutputSchema = z.object({
  status: z.enum(['COMPLETED', 'PARTIAL']),
  evaluated: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
export type CustomerSegmentationOutput = z.infer<typeof customerSegmentationOutputSchema>;

export const campaignPreparationInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    campaignId: z.string().uuid(),
    merchantUserId: z.string().uuid(),
  })
  .strict();

export const campaignPreparationOutputSchema = z.object({
  status: z.enum(['COMPLETED', 'SEGMENT_STALE', 'EMPTY_AUDIENCE', 'NOT_CONFIGURED', 'UNAVAILABLE', 'CONFLICT']),
  revision: z.number().int().positive().nullable().default(null),
  eligible: z.number().int().nonnegative().default(0),
  engine: z.string().max(60).nullable().default(null),
  reason: z.string().max(200).nullable().default(null),
});
export type CampaignPreparationOutput = z.infer<typeof campaignPreparationOutputSchema>;

export const campaignDispatchInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    campaignId: z.string().uuid(),
    approvalSignature: z.string().min(16).max(1_024),
    approvedByMerchantUserId: z.string().uuid(),
    /**
     * DISPATCH: bounded send batches for an approved campaign.
     * RECOVERY: reclaim expired leases / reconcile UNKNOWN outcomes. Recovery
     * re-uses the provider idempotency key within its documented retention and
     * never re-sends without it (no blind retry).
     */
    mode: z.enum(['DISPATCH', 'RECOVERY']).default('DISPATCH'),
    maxRecipientsPerRun: z.number().int().min(1).max(500).default(200),
  })
  .strict();

export const campaignDispatchOutputSchema = z.object({
  status: z.enum(['COMPLETED', 'PARTIAL', 'CONTINUATION_REQUIRED', 'BLOCKED', 'NOTHING_TO_DO', 'MODE_DISABLED']),
  admitted: z.number().int().nonnegative(),
  accepted: z.number().int().nonnegative(),
  suppressed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
  reconciled: z.number().int().nonnegative(),
  blockedReason: z.string().max(120).nullable().default(null),
  remaining: z.number().int().nonnegative().default(0),
});
export type CampaignDispatchOutput = z.infer<typeof campaignDispatchOutputSchema>;

export const privacyDeletionPropagationInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    privacyRequestId: z.string().uuid(),
    subjectCustomerId: z.string().uuid().nullable(),
    subjectSessionId: z.string().uuid().nullable(),
  })
  .strict();



// ============================================================================
// WooCommerce Workflow Contracts (FL09 equivalent)
// ============================================================================

export const wooCommerceWebhookReconciliationInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    webhookInboxId: z.string().uuid(),
  })
  .strict();

export const wooCommerceWebhookReconciliationOutputSchema = z.object({
  status: z.enum(['PROCESSED', 'DUPLICATE', 'SKIPPED', 'RETRY_SCHEDULED', 'FAILED']),
  inboxStatus: z.string(),
  outcome: z.string().max(120),
});
export type WooCommerceWebhookReconciliationOutput = z.infer<typeof wooCommerceWebhookReconciliationOutputSchema>;

export const wooCommerceOrderHistorySyncInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    maxPages: z.number().int().min(1).max(50).default(10),
    restart: z.boolean().default(false),
    mode: z.enum(['FULL', 'RECOVERY']).default('FULL'),
  })
  .strict();
export const wooCommerceOrderHistorySyncOutputSchema = z.object({
  status: z.enum(['COMPLETED', 'PARTIAL', 'NOT_CONFIGURED', 'LIMITED_SCOPE', 'FAILED', 'RECOVERY_ONLY']),
  pagesProcessed: z.number().int().nonnegative(),
  ordersProjected: z.number().int().nonnegative(),
  cursor: z.string().nullable(),
  recovery: customerRecoverySummarySchema.optional(),
});
export type WooCommerceOrderHistorySyncOutput = z.infer<typeof wooCommerceOrderHistorySyncOutputSchema>;

export const privacyDeletionPropagationOutputSchema = z.object({
  status: z.enum(['COMPLETED', 'ALREADY_COMPLETED', 'DENIED']),
  steps: z.record(z.string(), z.number().int().nonnegative()),
});
export type PrivacyDeletionPropagationOutput = z.infer<typeof privacyDeletionPropagationOutputSchema>;

/** FL10 support lifecycle maintenance: auto-close resolved cases, redact expired closed cases. */
export const supportCaseProcessingInputSchema = z
  .object({
    ...workflowEnvelopeFields,
    mode: z.literal('RETENTION').default('RETENTION'),
    maxCases: z.number().int().min(1).max(500).default(200),
  })
  .strict();
export const supportCaseProcessingOutputSchema = z.object({
  autoClosed: z.number().int().nonnegative(),
  redacted: z.number().int().nonnegative(),
});
export type SupportCaseProcessingOutput = z.infer<typeof supportCaseProcessingOutputSchema>;

/** Per-store serialization for CRM recomputation and support maintenance. */
export function buildCrmConcurrencyKey(storeId: string): string {
  return `store:${storeId}:crm`;
}

export interface WorkflowDefinitionMetadata<TInput extends z.ZodTypeAny = z.ZodTypeAny> {
  name: WorkflowName;
  implemented: boolean;
  implementedIn: 'FL06' | 'FL09' | 'FL10' | 'FL11';
  inputSchema: TInput;
  executionTimeout: `${number}s` | `${number}m`;
  scheduleTimeout: `${number}m`;
  retries: number;
  backoffFactor: number;
  backoffMaxSeconds: number;
  nonIdempotentExternalEffects: boolean;
}

export const WORKFLOW_CONTRACT_REGISTRY: Readonly<Record<WorkflowName, WorkflowDefinitionMetadata>> = {
  'vaarg.catalog.sync': {
    name: 'vaarg.catalog.sync',
    implemented: true,
    implementedIn: 'FL06',
    inputSchema: catalogSyncWorkflowInputSchema,
    executionTimeout: '10m',
    scheduleTimeout: '15m',
    retries: 2,
    backoffFactor: 2,
    backoffMaxSeconds: 60,
    nonIdempotentExternalEffects: false,
  },
  'vaarg.embeddings.refresh': {
    name: 'vaarg.embeddings.refresh',
    implemented: true,
    implementedIn: 'FL06',
    inputSchema: embeddingRefreshWorkflowInputSchema,
    executionTimeout: '5m',
    scheduleTimeout: '15m',
    retries: 2,
    backoffFactor: 2,
    backoffMaxSeconds: 45,
    nonIdempotentExternalEffects: false,
  },
  'vaarg.experience.retention_cleanup': {
    name: 'vaarg.experience.retention_cleanup',
    implemented: true,
    implementedIn: 'FL06',
    inputSchema: retentionCleanupWorkflowInputSchema,
    executionTimeout: '3m',
    scheduleTimeout: '15m',
    retries: 2,
    backoffFactor: 2,
    backoffMaxSeconds: 30,
    nonIdempotentExternalEffects: false,
  },
  'vaarg.shopify.webhook_reconciliation': {
    name: 'vaarg.shopify.webhook_reconciliation',
    implemented: true,
    implementedIn: 'FL09',
    inputSchema: shopifyWebhookReconciliationInputSchema,
    executionTimeout: '2m',
    scheduleTimeout: '10m',
    retries: 3,
    backoffFactor: 2,
    backoffMaxSeconds: 60,
    nonIdempotentExternalEffects: false,
  },
  'vaarg.shopify.order_history_sync': {
    name: 'vaarg.shopify.order_history_sync',
    implemented: true,
    implementedIn: 'FL09',
    inputSchema: orderHistorySyncInputSchema,
    executionTimeout: '10m',
    scheduleTimeout: '15m',
    retries: 2,
    backoffFactor: 2,
    backoffMaxSeconds: 60,
    nonIdempotentExternalEffects: false,
  },
  'vaarg.memory.consolidation': {
    name: 'vaarg.memory.consolidation',
    implemented: true,
    implementedIn: 'FL09',
    inputSchema: memoryConsolidationInputSchema,
    executionTimeout: '2m',
    scheduleTimeout: '10m',
    retries: 2,
    backoffFactor: 2,
    backoffMaxSeconds: 30,
    nonIdempotentExternalEffects: false,
  },
  'vaarg.cdp.customer_segmentation': {
    name: 'vaarg.cdp.customer_segmentation',
    implemented: true,
    implementedIn: 'FL10',
    inputSchema: customerSegmentationInputSchema,
    executionTimeout: '5m',
    scheduleTimeout: '15m',
    retries: 2,
    backoffFactor: 2,
    backoffMaxSeconds: 60,
    nonIdempotentExternalEffects: false,
  },
  'vaarg.marketing.campaign_preparation': {
    name: 'vaarg.marketing.campaign_preparation',
    implemented: true,
    implementedIn: 'FL11',
    inputSchema: campaignPreparationInputSchema,
    executionTimeout: '3m',
    scheduleTimeout: '10m',
    retries: 1,
    backoffFactor: 2,
    backoffMaxSeconds: 30,
    nonIdempotentExternalEffects: false,
  },
  'vaarg.marketing.campaign_dispatch': {
    name: 'vaarg.marketing.campaign_dispatch',
    implemented: true,
    implementedIn: 'FL11',
    inputSchema: campaignDispatchInputSchema,
    executionTimeout: '5m',
    scheduleTimeout: '10m',
    retries: 0, // Never blindly retry non-idempotent external customer messaging!
    backoffFactor: 2,
    backoffMaxSeconds: 30,
    nonIdempotentExternalEffects: true,
  },

  'vaarg.woocommerce.webhook_reconciliation': {
    name: 'vaarg.woocommerce.webhook_reconciliation',
    implemented: true,
    implementedIn: 'FL09',
    inputSchema: wooCommerceWebhookReconciliationInputSchema,
    executionTimeout: '2m',
    scheduleTimeout: '10m',
    retries: 3,
    backoffFactor: 2,
    backoffMaxSeconds: 60,
    nonIdempotentExternalEffects: false,
  },
  'vaarg.woocommerce.order_history_sync': {
    name: 'vaarg.woocommerce.order_history_sync',
    implemented: true,
    implementedIn: 'FL09',
    inputSchema: wooCommerceOrderHistorySyncInputSchema,
    executionTimeout: '10m',
    scheduleTimeout: '15m',
    retries: 2,
    backoffFactor: 2,
    backoffMaxSeconds: 60,
    nonIdempotentExternalEffects: false,
  },

  'vaarg.privacy.deletion_propagation': {
    name: 'vaarg.privacy.deletion_propagation',
    implemented: true,
    implementedIn: 'FL09',
    inputSchema: privacyDeletionPropagationInputSchema,
    executionTimeout: '5m',
    scheduleTimeout: '15m',
    retries: 3,
    backoffFactor: 2,
    backoffMaxSeconds: 60,
    nonIdempotentExternalEffects: false,
  },
  'vaarg.support.case_processing': {
    name: 'vaarg.support.case_processing',
    implemented: true,
    implementedIn: 'FL10',
    inputSchema: supportCaseProcessingInputSchema,
    executionTimeout: '2m',
    scheduleTimeout: '10m',
    retries: 2,
    backoffFactor: 2,
    backoffMaxSeconds: 30,
    nonIdempotentExternalEffects: false,
  },
};

export function buildStoreMarketConcurrencyKey(
  storeId: string,
  country: string,
  language: string,
): string {
  return `store:${storeId}:market:${country.toUpperCase()}:${language.toUpperCase()}`;
}

export function buildStoreConcurrencyKey(storeId: string): string {
  return `store:${storeId}`;
}

/** Per-customer serialization (memory/privacy); never crosses stores. */
export function buildCustomerConcurrencyKey(storeId: string, customerId: string): string {
  return `store:${storeId}:customer:${customerId}`;
}

export interface WorkflowExecutionRecord {
  executionId: string;
  storeId: string;
  workflowName: WorkflowName;
  idempotencyKey: string;
  correlationId: string;
  concurrencyKey: string | null;
  hatchetWorkflowRunId: string | null;
  outboxEventId: string | null;
  status: WorkflowExecutionStatus;
  payloadHash: string;
  resultSummary?: Record<string, unknown> | null;
  attempts: number;
  lastError: string | null;
  submittedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export const operatorCatalogSyncRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(200),
    initiateNewSweep: z.boolean().default(false),
    maxPages: z.number().int().min(1).max(250).default(50),
  })
  .strict();
export type OperatorCatalogSyncRequest = z.infer<typeof operatorCatalogSyncRequestSchema>;

/** Merchant-operator order-history sync request (owner/marketing; never public). */
export const operatorOrderHistorySyncRequestSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(160).regex(/^[A-Za-z0-9:._-]+$/),
    maxPages: z.number().int().min(1).max(50).default(10),
    restart: z.boolean().default(false),
  })
  .strict();
export type OperatorOrderHistorySyncRequest = z.infer<typeof operatorOrderHistorySyncRequestSchema>;

/** Shared per-store concurrency key for order-history sync and recovery runs. */
export function buildCustomerSyncConcurrencyKey(storeId: string): string {
  return `store:${storeId}:customer-sync`;
}

export interface WorkflowOrchestrationPort {
  readiness(): { status: 'READY' | 'NOT_CONFIGURED' | 'NOT_READY'; detail: string };
  submitWorkflow<TName extends WorkflowName>(
    workflowName: TName,
    input: z.input<(typeof WORKFLOW_CONTRACT_REGISTRY)[TName]['inputSchema']>,
    options?: { outboxEventId?: string },
  ): Promise<WorkflowExecutionRecord>;
  getWorkflowExecution(storeId: string, executionId: string): Promise<WorkflowExecutionRecord | null>;
  cancelWorkflowExecution(storeId: string, executionId: string): Promise<WorkflowExecutionRecord>;
}
