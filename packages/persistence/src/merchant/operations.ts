import type { Pool } from 'pg';
import {
  commerceProviderNameSchema,
  merchantDiagnosticsSchema,
  merchantLimitsSchema,
  merchantLimitsUpdateSchema,
  type CommerceProviderName,
  type MerchantDiagnostics,
  type MerchantLimits,
  type ProviderHealth,
  type DiagnosticAction,
} from '@vaarg/shared';
import { scopedStoreTransaction } from '../commerce/scope.js';
import { listCommerceIntegrations } from '../commerce/integration-config.js';
import { MerchantAccessError, iso, normalizeDecimal, requirePermission, type MerchantPrincipal } from './access.js';

/**
 * VAARG 08 — tenant operational diagnostics and configurable limits.
 *
 * Everything here is store-scoped: the PostgreSQL transaction sets
 * app.store_id and the runtime role has no BYPASSRLS, so a query can only ever
 * see this tenant's rows. Diagnostics report real persisted evidence — the
 * provider configuration, the catalog sync state, the durable webhook inbox,
 * the workflow execution ledger and the measured model usage — never a guess.
 */

const DAY = 86_400_000;

/**
 * Platform defaults applied when a tenant has no explicit limit row. They are
 * operator configuration (deployment environment), never a merchant value.
 */
export function operationalDefaults(env: NodeJS.ProcessEnv = process.env): {
  requestsPerMinute: number;
  aiBudget: { monthlyLimitUsd: number; monthlyCallLimit: number } | null;
} {
  const rpm = Number(env.COMMERCE_DEFAULT_REQUESTS_PER_MINUTE ?? '60');
  const budgetUsd = Number(env.AI_DEFAULT_MONTHLY_BUDGET_USD ?? '');
  const callLimit = Number(env.AI_DEFAULT_MONTHLY_CALL_LIMIT ?? '');
  return {
    requestsPerMinute: Number.isFinite(rpm) && rpm >= 1 && rpm <= 600 ? Math.floor(rpm) : 60,
    aiBudget:
      Number.isFinite(budgetUsd) && budgetUsd > 0 && Number.isFinite(callLimit) && callLimit >= 1
        ? { monthlyLimitUsd: budgetUsd, monthlyCallLimit: Math.floor(callLimit) }
        : null,
  };
}

function health(
  provider: CommerceProviderName,
  state: ProviderHealth['state'],
  detail: string | null,
  credentialsPresent: boolean,
): ProviderHealth {
  return { provider, state, detail, credentialsPresent };
}

