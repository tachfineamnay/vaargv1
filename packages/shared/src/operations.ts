import { z } from 'zod';

const isoSchema = z.iso.datetime();

/**
 * VAARG 08 — operational contracts.
 *
 * These types describe what a merchant may know about their own tenant:
 * provider health, durable-job failures, webhook backlog, AI budget usage and
 * the limits this tenant is subject to. Nothing here is cross-tenant and no
 * secret, token or provider credential is ever represented.
 */

/**
 * The commerce providers VAARG can talk to. This is the single registry used
 * by the API, the persistence layer and the storefront contracts, so adding a
 * provider for a future release is one place.
 */
export const commerceProviderNameSchema = z.enum(['shopify', 'woocommerce', 'wordpress']);
export type CommerceProviderName = z.infer<typeof commerceProviderNameSchema>;

export const providerHealthStateSchema = z.enum(['READY', 'DEGRADED', 'FAILED', 'NOT_CONFIGURED']);
export type ProviderHealthState = z.infer<typeof providerHealthStateSchema>;

export const providerHealthSchema = z.strictObject({
  provider: commerceProviderNameSchema,
  state: providerHealthStateSchema,
  /** Short, non-sensitive explanation of the current state. */
  detail: z.string().max(240).nullable(),
  credentialsPresent: z.boolean(),
});
export type ProviderHealth = z.infer<typeof providerHealthSchema>;

export const diagnosticSeveritySchema = z.enum(['INFO', 'WARNING', 'CRITICAL']);
export type DiagnosticSeverity = z.infer<typeof diagnosticSeveritySchema>;

/** One actionable merchant-facing state. The remedy is a human instruction. */
export const diagnosticActionSchema = z.strictObject({
  code: z.string().max(60),
  severity: diagnosticSeveritySchema,
  summary: z.string().max(240),
  remedy: z.string().max(240).nullable(),
});
export type DiagnosticAction = z.infer<typeof diagnosticActionSchema>;

export const catalogSyncStateSchema = z.enum(['NOT_CONFIGURED', 'NOT_SYNCED', 'IN_PROGRESS', 'STALE', 'FRESH']);

export const merchantDiagnosticsSchema = z.strictObject({
  generatedAt: isoSchema,
  catalog: z.strictObject({
    status: catalogSyncStateSchema,
    completedAt: isoSchema.nullable(),
    lastError: z.string().max(300).nullable(),
  }),
  providers: z.array(providerHealthSchema).max(4),
  webhooks: z.strictObject({
    pending: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    deadLettered: z.number().int().nonnegative(),
    oldestPendingAt: isoSchema.nullable(),
  }),
  workflows: z.strictObject({
    running: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    lastError: z.string().max(300).nullable(),
  }),
  ai: z.strictObject({
    calls: z.number().int().nonnegative(),
    spendUsd: z.string().max(24),
    monthlyLimitUsd: z.string().max(24).nullable(),
    monthlyCallLimit: z.number().int().nonnegative().nullable(),
    windowFrom: isoSchema,
    windowTo: isoSchema,
  }),
  actions: z.array(diagnosticActionSchema).max(20),
});
export type MerchantDiagnostics = z.infer<typeof merchantDiagnosticsSchema>;

/** Per-provider request pacing configured by the operator for this tenant. */
export const storeRateLimitSchema = z.strictObject({
  provider: commerceProviderNameSchema,
  requestsPerMinute: z.number().int().min(1).max(600),
  burst: z.number().int().min(1).max(50),
});
export type StoreRateLimit = z.infer<typeof storeRateLimitSchema>;

/** Tenant AI budget: a monthly spend cap and a monthly call cap. */
export const storeAiBudgetSchema = z.strictObject({
  monthlyLimitUsd: z.string().max(24),
  monthlyCallLimit: z.number().int().min(1).max(1_000_000),
});
export type StoreAiBudget = z.infer<typeof storeAiBudgetSchema>;

export const merchantLimitsSchema = z.strictObject({
  rateLimits: z.array(storeRateLimitSchema).max(4),
  aiBudget: storeAiBudgetSchema.nullable(),
});
export type MerchantLimits = z.infer<typeof merchantLimitsSchema>;

export const merchantLimitsUpdateSchema = z.strictObject({
  rateLimits: z.array(storeRateLimitSchema).max(4).optional(),
  aiBudget: storeAiBudgetSchema.nullable().optional(),
});
export type MerchantLimitsUpdate = z.infer<typeof merchantLimitsUpdateSchema>;
