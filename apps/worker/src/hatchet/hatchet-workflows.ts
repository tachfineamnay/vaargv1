import { createHash } from 'node:crypto';
import {
  ConcurrencyLimitStrategy,
  CreateTaskWorkflow,
  NonRetryableError,
  Priority,
  type Context,
  type HatchetClient,
  type Worker,
} from '@hatchet-dev/typescript-sdk';
import type { Pool } from 'pg';
import {
  WORKFLOW_CONTRACT_REGISTRY,
  catalogSyncWorkflowInputSchema,
  catalogSyncWorkflowOutputSchema,
  embeddingRefreshWorkflowInputSchema,
  embeddingRefreshWorkflowOutputSchema,
  retentionCleanupWorkflowInputSchema,
  retentionCleanupWorkflowOutputSchema,
  uuidParamSchema,
  type CatalogSyncWorkflowInput,
  type CatalogSyncWorkflowOutput,
  type EmbeddingRefreshWorkflowInput,
  type EmbeddingRefreshWorkflowOutput,
  type ImplementedWorkflowName,
  type RetentionCleanupWorkflowInput,
  type RetentionCleanupWorkflowOutput,
  type WorkflowOrchestrationPort,
} from '@vaarg/shared';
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
  type RateLimitClient,
  type StorefrontBinding,
} from '@vaarg/persistence';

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

  const binding = resolveStorefront(deps.bindings, claims.host);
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
      shopifyDomain: input.shopifyDomain,
      tokenEnv: input.tokenEnv,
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

/**
 * Builds Hatchet v1 TaskWorkflowDeclaration instances ONLY for workflows with
 * real, implemented handlers (`vaarg.catalog.sync`, `vaarg.embeddings.refresh`,
 * `vaarg.experience.retention_cleanup`). Unimplemented FL09–FL11 contracts are
 * intentionally never registered on the worker.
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
      description: 'Bounded multi-page Shopify catalog synchronization resuming from persisted checkpoints',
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

  return {
    names: [
      'vaarg.catalog.sync',
      'vaarg.embeddings.refresh',
      'vaarg.experience.retention_cleanup',
    ],
    declarations: [
      catalogSyncWorkflow,
      embeddingRefreshWorkflow,
      retentionCleanupWorkflow,
    ],
  };
}
