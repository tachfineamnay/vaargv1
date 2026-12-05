// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MerchantShell } from '../src/components/merchant/MerchantShell';
import { MerchantOperations } from '../src/components/merchant/MerchantOperations';

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), usePathname: () => '/merchant/settings' }));

const STORE = '22222222-2222-4222-8222-222222222222';
const USER = '44444444-4444-4444-8444-444444444444';
const ISO = '2026-11-20T10:00:00.000Z';

let root: Root | null = null;
let container: HTMLDivElement;
let calls: { path: string; method: string; body: unknown }[] = [];

function workspace(permissions: string[]) {
  return { merchantUserId: USER, role: 'owner', permissions, storeId: STORE };
}

function stub(handler: (path: string, init?: RequestInit) => Response | undefined) {
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input);
    calls.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return handler(path, init) ?? Response.json({ error: { kind: 'internal', message: 'unexpected' } }, { status: 500 });
  }));
}

async function render(node: ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(node); });
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  calls = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container.remove();
  vi.unstubAllGlobals();
});

describe('merchant operations panel', () => {
  it('shows the actionable failure states reported for this tenant', async () => {
    stub((path) => {
      if (path === '/api/merchant/workspace') return Response.json(workspace(['operations:read', 'settings:read', 'settings:write']));
      if (path === '/api/merchant/diagnostics') return Response.json({
        generatedAt: ISO,
        catalog: { status: 'STALE', completedAt: ISO, lastError: null },
        providers: [{ provider: 'shopify', state: 'DEGRADED', detail: 'The catalog snapshot is not fresh.', credentialsPresent: true }],
        webhooks: { pending: 2, failed: 1, deadLettered: 0, oldestPendingAt: null },
        workflows: { running: 1, failed: 2, lastError: 'provider timeout' },
        ai: { calls: 12, spendUsd: '3.5', monthlyLimitUsd: '25', monthlyCallLimit: 2000, windowFrom: ISO, windowTo: ISO },
        actions: [{ code: 'WORKFLOW_FAILED', severity: 'WARNING', summary: 'Some background jobs failed.', remedy: 'Retry the affected job.' }],
      });
      if (path === '/api/merchant/settings/limits') return Response.json({ rateLimits: [{ provider: 'shopify', requestsPerMinute: 30, burst: 2 }], aiBudget: { monthlyLimitUsd: '25', monthlyCallLimit: 2000 } });
      if (path === '/api/merchant/settings/limits' && calls.at(-1)?.method === 'POST') return Response.json({ rateLimits: [{ provider: 'shopify', requestsPerMinute: 20, burst: 1 }], aiBudget: null });
      return undefined;
    });
    await render(<MerchantShell><MerchantOperations /></MerchantShell>);
    expect(container.querySelector('[data-testid="operations-actions"]')?.textContent).toContain('Some background jobs failed.');
    expect(container.querySelector('[data-testid="operations-actions"]')?.textContent).toContain('Retry the affected job.');
    const rpm = container.querySelector<HTMLInputElement>('input[name="requestsPerMinute"]');
    expect(rpm?.value).toBe('30');
  });

  it('reports an operational problem instead of an empty panel when the API fails', async () => {
    stub((path) => {
      if (path === '/api/merchant/workspace') return Response.json(workspace(['operations:read', 'settings:read']));
      if (path === '/api/merchant/diagnostics') return Response.json({ error: { kind: 'unavailable', message: 'down' } }, { status: 503 });
      if (path === '/api/merchant/settings/limits') return Response.json({ rateLimits: [], aiBudget: null });
      return undefined;
    });
    await render(<MerchantShell><MerchantOperations /></MerchantShell>);
    expect(container.textContent).toContain('Something went wrong. No change was made.');
  });
});