export async function readMerchantDiagnostics(
  pool: Pool,
  principal: MerchantPrincipal,
  storeId: string,
  options: { now?: Date } = {},
): Promise<MerchantDiagnostics> {
  requirePermission(principal, storeId, 'operations:read');
  const now = options.now ?? new Date();
  const windowFrom = new Date(now.getTime() - 30 * DAY);
  const integrations = await listCommerceIntegrations(pool, storeId);

  return scopedStoreTransaction(pool, storeId, async (client) => {
    const credentials = await client.query<{ provider: string; present: boolean }>(
      `SELECT provider, count(*)::int > 0 AS present FROM commerce_credentials
        WHERE store_id = $1 GROUP BY provider`,
      [storeId],
    );
    const credentialByProvider = new Map(credentials.rows.map((row) => [row.provider, row.present]));

    const catalog = await client.query<{ status: string; completed_at: Date | null }>(
      `SELECT CASE
                WHEN NOT EXISTS (SELECT 1 FROM commerce_integrations WHERE store_id = $1 AND enabled)
                  THEN 'NOT_CONFIGURED'
                WHEN NOT EXISTS (SELECT 1 FROM catalog_imports WHERE store_id = $1 AND completed_at IS NOT NULL)
                  THEN 'NOT_SYNCED'
                WHEN EXISTS (SELECT 1 FROM catalog_imports WHERE store_id = $1 AND completed_at IS NULL)
                  THEN 'IN_PROGRESS'
                ELSE 'FRESH'
              END AS status,
              (SELECT max(completed_at) FROM catalog_imports WHERE store_id = $1) AS completed_at
         FROM catalog_imports WHERE store_id = $1 LIMIT 1`,
      [storeId],
    );
    const catalogRow = catalog.rows[0];
    const catalogStatus = (catalogRow?.status ??
      (integrations.some((item) => item.enabled) ? 'NOT_SYNCED' : 'NOT_CONFIGURED')) as MerchantDiagnostics['catalog']['status'];

    const webhooks = await client.query<{ pending: number; failed: number; dead: number; oldest: Date | null }>(
      `SELECT count(*) FILTER (WHERE status IN ('received','processing'))::int AS pending,
              count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (WHERE outcome = 'DEAD_LETTER')::int AS dead,
              min(received_at) FILTER (WHERE status IN ('received','processing','failed')) AS oldest
         FROM webhook_inbox WHERE store_id = $1`,
      [storeId],
    );
    const webhookRow = webhooks.rows[0];

    const workflows = await client.query<{ running: number; failed: number; last_error: string | null }>(
      `SELECT count(*) FILTER (WHERE status IN ('submitted','running'))::int AS running,
              count(*) FILTER (WHERE status = 'failed')::int AS failed,
              (array_agg(last_error ORDER BY updated_at DESC) FILTER (WHERE last_error IS NOT NULL))[1] AS last_error
         FROM workflow_executions WHERE store_id = $1`,
      [storeId],
    );
    const workflowRow = workflows.rows[0];

    const usage = await client.query<{ calls: number; spend: string }>(
      `SELECT count(*)::int AS calls,
              COALESCE(sum(measured_cost_usd + reserved_cost_usd), 0)::text AS spend
         FROM model_usage WHERE store_id = $1 AND recorded_at >= $2 AND recorded_at < $3`,
      [storeId, windowFrom, now],
    );
    const budget = await client.query<{ monthly_limit_usd: string; monthly_call_limit: number }>(
      `SELECT monthly_limit_usd::text, monthly_call_limit FROM store_ai_budgets WHERE store_id = $1`,
      [storeId],
    );
    const budgetRow = budget.rows[0];
    const defaults = operationalDefaults();
    const effectiveBudget = budgetRow
      ? { monthlyLimitUsd: normalizeDecimal(budgetRow.monthly_limit_usd), monthlyCallLimit: budgetRow.monthly_call_limit }
      : defaults.aiBudget
        ? { monthlyLimitUsd: String(defaults.aiBudget.monthlyLimitUsd), monthlyCallLimit: defaults.aiBudget.monthlyCallLimit }
        : null;

    const providers: ProviderHealth[] = integrations.length
      ? integrations.map((item) => {
          const credentialsPresent = credentialByProvider.get(item.provider) ?? false;
          if (!item.enabled) return health(item.provider, 'NOT_CONFIGURED', 'The integration is connected but disabled.', credentialsPresent);
          if (!credentialsPresent) return health(item.provider, 'FAILED', 'The integration has no stored credential.', false);
          if (catalogStatus === 'IN_PROGRESS') return health(item.provider, 'DEGRADED', 'The catalog snapshot is still synchronizing.', true);
          return health(item.provider, 'READY', null, true);
        })
      : [health('shopify', 'NOT_CONFIGURED', 'No commerce provider is connected for this store.', false)];

    const actions: DiagnosticAction[] = [];
    if (providers.some((item) => item.state === 'NOT_CONFIGURED')) {
      actions.push({
        code: 'PROVIDER_NOT_CONFIGURED',
        severity: 'CRITICAL',
        summary: 'No commerce provider is connected, so the storefront cannot sell.',
        remedy: 'Connect a commerce provider in the integrations panel.',
      });
    } else if (providers.some((item) => item.state === 'FAILED')) {
      actions.push({
        code: 'PROVIDER_CREDENTIALS_MISSING',
        severity: 'CRITICAL',
        summary: 'The connected commerce provider has no usable credential.',
        remedy: 'Reconnect the provider in the integrations panel.',
      });
    } else if (providers.some((item) => item.state === 'DEGRADED')) {
      actions.push({
        code: 'CATALOG_SYNCING',
        severity: 'WARNING',
        summary: 'The catalog snapshot is still synchronizing.',
        remedy: 'Run a catalog synchronization from the catalog panel.',
      });
    }
    if ((webhookRow?.dead ?? 0) > 0) {
      actions.push({
        code: 'WEBHOOK_DEAD_LETTER',
        severity: 'WARNING',
        summary: 'Some provider webhooks could not be processed and need review.',
        remedy: 'Reconcile the provider webhooks from the integrations panel.',
      });
    }
    if ((workflowRow?.failed ?? 0) > 0) {
      actions.push({
        code: 'WORKFLOW_FAILED',
        severity: 'WARNING',
        summary: 'Some background jobs failed; their durable receipts keep the work safe to retry.',
        remedy: 'Retry the affected job from the operations panel.',
      });
    }
    if (effectiveBudget) {
      const spend = Number(normalizeDecimal(usage.rows[0]?.spend ?? '0'));
      const limit = Number(effectiveBudget.monthlyLimitUsd);
      if (spend >= limit) {
        actions.push({
          code: 'AI_BUDGET_EXCEEDED',
          severity: 'CRITICAL',
          summary: 'The monthly AI budget of this store is exhausted.',
          remedy: 'Raise the AI budget in the operations panel or wait for the next period.',
        });
      }
    }

    return merchantDiagnosticsSchema.parse({
      generatedAt: now.toISOString(),
      catalog: {
        status: catalogStatus,
        completedAt: iso(catalogRow?.completed_at ?? null),
        lastError: null,
      },
      providers,
      webhooks: {
        pending: webhookRow?.pending ?? 0,
        failed: webhookRow?.failed ?? 0,
        deadLettered: webhookRow?.dead ?? 0,
        oldestPendingAt: iso(webhookRow?.oldest ?? null),
      },
      workflows: {
        running: workflowRow?.running ?? 0,
        failed: workflowRow?.failed ?? 0,
        lastError: workflowRow?.last_error ? workflowRow.last_error.slice(0, 300) : null,
      },
      ai: {
        calls: usage.rows[0]?.calls ?? 0,
        spendUsd: normalizeDecimal(usage.rows[0]?.spend ?? '0'),
        monthlyLimitUsd: effectiveBudget?.monthlyLimitUsd ?? null,
        monthlyCallLimit: effectiveBudget?.monthlyCallLimit ?? null,
        windowFrom: windowFrom.toISOString(),
        windowTo: now.toISOString(),
      },
      actions,
    });
  });
}

