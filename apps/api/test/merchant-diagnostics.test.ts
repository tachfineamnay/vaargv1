import { beforeEach, expect, it, vi } from 'vitest';

const persistence = vi.hoisted(() => ({
  readMerchantDiagnostics: vi.fn(),
  readMerchantLimits: vi.fn(),
  updateMerchantLimits: vi.fn(),
}));

vi.mock('@vaarg/persistence', () => persistence);

import { MerchantWorkspaceController } from '../src/merchant/merchant-workspace.controller.js';

const storeId = '00000000-0000-4000-8000-000000000001';
const merchantUserId = '00000000-0000-4000-8000-000000000002';

function request() {
  return {
    headers: { host: 'maison.example.com' },
    vaarg: {
      tenant: { storeId, host: 'maison.example.com', country: 'FR', language: 'fr', currency: 'EUR', storeStatus: 'active', correlationId: 'c1' },
      merchant: { storeId, merchantUserId, role: 'owner', permissions: ['operations:read', 'settings:read', 'settings:write'] },
    },
  } as never;
}

const database = { getPool: () => ({}) } as never;
const controller = new MerchantWorkspaceController(database, {} as never, {} as never, {} as never);

beforeEach(() => {
  persistence.readMerchantDiagnostics.mockReset();
  persistence.readMerchantLimits.mockReset();
  persistence.updateMerchantLimits.mockReset();
});

it('serves the tenant diagnostics from the persistence boundary', async () => {
  persistence.readMerchantDiagnostics.mockResolvedValue({
    generatedAt: '2026-05-02T10:00:00.000Z',
    catalog: { status: 'FRESH', completedAt: '2026-05-01T10:00:00.000Z', lastError: null },
    providers: [{ provider: 'shopify', state: 'READY', detail: null, credentialsPresent: true }],
    webhooks: { pending: 0, failed: 0, deadLettered: 0, oldestPendingAt: null },
    workflows: { running: 0, failed: 0, lastError: null },
    ai: { calls: 3, spendUsd: '0.5', monthlyLimitUsd: '25', monthlyCallLimit: 2000, windowFrom: '2026-04-02T10:00:00.000Z', windowTo: '2026-05-02T10:00:00.000Z' },
    actions: [{ code: 'WORKFLOW_FAILED', severity: 'WARNING', summary: 'A job failed.', remedy: 'Retry it.' }],
  });
  const result = await controller.diagnostics(request());
  expect(result).toMatchObject({ providers: [{ provider: 'shopify', state: 'READY' }] });
  expect(persistence.readMerchantDiagnostics).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ storeId, merchantUserId }), storeId);
});

it('reads and writes the limits of this tenant', async () => {
  persistence.readMerchantLimits.mockResolvedValue({ rateLimits: [], aiBudget: null });
  persistence.updateMerchantLimits.mockResolvedValue({ rateLimits: [{ provider: 'shopify', requestsPerMinute: 30, burst: 1 }], aiBudget: null });
  expect(await controller.limits(request())).toEqual({ rateLimits: [], aiBudget: null });
  const saved = await controller.saveLimits(request(), { rateLimits: [{ provider: 'shopify', requestsPerMinute: 30, burst: 1 }] });
  expect(saved.rateLimits[0]).toMatchObject({ requestsPerMinute: 30 });
  expect(persistence.updateMerchantLimits).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ storeId }), storeId, { rateLimits: [{ provider: 'shopify', requestsPerMinute: 30, burst: 1 }] });
});
