import { createHash } from 'node:crypto';
import {
  ConcurrencyLimitStrategy,
  CreateTaskWorkflow,
  NonRetryableError,
  Priority,
  type Context,
  type HatchetClient,
  type JsonObject,
  type Worker,
} from '@hatchet-dev/typescript-sdk';
import type { Pool } from 'pg';
import {
  WORKFLOW_CONTRACT_REGISTRY,
  campaignDispatchInputSchema,
  campaignPreparationInputSchema,
  catalogSyncWorkflowInputSchema,
  catalogSyncWorkflowOutputSchema,
  embeddingRefreshWorkflowInputSchema,
  embeddingRefreshWorkflowOutputSchema,
  retentionCleanupWorkflowInputSchema,
  retentionCleanupWorkflowOutputSchema,
  shopifyWebhookReconciliationInputSchema,
  shopifyWebhookReconciliationOutputSchema,
  orderHistorySyncInputSchema,
  orderHistorySyncOutputSchema,
  memoryConsolidationInputSchema,
  customerSegmentationInputSchema,
  customerSegmentationOutputSchema,
  supportCaseProcessingInputSchema,
  supportCaseProcessingOutputSchema,
  type CustomerSegmentationOutput,
  type SupportCaseProcessingOutput,
  memoryConsolidationOutputSchema,
  privacyDeletionPropagationInputSchema,
  privacyDeletionPropagationOutputSchema,
  uuidParamSchema,
  type MemoryConsolidationOutput,
  type OrderHistorySyncOutput,
  type PrivacyDeletionPropagationOutput,
  type ShopifyWebhookReconciliationOutput,
  type CatalogSyncWorkflowInput,
  type CatalogSyncWorkflowOutput,
  type EmbeddingRefreshWorkflowInput,
  type EmbeddingRefreshWorkflowOutput,
  type ImplementedWorkflowName,
  type RetentionCleanupWorkflowInput,
  type RetentionCleanupWorkflowOutput,
  type WorkflowOrchestrationPort,
} from '@vaarg/shared';
import { runCampaignDispatchWorkflowHandler, runCampaignPreparationWorkflowHandler, type MarketingWorkflowTaskExecutionContext } from './marketing-workflows.js';
import {
  createDb,
  createGeminiEmbeddingPort,
  executeCatalogStep,
  getCatalogGeneration,
  loadGeminiEmbeddingConfig,
  markWorkflowLifecycleStatus,
  markWorkflowSubmittedRecord,
  purgeExpiredExperience,
  purgeExpiredIntelligenceData,
  resolveMerchantSessionId,
  resolveStorefront,
  runEmbeddingJob,
  settleAbandonedProviderCalls,
  verifyCatalogDelegation,
  withStoreContext,
  consolidateCustomerMemory,
  recomputeSegments,
  applySupportRetention,
  createShopifyAdminReadPort,
  CustomerMemoryCache,
  executeErasureRequest,
  processWebhookInboxEvent,
  runCustomerRecoverySweep,
  PrivacyError,
  resolveAdminConfig,
  resolveDynamicAdminConfig,
  loadCommerceCredentialVault,
  readFreshShopifyAdminCredentials,
  resolveStoreBinding,
  resolveStorefrontBindingForHost,
  syncOrderHistory,
  type ExperienceCacheClient,
  type OidcFetcher,
  type RateLimitClient,
  type ShopifyAdminReadPort,
  type StorefrontBinding,
} from '@vaarg/persistence';
import { processWooCommerceWebhookEvent, syncWooCommerceOrders, createWooCommerceAdminRead, resolveWooCommerceAdminConfig } from '@vaarg/persistence';

export interface HatchetWorkflowRuntimeDeps {
  pool: Pool;
  env: NodeJS.ProcessEnv;
  bindings: StorefrontBinding[];
  delegationSecret: string | undefined;
  rateClient: RateLimitClient | undefined;
  authorizeMerchant?: (
    binding: StorefrontBinding,
    merchantUserId: string,
    sessionId: string,
  ) => Promise<{ storeId: string; role: string } | null>;
  executeCatalogPage?: (
    binding: StorefrontBinding,
    action: 'start' | 'step',
    signal: AbortSignal | undefined,
    expectedGeneration?: string,
    jobId?: string,
  ) => Promise<{ status: string; completedAt: Date | null; generation?: string }>;
  workflowOrchestration?: WorkflowOrchestrationPort;
  /**
   * FL09: bounded active-context cache (Valkey, same key prefix as the API).
   * Used only for invalidation of customer memory / experience entries.
   */
  cacheClient?: ExperienceCacheClient;
  /** FL09 test seam: synthetic Shopify transport for the Admin read adapter. */
  shopifyFetcher?: OidcFetcher;
  /** Override for reading the current catalog generation (test seam). */
  readCatalogGeneration?: (
    pool: Pool,
    raw: { storeId: string; country: string; language: string },
  ) => Promise<string | null>;
}

export interface WorkflowTaskExecutionContext {
  workflowRunId?: string;
  signal?: AbortSignal;
  cancelled?: () => boolean;
}

async function bindTaskExecution<T extends { storeId: string }>(
  pool: Pool, workflowName: ImplementedWorkflowName, input: T, ctx?: Context<T>,
): Promise<WorkflowTaskExecutionContext> {
  if (!ctx) return {};
  const workflowRunId = ctx.workflowRunId();
  const executionId = uuidParamSchema.safeParse(ctx.additionalMetadata().vaargExecutionId);
  if (!executionId.success) throw new NonRetryableError('WORKFLOW_EXECUTION_ID_MISSING');
  // A worker can receive the task before the SDK acknowledges submission.
  const bound = await markWorkflowSubmittedRecord(pool, {
    storeId: input.storeId,
    executionId: executionId.data,
    hatchetWorkflowRunId: workflowRunId,
    observedInput: { workflowName, payload: input },
  }).catch((error: unknown) => {
    if (error instanceof Error && error.message === 'WORKFLOW_RUN_BINDING_MISMATCH') {
      throw new NonRetryableError(error.message);
    }
    throw error;
  });
  if (bound.status === 'cancelled') throw new NonRetryableError('WORKFLOW_CANCELLED');
  return { workflowRunId, signal: ctx.abortController.signal, cancelled: () => ctx.cancelled };
}