/** The limits currently applied to this tenant. */
export async function readMerchantLimits(
  pool: Pool,
  principal: MerchantPrincipal,
  storeId: string,
): Promise<MerchantLimits> {
  requirePermission(principal, storeId, 'settings:read');
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const rates = await client.query<{ provider: string; requests_per_minute: number; burst: number }>(
      `SELECT provider, requests_per_minute, burst FROM store_rate_limits WHERE store_id = $1 ORDER BY provider`,
      [storeId],
    );
    const budget = await client.query<{ monthly_limit_usd: string; monthly_call_limit: number }>(
      `SELECT monthly_limit_usd::text, monthly_call_limit FROM store_ai_budgets WHERE store_id = $1`,
      [storeId],
    );
    return merchantLimitsSchema.parse({
      rateLimits: rates.rows.map((row) => ({
        provider: commerceProviderNameSchema.parse(row.provider),
        requestsPerMinute: row.requests_per_minute,
        burst: row.burst,
      })),
      aiBudget: budget.rows[0]
        ? { monthlyLimitUsd: normalizeDecimal(budget.rows[0].monthly_limit_usd), monthlyCallLimit: budget.rows[0].monthly_call_limit }
        : null,
    });
  });
}

/**
 * Replace the limits of this tenant. The update is a single transaction so a
 * partially applied limit set is never visible.
 */
export async function updateMerchantLimits(
  pool: Pool,
  principal: MerchantPrincipal,
  storeId: string,
  raw: unknown,
): Promise<MerchantLimits> {
  requirePermission(principal, storeId, 'settings:write');
  const input = merchantLimitsUpdateSchema.parse(raw ?? {});
  await scopedStoreTransaction(pool, storeId, async (client) => {
    if (input.rateLimits) {
      for (const limit of input.rateLimits) {
        await client.query(
          `INSERT INTO store_rate_limits (store_id, provider, requests_per_minute, burst)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (store_id, provider) DO UPDATE
             SET requests_per_minute = EXCLUDED.requests_per_minute, burst = EXCLUDED.burst, updated_at = now()`,
          [storeId, limit.provider, limit.requestsPerMinute, limit.burst],
        );
      }
    }
    if (input.aiBudget !== undefined) {
      if (input.aiBudget === null) {
        await client.query('DELETE FROM store_ai_budgets WHERE store_id = $1', [storeId]);
      } else {
        const limit = Number(input.aiBudget.monthlyLimitUsd);
        if (!Number.isFinite(limit) || limit <= 0) throw new MerchantAccessError('INVALID', 'INVALID_AI_BUDGET');
        await client.query(
          `INSERT INTO store_ai_budgets (store_id, monthly_limit_usd, monthly_call_limit)
           VALUES ($1, $2, $3)
           ON CONFLICT (store_id) DO UPDATE
             SET monthly_limit_usd = EXCLUDED.monthly_limit_usd, monthly_call_limit = EXCLUDED.monthly_call_limit, updated_at = now()`,
          [storeId, limit, input.aiBudget.monthlyCallLimit],
        );
      }
    }
  });
  return readMerchantLimits(pool, principal, storeId);
}

/**
 * The request pacing this tenant is subject to. Used by the commerce gateway
 * so a configured limit actually shapes provider traffic.
 */
export async function readStoreRateLimit(
  pool: Pool,
  storeId: string,
  provider: CommerceProviderName,
): Promise<{ requestsPerMinute: number; burst: number } | null> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const row = await client.query<{ requests_per_minute: number; burst: number }>(
      `SELECT requests_per_minute, burst FROM store_rate_limits WHERE store_id = $1 AND provider = $2`,
      [storeId, provider],
    );
    const found = row.rows[0];
    return found ? { requestsPerMinute: found.requests_per_minute, burst: found.burst } : null;
  });
}

/** The AI budget of this tenant, when one is configured. */
export async function readStoreAiBudget(
  pool: Pool,
  storeId: string,
): Promise<{ monthlyLimitUsd: number; monthlyCallLimit: number } | null> {
  return scopedStoreTransaction(pool, storeId, async (client) => {
    const row = await client.query<{ monthly_limit_usd: string; monthly_call_limit: number }>(
      `SELECT monthly_limit_usd::text, monthly_call_limit FROM store_ai_budgets WHERE store_id = $1`,
      [storeId],
    );
    const found = row.rows[0];
    return found
      ? { monthlyLimitUsd: Number(normalizeDecimal(found.monthly_limit_usd)), monthlyCallLimit: found.monthly_call_limit }
      : null;
  });
}
