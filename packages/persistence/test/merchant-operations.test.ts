import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { merchantDiagnosticsSchema, merchantLimitsSchema, merchantLimitsUpdateSchema } from '@vaarg/shared';

const query = vi.hoisted(() => vi.fn());
vi.mock('../src/commerce/scope.js', () => ({
  scopedStoreTransaction: async (_pool: unknown, _store: string, action: (client: unknown) => unknown) => action({ query }),
}));
vi.mock('../src/commerce/integration-config.js', () => ({
  listCommerceIntegrations: vi.fn(async () => [{ provider: 'shopify', enabled: true }]),
}));

const { readMerchantDiagnostics, readMerchantLimits, updateMerchantLimits } = await import('../src/merchant/operations.js');

const storeId = '00000000-0000-4000-8000-000000000001';
const owner = { storeId, merchantUserId: '00000000-0000-4000-8000-000000000002', role: 'owner' as const };
const pool = {} as Pool;

function answer(sql: string) {
  if (sql.includes('commerce_credentials')) return { rows: [{ provider: 'shopify', present: true }] };
  if (sql.includes('FROM catalog_imports')) return { rows: [{ status: 'FRESH', completed_at: new Date('2026-05-01T10:00:00.000Z') }] };
  if (sql.includes('FROM webhook_inbox')) return { rows: [{ pending: 2, failed: 1, dead: 0, oldest: null }] };
  if (sql.includes('FROM workflow_executions')) return { rows: [{ running: 1, failed: 3, last_error: 'provider timeout' }] };
  if (sql.includes('FROM model_usage')) return { rows: [{ calls: 12, spend: '3.5' }] };
  if (sql.includes('FROM store_ai_budgets')) return { rows: [{ monthly_limit_usd: '10', monthly_call_limit: 100 }] };
  if (sql.includes('FROM store_rate_limits')) return { rows: [{ provider: 'shopify', requests_per_minute: 30, burst: 2 }] };
  return { rows: [] };
}

beforeEach(() => {
  query.mockReset();
  query.mockImplementation(async (sql: string) => answer(sql));
  vi.stubEnv('COMMERCE_DEFAULT_REQUESTS_PER_MINUTE', '60');
  vi.stubEnv('AI_DEFAULT_MONTHLY_BUDGET_USD', '');
  vi.stubEnv('AI_DEFAULT_MONTHLY_CALL_LIMIT', '');
});

describe('tenant operational diagnostics', () => {
  it('reports provider health, backlog and actionable failures for this store only', async () => {
    const diagnostics = await readMerchantDiagnostics(pool, owner, storeId, { now: new Date('2026-05-02T10:00:00.000Z') });
    expect(merchantDiagnosticsSchema.parse(diagnostics)).toBeTruthy();
    expect(diagnostics.providers[0]).toMatchObject({ provider: 'shopify', state: 'READY', credentialsPresent: true });
    expect(diagnostics.webhooks).toMatchObject({ pending: 2, failed: 1 });
    expect(diagnostics.workflows.failed).toBe(3);
    expect(diagnostics.ai).toMatchObject({ calls: 12, spendUsd: '3.5', monthlyLimitUsd: '10' });
    expect(diagnostics.actions.map((action) => action.code)).toContain('WORKFLOW_FAILED');
    const scoped = query.mock.calls.map((call) => String(call[0])).join(' ');
    expect(scoped).toContain('store_id = $1');
  });

  it('refuses a principal that lacks the operations permission', async () => {
    const support = { storeId, merchantUserId: 'm', role: 'support' as const };
    await expect(readMerchantDiagnostics(pool, support, storeId)).rejects.toThrow('missing operations:read');
    expect(query).not.toHaveBeenCalled();
  });
});

describe('configurable limits', () => {
  it('reads the limits of this tenant', async () => {
    const limits = await readMerchantLimits(pool, owner, storeId);
    expect(merchantLimitsSchema.parse(limits)).toEqual({
      rateLimits: [{ provider: 'shopify', requestsPerMinute: 30, burst: 2 }],
      aiBudget: { monthlyLimitUsd: '10', monthlyCallLimit: 100 },
    });
  });

  it('writes the limits of this tenant in one transaction', async () => {
    await updateMerchantLimits(pool, owner, storeId, {
      rateLimits: [{ provider: 'shopify', requestsPerMinute: 20, burst: 3 }],
      aiBudget: { monthlyLimitUsd: '5', monthlyCallLimit: 50 },
    });
    const statements = query.mock.calls.map((call) => String(call[0]));
    expect(statements.some((sql) => sql.includes('INSERT INTO store_rate_limits'))).toBe(true);
    expect(statements.some((sql) => sql.includes('INSERT INTO store_ai_budgets'))).toBe(true);
  });

  it('rejects an invalid limit payload before touching the database', () => {
    expect(merchantLimitsUpdateSchema.safeParse({ rateLimits: [{ provider: 'shopify', requestsPerMinute: 0, burst: 1 }] }).success).toBe(false);
    expect(merchantLimitsUpdateSchema.safeParse({ rateLimits: [{ provider: 'unknown', requestsPerMinute: 10, burst: 1 }] }).success).toBe(false);
  });
});