async function persistLifecycle(pool: Pool, params: Parameters<typeof markWorkflowLifecycleStatus>[1]) {
  const updated = await markWorkflowLifecycleStatus(pool, params);
  if (!updated) throw new Error('WORKFLOW_LIFECYCLE_RECORD_MISSING');
}

function catalogPageJobId(storeId: string, key: string, page: number): string {
  const hex = createHash('sha256').update(JSON.stringify([storeId, key, page])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function runCatalogSyncWorkflowHandler(
  deps: HatchetWorkflowRuntimeDeps,
  rawInput: CatalogSyncWorkflowInput,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<CatalogSyncWorkflowOutput> {
  const parsed = catalogSyncWorkflowInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new NonRetryableError(
      `INVALID_CATALOG_SYNC_INPUT: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  const input = parsed.data;

  if (!deps.delegationSecret || deps.delegationSecret.length < 32) {
    throw new NonRetryableError('CATALOG_JOB_SIGNING_SECRET is not configured');
  }
  if (!deps.rateClient && !deps.executeCatalogPage) {
    throw new NonRetryableError('Valkey rate limiter is not configured for catalog sync');
  }

  // Revalidate signed operator delegation + live merchant role in PostgreSQL
  let claims;
  try {
    claims = verifyCatalogDelegation(input.delegationTicket, deps.delegationSecret, { allowExpired: true });
  } catch {
    throw new NonRetryableError('UNAUTHORIZED: Invalid or expired catalog delegation ticket');
  }

  const binding =
    resolveStorefront(deps.bindings, claims.host) ??
    (await resolveStorefrontBindingForHost(deps.pool, claims.host, deps.bindings));
  if (
    !binding ||
    binding.storeId !== input.storeId ||
    binding.storeId !== claims.storeId ||
    binding.country !== input.country ||
    binding.language !== input.language
  ) {
    throw new NonRetryableError('UNAUTHORIZED: Storefront binding mismatch');
  }

  const rootKey = input.rootIdempotencyKey ?? input.idempotencyKey.replace(/:cont:\d+$/, '');
  if (claims.expiresAt <= Date.now()) {
    const output = catalogSyncWorkflowOutputSchema.parse({
      status: 'CONTINUATION_REQUIRED', pagesProcessed: 0, finalSyncStatus: 'authorization_expired',
      completedAt: null, continuationDispatched: false, nextExecutionId: null,
    });
    if (execCtx.workflowRunId) {
      await persistLifecycle(deps.pool, {
        storeId: input.storeId, hatchetWorkflowRunId: execCtx.workflowRunId,
        status: 'authorization_expired', resultSummary: output,
      });
      if (input.continuationIndex > 0) await persistLifecycle(deps.pool, {
        storeId: input.storeId, catalogRoot: { idempotencyKey: rootKey, correlationId: input.correlationId },
        status: 'authorization_expired', resultSummary: output,
      });
    }
    return output;
  }

  const authorize =
    deps.authorizeMerchant ??
    (async (b, merchantUserId, sessionId) => {
      const identity = await withStoreContext(createDb(deps.pool), b.storeId, (tx) =>
        resolveMerchantSessionId(tx, b.storeId, sessionId),
      );
      return identity?.merchantUserId === merchantUserId ? identity : null;
    });

  const merchantIdentity = await authorize(binding, claims.merchantUserId, claims.sessionId);
  if (
    !merchantIdentity ||
    merchantIdentity.storeId !== binding.storeId ||
    !['owner', 'marketing'].includes(merchantIdentity.role)
  ) {
    throw new NonRetryableError('UNAUTHORIZED: Merchant session revoked or lacks permission');
  }

  if (execCtx.workflowRunId) {
    await persistLifecycle(deps.pool, {
      storeId: input.storeId,
      hatchetWorkflowRunId: execCtx.workflowRunId,
      status: 'running',
    });
  }

  const runPage =
    deps.executeCatalogPage ??
    ((b: StorefrontBinding, action: 'start' | 'step', sig: AbortSignal | undefined,
      expectedGeneration?: string, jobId?: string) =>
      executeCatalogStep(deps.pool, deps.rateClient!, b, deps.env, action, sig, jobId, expectedGeneration));

  if (input.initiateNewSweep && input.generation) {
    throw new NonRetryableError('CATALOG_GENERATION_MISMATCH: A continuation cannot start a sweep');
  }
  const start = input.initiateNewSweep
    ? await runPage(binding, 'start', execCtx.signal, undefined, claims.jobId)
    : null;
  const readGeneration = deps.readCatalogGeneration ?? getCatalogGeneration;
  const observed = start?.generation ?? (deps.executeCatalogPage && !deps.readCatalogGeneration
    ? input.generation ?? undefined
    : await readGeneration(deps.pool, input));
  if (input.generation && observed !== input.generation) {
    throw new NonRetryableError('CATALOG_GENERATION_MISMATCH: Continuation generation superseded');
  }
  const boundGeneration = input.generation ?? observed ?? (
    !deps.executeCatalogPage && input.continuationIndex === 0
      ? (await runPage(binding, 'start', execCtx.signal, undefined, claims.jobId)).generation
      : undefined
  );
  if (!boundGeneration && !deps.executeCatalogPage) {
    throw new NonRetryableError('CATALOG_GENERATION_MISSING: A catalog sweep must be started first');
  }

  let pagesProcessed = 0;
  let finalSyncStatus = 'in_progress';
  let completedAt: Date | null = null;

  while (pagesProcessed < input.maxPages) {
    if (execCtx.cancelled?.() || execCtx.signal?.aborted) {
      throw new Error('CANCELLED: Catalog sync workflow cancelled');
    }

    if (claims.expiresAt <= Date.now()) {
      finalSyncStatus = 'authorization_expired';
      break;
    }
    const stepResult = await runPage(binding, 'step', execCtx.signal, boundGeneration,
      catalogPageJobId(input.storeId, input.idempotencyKey, pagesProcessed)).catch((error: unknown) => {
      if (error instanceof Error && error.message === 'CATALOG_GENERATION_MISMATCH') {
        throw new NonRetryableError(error.message);
      }
      throw error;
    });
    pagesProcessed += 1;
    finalSyncStatus = stepResult.status;
    completedAt = stepResult.completedAt;

    if (stepResult.status === 'complete') {
      break;
    }
  }

  let continuationDispatched = false;
  let nextExecutionId: string | null = null;

  // Explicit authorization-expiry handling: an expired delegation ticket
  // cannot authorize another continuation. Surface it instead of silently
  // stopping with an ambiguous in_progress status.
  const authorizationExpired = claims.expiresAt <= Date.now() + 30_000;
  if (
    finalSyncStatus !== 'complete' &&
    deps.workflowOrchestration &&
    input.continuationIndex < input.maxContinuations &&
    !authorizationExpired
  ) {
    const nextIndex = input.continuationIndex + 1;
    const suffix = `:cont:${nextIndex}`;
    const nextIdempotencyKey = `${rootKey.slice(0, 200 - suffix.length)}${suffix}`;
    const nextExec = await deps.workflowOrchestration.submitWorkflow('vaarg.catalog.sync', {
      storeId: input.storeId,
      country: input.country,
      language: input.language,
      currency: input.currency,
      delegationTicket: input.delegationTicket,
      idempotencyKey: nextIdempotencyKey,
      correlationId: input.correlationId,
      concurrencyKey: input.concurrencyKey,
      initiateNewSweep: false,
      // Bind the continuation to the original generation.
      generation: boundGeneration ?? undefined,
      maxPages: input.maxPages,
      continuationIndex: nextIndex,
      rootIdempotencyKey: rootKey,
      maxContinuations: input.maxContinuations,
    });
    continuationDispatched = true;
    nextExecutionId = nextExec.executionId;
  } else if (finalSyncStatus !== 'complete' && authorizationExpired) {
    // Preserve the root completion state: the run stopped because the
    // authorization expired, not because the sync completed.
    finalSyncStatus = 'authorization_expired';
  }

  const output = catalogSyncWorkflowOutputSchema.parse({
    status: finalSyncStatus === 'complete' ? 'COMPLETED' : 'CONTINUATION_REQUIRED',
    pagesProcessed,
    finalSyncStatus,
    completedAt: completedAt ? completedAt.toISOString() : null,
    continuationDispatched,
    nextExecutionId,
  });

  // Preserve the root workflow completion state: a run that stopped because
  // its authorization expired is recorded explicitly, never as a false
  // completion or a silent in_progress.
  const rootLifecycleStatus =
    finalSyncStatus === 'complete'
      ? 'completed'
      : finalSyncStatus === 'authorization_expired'
        ? 'authorization_expired'
        : continuationDispatched
          ? 'continuation_required'
          : 'continuation_required';

  if (execCtx.workflowRunId) {
    await persistLifecycle(deps.pool, {
      storeId: input.storeId,
      hatchetWorkflowRunId: execCtx.workflowRunId,
      status: rootLifecycleStatus,
      resultSummary: output as unknown as Record<string, unknown>,
    });
  }

  if (execCtx.workflowRunId && input.continuationIndex > 0 &&
      (rootLifecycleStatus === 'completed' || rootLifecycleStatus === 'authorization_expired')) {
    await persistLifecycle(deps.pool, {
      storeId: input.storeId, catalogRoot: { idempotencyKey: rootKey, correlationId: input.correlationId },
      status: rootLifecycleStatus, resultSummary: output as unknown as Record<string, unknown>,
    });
  }

  return output;
}

export async function runEmbeddingRefreshWorkflowHandler(
  deps: Pick<HatchetWorkflowRuntimeDeps, 'pool' | 'env'>,
  rawInput: EmbeddingRefreshWorkflowInput,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<EmbeddingRefreshWorkflowOutput> {
  const parsed = embeddingRefreshWorkflowInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new NonRetryableError(
      `INVALID_EMBEDDING_REFRESH_INPUT: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  const input = parsed.data;

  if (execCtx.workflowRunId) {
    await persistLifecycle(deps.pool, {
      storeId: input.storeId,
      hatchetWorkflowRunId: execCtx.workflowRunId,
      status: 'running',
    });
  }

  const geminiConfig = loadGeminiEmbeddingConfig(deps.env);
  const embeddingPort = createGeminiEmbeddingPort(geminiConfig, { pool: deps.pool });

  const result = await runEmbeddingJob(
    deps.pool,
    embeddingPort,
    {
      storeId: input.storeId,
      country: input.country,
      language: input.language,
    },
    {
      admissionPurpose: 'background_reindex',
      batchSize: input.batchSize,
      maxDocuments: input.maxDocuments,
      ...(execCtx.signal ? { signal: execCtx.signal } : {}),
    },
  );

  const output = embeddingRefreshWorkflowOutputSchema.parse({
    status: result.status,
    processed: result.processed,
    skippedUnchanged: result.skipped,
    failed: result.stale,
    remaining: result.remaining,
  });

  if (execCtx.workflowRunId) {
    await persistLifecycle(deps.pool, {
      storeId: input.storeId,
      hatchetWorkflowRunId: execCtx.workflowRunId,
      status: 'completed',
      resultSummary: output as unknown as Record<string, unknown>,
    });
  }

  return output;
}

export async function runRetentionCleanupWorkflowHandler(
  deps: Pick<HatchetWorkflowRuntimeDeps, 'pool'>,
  rawInput: RetentionCleanupWorkflowInput,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<RetentionCleanupWorkflowOutput> {
  const parsed = retentionCleanupWorkflowInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new NonRetryableError(
      `INVALID_RETENTION_CLEANUP_INPUT: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  const input = parsed.data;
  const asOf = input.asOfIso ? new Date(input.asOfIso) : new Date();

  if (execCtx.workflowRunId) {
    await persistLifecycle(deps.pool, {
      storeId: input.storeId,
      hatchetWorkflowRunId: execCtx.workflowRunId,
      status: 'running',
    });
  }

  const [experienceDeletedCount, intelligencePurged] = await Promise.all([
    purgeExpiredExperience(deps.pool, input.storeId),
    purgeExpiredIntelligenceData(deps.pool, input.storeId, asOf),
    settleAbandonedProviderCalls(deps.pool, input.storeId),
  ]);

  const output = retentionCleanupWorkflowOutputSchema.parse({
    status: 'COMPLETED',
    experiencePurged: { total: experienceDeletedCount },
    intelligencePurged,
    executedAt: asOf.toISOString(),
  });

  if (execCtx.workflowRunId) {
    await persistLifecycle(deps.pool, {
      storeId: input.storeId,
      hatchetWorkflowRunId: execCtx.workflowRunId,
      status: 'completed',
      resultSummary: output as unknown as Record<string, unknown>,
    });
  }

  return output;
}

// ============================================================================
// FL09 — customer identity, CDP, memory and privacy handlers
// ============================================================================

type FL09Deps = Pick<HatchetWorkflowRuntimeDeps, 'pool' | 'env' | 'bindings' | 'cacheClient' | 'shopifyFetcher' | 'rateClient'>;

interface InputSchema<T> {
  parse(input: unknown): T;
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: { message: string }[] } };
}

function parseOrNonRetryable<T>(schema: InputSchema<T>, raw: unknown, label: string): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new NonRetryableError(`${label}: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }
  return parsed.data;
}

async function withLifecycle<T>(
  pool: Pool,
  storeId: string,
  execCtx: WorkflowTaskExecutionContext,
  run: () => Promise<T>,
): Promise<T> {
  if (execCtx.workflowRunId) {
    await persistLifecycle(pool, { storeId, hatchetWorkflowRunId: execCtx.workflowRunId, status: 'running' });
  }
  const output = await run();
  if (execCtx.workflowRunId) {
    await persistLifecycle(pool, {
      storeId,
      hatchetWorkflowRunId: execCtx.workflowRunId,
      status: 'completed',
      resultSummary: output as unknown as Record<string, unknown>,
    });
  }
  return output;
}

/**
 * Least-privilege Admin read port for the store, or null when not configured
 * (honest degradation). Operator bindings come first; a merchant-managed store
 * uses its own vault credential, refreshed when it is about to expire.
 */
async function adminPortFor(deps: FL09Deps, storeId: string): Promise<ShopifyAdminReadPort | null> {
  const binding = deps.bindings.find((b) => b.storeId === storeId);
  const config = resolveAdminConfig(binding, deps.env);
  if (config.status === 'READY') return createShopifyAdminReadPort(config, deps.shopifyFetcher ?? fetch);
  const vault = loadCommerceCredentialVault(deps.env);
  if (!vault) return null;
  const credentials = await readFreshShopifyAdminCredentials({
    pool: deps.pool,
    vault,
    storeId,
    env: deps.env,
    ...(deps.shopifyFetcher ? { deps: { fetcher: deps.shopifyFetcher } } : {}),
  });
  if (!credentials) return null;
  const dynamic = resolveDynamicAdminConfig({
    storeId,
    shopifyDomain: credentials.domain,
    accessToken: credentials.accessToken,
    grantedScopes: credentials.scopes,
    readAllOrdersApproved: deps.env.SHOPIFY_READ_ALL_ORDERS_APPROVED === 'true',
  });
  return dynamic.status === 'READY' ? createShopifyAdminReadPort(dynamic, deps.shopifyFetcher ?? fetch) : null;
}

/**
 * Bounded catalog refresh after a product or inventory webhook. The sweep is
 * resumable: a failure or an exhausted page budget leaves the checkpoint in
 * place for the next event or the merchant's own synchronization.
 */
async function refreshCatalogAfterWebhook(deps: FL09Deps, storeId: string): Promise<void> {
  if (!deps.rateClient) return;
  const binding = await resolveStoreBinding(deps.pool, storeId, deps.bindings);
  if (!binding) return;
  try {
    await executeCatalogStep(deps.pool, deps.rateClient, binding, deps.env, 'start');
    for (let page = 0; page < 5; page++) {
      const result = await executeCatalogStep(deps.pool, deps.rateClient, binding, deps.env, 'step');
      if (result.status === 'complete') break;
    }
  } catch {
    // The checkpoint stays resumable; the next event continues the sweep.
  }
}

function erasureCaches(deps: FL09Deps) {
  return { client: deps.cacheClient ?? null };
}

export async function runWebhookReconciliationWorkflowHandler(
  deps: FL09Deps,
  rawInput: unknown,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<ShopifyWebhookReconciliationOutput> {
  const input = parseOrNonRetryable(shopifyWebhookReconciliationInputSchema, rawInput, 'INVALID_WEBHOOK_RECONCILIATION_INPUT');
  return withLifecycle(deps.pool, input.storeId, execCtx, async () => {
    const result = await processWebhookInboxEvent(deps.pool, input.storeId, input.webhookInboxId, {
      admin: await adminPortFor(deps, input.storeId),
      caches: erasureCaches(deps),
    });
    if (result.outcome === 'CATALOG_SYNC_REQUESTED') {
      await refreshCatalogAfterWebhook(deps, input.storeId);
    }
    const status: ShopifyWebhookReconciliationOutput['status'] =
      result.status === 'PROCESSED' ? 'PROCESSED'
      : result.status === 'ALREADY_DONE' ? 'DUPLICATE'
      : result.status === 'NOT_DUE' ? 'SKIPPED'
      : result.status === 'RETRY_SCHEDULED' ? 'RETRY_SCHEDULED'
      : result.status === 'LEASE_LOST' ? 'SKIPPED'
      : 'FAILED';
    // RETRY_SCHEDULED is durable in the inbox (next_attempt_at); the worker's
    // scheduled order_history_sync RECOVERY run re-drives due events (see
    // customer-recovery-scheduler), so Hatchet does not spin. LEASE_LOST means
    // another run holds the row (fenced; its result is authoritative).
    return shopifyWebhookReconciliationOutputSchema.parse({
      status,
      inboxStatus: result.status,
      outcome: (result.outcome ?? 'NONE').slice(0, 120),
    });
  });
}



export interface WooCommerceWebhookReconciliationInput {
  storeId: string;
  webhookInboxId: string;
  idempotencyKey: string;
  correlationId: string;
  concurrencyKey: string;
}

const wooCommerceWebhookReconciliationInputSchema: InputSchema<WooCommerceWebhookReconciliationInput> = {
  parse: (input: unknown) => input as WooCommerceWebhookReconciliationInput,
  safeParse: (input: unknown) => ({ success: true, data: input as WooCommerceWebhookReconciliationInput }),
};

export interface WooCommerceWebhookReconciliationOutput {
  status: 'PROCESSED' | 'DUPLICATE' | 'SKIPPED' | 'RETRY_SCHEDULED' | 'FAILED';
  inboxStatus: string;
  outcome: string;
}

const wooCommerceWebhookReconciliationOutputSchema: InputSchema<WooCommerceWebhookReconciliationOutput> = {
  parse: (input: unknown) => input as WooCommerceWebhookReconciliationOutput,
  safeParse: (input: unknown) => ({ success: true, data: input as WooCommerceWebhookReconciliationOutput }),
};

export async function runWooCommerceWebhookReconciliationWorkflowHandler(
  deps: FL09Deps,
  rawInput: unknown,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<WooCommerceWebhookReconciliationOutput> {
  const input = parseOrNonRetryable(wooCommerceWebhookReconciliationInputSchema, rawInput, 'INVALID_WOOCOMMERCE_WEBHOOK_RECONCILIATION_INPUT');
  return withLifecycle(deps.pool, input.storeId, execCtx, async () => {
    const credentials = resolveWooCommerceAdminConfig(deps.bindings, input.storeId, deps.env);
    const admin = credentials?.status === 'READY' ? createWooCommerceAdminRead(credentials.credentials) : null;
    const result = await processWooCommerceWebhookEvent(deps.pool, input.storeId, input.webhookInboxId, { admin });
    const status: WooCommerceWebhookReconciliationOutput['status'] =
      result.status === 'PROCESSED' ? 'PROCESSED'
      : result.status === 'ALREADY_DONE' ? 'DUPLICATE'
      : result.status === 'NOT_DUE' ? 'SKIPPED'
      : result.status === 'RETRY_SCHEDULED' ? 'RETRY_SCHEDULED'
      : 'FAILED';
    return wooCommerceWebhookReconciliationOutputSchema.parse({
      status,
      inboxStatus: result.status,
      outcome: (result.outcome ?? 'NONE').slice(0, 120),
    });
  });
}

export interface WooCommerceOrderHistorySyncInput {
  storeId: string;
  idempotencyKey: string;
  correlationId: string;
  maxPages?: number;
  restart?: boolean;
}

const wooCommerceOrderHistorySyncInputSchema: InputSchema<WooCommerceOrderHistorySyncInput> = {
  parse: (input: unknown) => input as WooCommerceOrderHistorySyncInput,
  safeParse: (input: unknown) => ({ success: true, data: input as WooCommerceOrderHistorySyncInput }),
};

export interface WooCommerceOrderHistorySyncOutput {
  status: 'COMPLETED' | 'PARTIAL' | 'RECOVERY_ONLY';
  pagesProcessed: number;
  ordersProjected: number;
  cursor: string | null;
  recovery: { processed: number; deadLettered: number; pendingErasures: number; memoryCandidates: number };
}

const wooCommerceOrderHistorySyncOutputSchema: InputSchema<WooCommerceOrderHistorySyncOutput> = {
  parse: (input: unknown) => input as WooCommerceOrderHistorySyncOutput,
  safeParse: (input: unknown) => ({ success: true, data: input as WooCommerceOrderHistorySyncOutput }),
};

export async function runWooCommerceOrderHistorySyncWorkflowHandler(
  deps: FL09Deps,
  rawInput: unknown,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<WooCommerceOrderHistorySyncOutput> {
  const input = parseOrNonRetryable(wooCommerceOrderHistorySyncInputSchema, rawInput, 'INVALID_WOOCOMMERCE_ORDER_HISTORY_SYNC_INPUT');
  return withLifecycle(deps.pool, input.storeId, execCtx, async () => {
    const credentials = resolveWooCommerceAdminConfig(deps.bindings, input.storeId, deps.env);
    const admin = credentials?.status === 'READY' ? createWooCommerceAdminRead(credentials.credentials) : null;
    const recovery = await runCustomerRecoverySweep(deps.pool, input.storeId, input.idempotencyKey, {
      admin: null, // WooCommerce uses different admin
      cacheClient: deps.cacheClient ?? null,
      bindings: deps.bindings,
      ...(execCtx.cancelled ? { cancelled: execCtx.cancelled } : {}),
    });
    if (input.maxPages === 0) {
      return wooCommerceOrderHistorySyncOutputSchema.parse({
        status: 'RECOVERY_ONLY', pagesProcessed: 0, ordersProjected: 0, cursor: null, recovery,
      });
    }
    const result = await syncWooCommerceOrders(
      deps.pool,
      input.storeId,
      { admin },
      {
        ...(input.maxPages === undefined ? {} : { maxPages: input.maxPages }),
        ...(input.restart === undefined ? {} : { restart: input.restart }),
      },
    );
    return wooCommerceOrderHistorySyncOutputSchema.parse({ ...result, recovery });
  });
}

export async function runOrderHistorySyncWorkflowHandler(
  deps: FL09Deps,
  rawInput: unknown,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<OrderHistorySyncOutput> {
  const input = parseOrNonRetryable(orderHistorySyncInputSchema, rawInput, 'INVALID_ORDER_HISTORY_SYNC_INPUT');
  return withLifecycle(deps.pool, input.storeId, execCtx, async () => {
    const admin = await adminPortFor(deps, input.storeId);
    // Bounded recovery first: due/stranded inbox rows (lease-fenced), pending
    // erasures and stranded memory candidates. Provider reads only.
    const recovery = await runCustomerRecoverySweep(deps.pool, input.storeId, input.idempotencyKey, {
      admin,
      cacheClient: deps.cacheClient ?? null,
      bindings: deps.bindings,
      ...(execCtx.cancelled ? { cancelled: execCtx.cancelled } : {}),
    });
    if (input.mode === 'RECOVERY') {
      return orderHistorySyncOutputSchema.parse({
        status: 'RECOVERY_ONLY', pagesProcessed: 0, ordersProjected: 0, windowDays: null, cursor: null, recovery,
      });
    }
    const result = await syncOrderHistory(deps.pool, admin, input.storeId, { maxPages: input.maxPages, restart: input.restart });
    return orderHistorySyncOutputSchema.parse({ ...result, recovery });
  });
}

export async function runMemoryConsolidationWorkflowHandler(
  deps: FL09Deps,
  rawInput: unknown,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<MemoryConsolidationOutput> {
  const input = parseOrNonRetryable(memoryConsolidationInputSchema, rawInput, 'INVALID_MEMORY_CONSOLIDATION_INPUT');
  return withLifecycle(deps.pool, input.storeId, execCtx, async () => {
    // Receipt key = workflow idempotency key: Hatchet retries/replays reuse the durable receipt.
    const result = await consolidateCustomerMemory(deps.pool, input.storeId, input.customerId, `workflow:${input.idempotencyKey}`, {
      cache: deps.cacheClient ? new CustomerMemoryCache(deps.cacheClient) : null,
    });
    return memoryConsolidationOutputSchema.parse(result);
  });
}

/** FL10: deterministic segment recomputation (one segment or a bounded stale sweep). */
export async function runCustomerSegmentationWorkflowHandler(
  deps: FL09Deps,
  rawInput: unknown,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<CustomerSegmentationOutput> {
  const input = parseOrNonRetryable(customerSegmentationInputSchema, rawInput, 'INVALID_CUSTOMER_SEGMENTATION_INPUT');
  return withLifecycle(deps.pool, input.storeId, execCtx, async () => {
    // Evaluation idempotency = workflow key + segment + revision; erasure-safe and fenced in PostgreSQL.
    const result = await recomputeSegments(deps.pool, input.storeId, {
      runKey: `workflow:${input.idempotencyKey}`,
      ...(input.segmentId ? { segmentId: input.segmentId } : {}),
      limit: input.maxSegments,
      ...(execCtx.cancelled ? { cancelled: execCtx.cancelled } : {}),
    });
    return customerSegmentationOutputSchema.parse({
      status: execCtx.cancelled?.() ? 'PARTIAL' : 'COMPLETED',
      evaluated: result.evaluated,
      skipped: result.skipped,
    });
  });
}

/** FL10: support retention (auto-close resolved cases, redact expired closed cases). */
export async function runSupportCaseProcessingWorkflowHandler(
  deps: FL09Deps,
  rawInput: unknown,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<SupportCaseProcessingOutput> {
  const input = parseOrNonRetryable(supportCaseProcessingInputSchema, rawInput, 'INVALID_SUPPORT_CASE_PROCESSING_INPUT');
  return withLifecycle(deps.pool, input.storeId, execCtx, async () =>
    supportCaseProcessingOutputSchema.parse(await applySupportRetention(deps.pool, input.storeId, new Date(), input.maxCases, deps.env)),
  );
}

export async function runPrivacyDeletionPropagationWorkflowHandler(
  deps: FL09Deps,
  rawInput: unknown,
  execCtx: WorkflowTaskExecutionContext = {},
): Promise<PrivacyDeletionPropagationOutput> {
  const input = parseOrNonRetryable(privacyDeletionPropagationInputSchema, rawInput, 'INVALID_PRIVACY_DELETION_INPUT');
  return withLifecycle(deps.pool, input.storeId, execCtx, async () => {
    try {
      const result = await executeErasureRequest(deps.pool, input.storeId, input.privacyRequestId, erasureCaches(deps));
      // Partial propagation is durable (privacy_request_steps); retry finishes it.
      if (result.status === 'in_progress') throw new Error('PRIVACY_ERASURE_IN_PROGRESS');
      return privacyDeletionPropagationOutputSchema.parse({
        status: result.status === 'already_completed' ? 'ALREADY_COMPLETED' : 'COMPLETED',
        steps: Object.fromEntries(result.steps.map((s) => [s.step, s.affected])),
      });
    } catch (error) {
      if (error instanceof PrivacyError) throw new NonRetryableError(error.code);
      throw error; // e.g. PRIVACY_CACHE_INVALIDATION_FAILED → bounded Hatchet retry
    }
  });
}

/**
 * Builds Hatchet v1 TaskWorkflowDeclaration instances ONLY for workflows with
 * real, implemented handlers (`vaarg.catalog.sync`, `vaarg.embeddings.refresh`,
 * `vaarg.experience.retention_cleanup` and the four FL09 customer workflows).
 * Unimplemented FL10–FL11 contracts are intentionally never registered.
 */
export function buildRegisteredHatchetWorkflows(
  deps: HatchetWorkflowRuntimeDeps,
  client?: HatchetClient,
): {
  names: readonly ImplementedWorkflowName[];
  declarations: Parameters<Worker['registerWorkflows']>[0];
} {
  const catalogMeta = WORKFLOW_CONTRACT_REGISTRY['vaarg.catalog.sync'];
  const embeddingMeta = WORKFLOW_CONTRACT_REGISTRY['vaarg.embeddings.refresh'];
  const retentionMeta = WORKFLOW_CONTRACT_REGISTRY['vaarg.experience.retention_cleanup'];

  const catalogSyncWorkflow = CreateTaskWorkflow(
    {
      name: 'vaarg.catalog.sync',
      description: 'Bounded multi-page catalog synchronization resuming from persisted checkpoints',
      defaultPriority: Priority.MEDIUM,
      executionTimeout: catalogMeta.executionTimeout,
      scheduleTimeout: catalogMeta.scheduleTimeout,
      retries: catalogMeta.retries,
      backoff: {
        factor: catalogMeta.backoffFactor,
        maxSeconds: catalogMeta.backoffMaxSeconds,
      },
      concurrency: {
        expression: 'input.concurrencyKey',
        maxRuns: 1,
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      idempotency: {
        expression: 'input.idempotencyKey',
        strategy: 'status',
        fallbackTtlMs: 86_400_000,
      },
      fn: async (input: CatalogSyncWorkflowInput, ctx?: Context<CatalogSyncWorkflowInput>) => {
        try {
          const execution = await bindTaskExecution(
            deps.pool, 'vaarg.catalog.sync', catalogSyncWorkflowInputSchema.parse(input), ctx,
          );
          return await runCatalogSyncWorkflowHandler(deps, input, execution);
        } catch (err) {
          ctx?.rethrowIfCancelled(err);
          throw err;
        }
      },
    },
    client,
  );

  const embeddingRefreshWorkflow = CreateTaskWorkflow(
    {
      name: 'vaarg.embeddings.refresh',
      description: 'Incremental market-scoped catalog search embedding refresh',
      defaultPriority: Priority.LOW,
      executionTimeout: embeddingMeta.executionTimeout,
      scheduleTimeout: embeddingMeta.scheduleTimeout,
      retries: embeddingMeta.retries,
      backoff: {
        factor: embeddingMeta.backoffFactor,
        maxSeconds: embeddingMeta.backoffMaxSeconds,
      },
      concurrency: {
        expression: 'input.concurrencyKey',
        maxRuns: 1,
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      idempotency: {
        expression: 'input.idempotencyKey',
        strategy: 'status',
        fallbackTtlMs: 86_400_000,
      },
      fn: async (
        input: EmbeddingRefreshWorkflowInput,
        ctx?: Context<EmbeddingRefreshWorkflowInput>,
      ) => {
        try {
          const execution = await bindTaskExecution(
            deps.pool, 'vaarg.embeddings.refresh', embeddingRefreshWorkflowInputSchema.parse(input), ctx,
          );
          return await runEmbeddingRefreshWorkflowHandler(deps, input, execution);
        } catch (err) {
          ctx?.rethrowIfCancelled(err);
          throw err;
        }
      },
    },
    client,
  );

  const retentionCleanupWorkflow = CreateTaskWorkflow(
    {
      name: 'vaarg.experience.retention_cleanup',
      description: 'Store-scoped retention purge for expired experience and intelligence data',
      defaultPriority: Priority.LOW,
      executionTimeout: retentionMeta.executionTimeout,
      scheduleTimeout: retentionMeta.scheduleTimeout,
      retries: retentionMeta.retries,
      backoff: {
        factor: retentionMeta.backoffFactor,
        maxSeconds: retentionMeta.backoffMaxSeconds,
      },
      concurrency: {
        expression: 'input.concurrencyKey',
        maxRuns: 1,
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      idempotency: {
        expression: 'input.idempotencyKey',
        strategy: 'ttl',
        ttlMs: 3_600_000,
      },
      fn: async (
        input: RetentionCleanupWorkflowInput,
        ctx?: Context<RetentionCleanupWorkflowInput>,
      ) => {
        try {
          const execution = await bindTaskExecution(
            deps.pool, 'vaarg.experience.retention_cleanup', retentionCleanupWorkflowInputSchema.parse(input), ctx,
          );
          return await runRetentionCleanupWorkflowHandler(deps, input, execution);
        } catch (err) {
          ctx?.rethrowIfCancelled(err);
          throw err;
        }
      },
    },
    client,
  );

  const fl11 = (
    name:
      | 'vaarg.shopify.webhook_reconciliation'
      | 'vaarg.shopify.order_history_sync'
      | 'vaarg.woocommerce.webhook_reconciliation'
      | 'vaarg.woocommerce.order_history_sync'
      | 'vaarg.memory.consolidation'
      | 'vaarg.privacy.deletion_propagation'
      | 'vaarg.cdp.customer_segmentation'
      | 'vaarg.support.case_processing'
      | 'vaarg.marketing.campaign_preparation'
      | 'vaarg.marketing.campaign_dispatch',
    description: string,
    priority: Priority,
    handler: (input: unknown, execution: MarketingWorkflowTaskExecutionContext) => Promise<unknown>,
    inputSchema: InputSchema<{ storeId: string }>,
  ) => {
    const meta = WORKFLOW_CONTRACT_REGISTRY[name];
    return CreateTaskWorkflow(
      {
        name,
        description,
        defaultPriority: priority,
        executionTimeout: meta.executionTimeout,
        scheduleTimeout: meta.scheduleTimeout,
        retries: meta.retries,
        backoff: { factor: meta.backoffFactor, maxSeconds: meta.backoffMaxSeconds },
        concurrency: {
          expression: 'input.concurrencyKey',
          maxRuns: 1,
          limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
        },
        idempotency: { expression: 'input.idempotencyKey', strategy: 'status', fallbackTtlMs: 86_400_000 },
        fn: async (input: { storeId: string }, ctx?: Context<{ storeId: string }>) => {
          try {
            const execution = await bindTaskExecution(deps.pool, name, inputSchema.parse(input), ctx);
            return (await handler(input, execution)) as JsonObject;
          } catch (err) {
            ctx?.rethrowIfCancelled(err);
            throw err;
          }
        },
      },
      client,
    );
  };
  const webhookReconciliationWorkflow = fl11(
    'vaarg.shopify.webhook_reconciliation',
    'Durable Shopify webhook inbox processing with authoritative provider reads',
    Priority.HIGH,
    (input, execution) => runWebhookReconciliationWorkflowHandler(deps, input, execution),
    shopifyWebhookReconciliationInputSchema,
  );
  
  const wooCommerceWebhookReconciliationWorkflow = fl11(
    'vaarg.woocommerce.webhook_reconciliation',
    'Durable WooCommerce webhook inbox processing with authoritative provider reads',
    Priority.HIGH,
    (input, execution) => runWooCommerceWebhookReconciliationWorkflowHandler(deps, input, execution),
    wooCommerceWebhookReconciliationInputSchema,
  );
  const wooCommerceOrderHistorySyncWorkflow = fl11(
    'vaarg.woocommerce.order_history_sync',
    'Bounded order history sync + due webhook reconciliation sweep',
    Priority.LOW,
    (input, execution) => runWooCommerceOrderHistorySyncWorkflowHandler(deps, input, execution),
    wooCommerceOrderHistorySyncInputSchema,
  );

const orderHistorySyncWorkflow = fl11(
    'vaarg.shopify.order_history_sync',
    'Bounded order history sync (60-day default coverage) + due webhook reconciliation sweep',
    Priority.LOW,
    (input, execution) => runOrderHistorySyncWorkflowHandler(deps, input, execution),
    orderHistorySyncInputSchema,
  );
  const memoryConsolidationWorkflow = fl11(
    'vaarg.memory.consolidation',
    'Deterministic customer memory consolidation with durable receipts',
    Priority.MEDIUM,
    (input, execution) => runMemoryConsolidationWorkflowHandler(deps, input, execution),
    memoryConsolidationInputSchema,
  );
  const privacyDeletionWorkflow = fl11(
    'vaarg.privacy.deletion_propagation',
    'Durable erasure propagation across PostgreSQL projections, pgvector and Valkey',
    Priority.HIGH,
    (input, execution) => runPrivacyDeletionPropagationWorkflowHandler(deps, input, execution),
    privacyDeletionPropagationInputSchema,
  );
  const customerSegmentationWorkflow = fl11(
    'vaarg.cdp.customer_segmentation',
    'FL10 deterministic, bounded segment recomputation (PostgreSQL authority, erasure-fenced)',
    Priority.LOW,
    (input, execution) => runCustomerSegmentationWorkflowHandler(deps, input, execution),
    customerSegmentationInputSchema,
  );
  const supportCaseProcessingWorkflow = fl11(
    'vaarg.support.case_processing',
    'FL10 support retention: auto-close resolved cases and redact expired closed cases',
    Priority.LOW,
    (input, execution) => runSupportCaseProcessingWorkflowHandler(deps, input, execution),
    supportCaseProcessingInputSchema,
  );
  const campaignPreparationWorkflow = fl11(
    'vaarg.marketing.campaign_preparation',
    'FL11 campaign preparation: audience snapshot, consent-gated features, verified claims, immutable revision',
    Priority.MEDIUM,
    (input, execution) => runCampaignPreparationWorkflowHandler(deps, input, execution),
    campaignPreparationInputSchema,
  );
  const campaignDispatchWorkflow = fl11(
    'vaarg.marketing.campaign_dispatch',
    'FL11 durable campaign dispatch: atomic admission, provider idempotency, lease recovery, UNKNOWN reconciliation',
    Priority.HIGH,
    (input, execution) => runCampaignDispatchWorkflowHandler(deps, input, execution),
    campaignDispatchInputSchema,
  );

  return {
    names: [
      'vaarg.catalog.sync',
      'vaarg.embeddings.refresh',
      'vaarg.experience.retention_cleanup',
      'vaarg.shopify.webhook_reconciliation',
      'vaarg.shopify.order_history_sync',
      'vaarg.memory.consolidation',
      'vaarg.privacy.deletion_propagation',
      'vaarg.cdp.customer_segmentation',
      'vaarg.support.case_processing',
      'vaarg.marketing.campaign_preparation',
      'vaarg.marketing.campaign_dispatch',
      'vaarg.woocommerce.webhook_reconciliation',
      'vaarg.woocommerce.order_history_sync'],
    declarations: [
      catalogSyncWorkflow,
      embeddingRefreshWorkflow,
      retentionCleanupWorkflow,
      webhookReconciliationWorkflow,
      orderHistorySyncWorkflow,
      memoryConsolidationWorkflow,
      privacyDeletionWorkflow,
      customerSegmentationWorkflow,
      supportCaseProcessingWorkflow,
      campaignPreparationWorkflow,
      campaignDispatchWorkflow,
      wooCommerceWebhookReconciliationWorkflow,
      wooCommerceOrderHistorySyncWorkflow],
  };
}
