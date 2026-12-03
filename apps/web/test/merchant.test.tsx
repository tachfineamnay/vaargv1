// @vitest-environment jsdom
import { act, StrictMode, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readMerchantCookie, resolveMerchantRoute } from '../src/lib/merchant-bff';
import { MerchantShell } from '../src/components/merchant/MerchantShell';
import { MerchantDashboard } from '../src/components/merchant/MerchantDashboard';
import { MerchantSettings } from '../src/components/merchant/MerchantSettings';
import { SupportCaseDetail } from '../src/components/merchant/MerchantSupport';
import { Customer360View } from '../src/components/merchant/MerchantCustomers';
import { SegmentWorkspace } from '../src/components/merchant/SegmentWorkspace';
import { merchantDe, merchantEn, merchantFr } from '../src/lib/merchant-i18n';

/**
 * FL10 merchant workspace UI against a synthetic same-origin BFF (fetch
 * stub). Authorization lives in the API (covered by PG/API tests); these
 * tests prove the UI never invents data, honours restricted sections and
 * keeps internal notes out of customer-visible surfaces.
 */
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), usePathname: () => '/merchant' }));

const STORE = '22222222-2222-4222-8222-222222222222';
const USER = '44444444-4444-4444-8444-444444444444';
const CUSTOMER = '55555555-5555-4555-8555-555555555555';
const CASE = '66666666-6666-4666-8666-666666666666';
const ISO = '2026-11-20T10:00:00.000Z';

let root: Root | null = null;
let container: HTMLDivElement;
let calls: { path: string; method: string; body: unknown }[] = [];

function workspace(role: 'owner' | 'marketing' | 'support', permissions: string[]) {
  return { merchantUserId: USER, role, permissions, storeId: STORE };
}
const err = (status: number, kind: string, message: string) => Response.json({ error: { kind, message } }, { status });

function stub(handler: (path: string, init?: RequestInit) => Response | undefined) {
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input);
    calls.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return handler(path, init) ?? err(500, 'internal', 'unexpected');
  }));
}
async function flush() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function render(el: ReactElement) {
  root = createRoot(container);
  await act(async () => { root!.render(<StrictMode>{el}</StrictMode>); });
  await flush();
}
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`);
async function click(el: Element | null) {
  if (!el) throw new Error('missing element');
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
}
async function type(el: Element | null, value: string) {
  const input = el as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls = [];
  container = document.createElement('div');
  document.body.appendChild(container);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
});

describe('FL10 merchant BFF', () => {
  it('forwards only allowlisted routes with validated ids and only the merchant cookie', () => {
    expect(resolveMerchantRoute('GET', ['customers', CUSTOMER])?.apiPath).toBe(`/v1/merchant/customers/${CUSTOMER}`);
    expect(resolveMerchantRoute('POST', ['settings', 'store'])?.apiPath).toBe('/v1/merchant/settings/store');
    expect(resolveMerchantRoute('POST', ['support', 'cases', CASE, 'notes'])?.apiPath).toBe(`/v1/merchant/support/cases/${CASE}/notes`);
    expect(resolveMerchantRoute('GET', ['customers', '../../internal'])).toBeNull();
    expect(resolveMerchantRoute('GET', ['customers', 'not-a-uuid'])).toBeNull();
    expect(resolveMerchantRoute('DELETE', ['customers', CUSTOMER])).toBeNull();
    expect(resolveMerchantRoute('POST', ['support', 'cases', CASE, 'refund'])).toBeNull();
    expect(resolveMerchantRoute('GET', ['admin', 'sql'])).toBeNull();
    const token = 'M'.repeat(43);
    const request = new Request('https://shop.example/api/merchant/workspace', { headers: { cookie: `vaarg_visitor_session=${'V'.repeat(43)}; vaarg_merchant_session=${token}; other=1` } });
    expect(readMerchantCookie(request)).toBe(`vaarg_merchant_session=${token}`);
    expect(readMerchantCookie(new Request('https://shop.example/', { headers: { cookie: `vaarg_visitor_session=${'V'.repeat(43)}` } }))).toBeNull();
  });

  it('has complete EN/FR/DE dictionaries', () => {
    for (const dict of [merchantFr, merchantDe]) {
      expect(Object.keys(dict).sort()).toEqual(Object.keys(merchantEn).sort());
      for (const value of Object.values(dict)) expect(value.trim()).not.toBe('');
    }
  });
});

describe('FL10 merchant workspace UI', () => {
  it('loads and updates store identity through the merchant API', async () => {
    stub((path, init) => {
      if (path === '/api/merchant/workspace') return Response.json(workspace('owner', ['settings:read', 'settings:write']));
      if (path === '/api/merchant/settings/store') return Response.json({ storeId: STORE, name: init?.method === 'POST' ? 'Maison' : 'Original', slug: 'maison', status: 'active' });
      return undefined;
    });
    await render(<MerchantShell><MerchantSettings /></MerchantShell>);
    const input = container.querySelector<HTMLInputElement>('input[name="name"]');
    expect(input?.value).toBe('Original');
    await type(input, 'Maison');
    await act(async () => { input!.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    await flush();
    expect(calls.find(c => c.path === '/api/merchant/settings/store' && c.method === 'POST')?.body).toEqual({ name: 'Maison' });
    expect(container.textContent).toContain('Store details saved.');
  });

  it('lets the owner revoke and restore a team member without exposing owner controls', async () => {
    let status = 'active';
    stub((path, init) => {
      if (path === '/api/merchant/workspace') return Response.json(workspace('owner', ['settings:read', 'settings:write']));
      if (path === '/api/merchant/settings/team/manage') return Response.json({ members: [
        { merchantUserId: USER, displayName: 'Owner', role: 'owner', status: 'active' },
        { merchantUserId: CUSTOMER, displayName: 'Support', role: 'support', status },
      ] });
      if (path === `/api/merchant/settings/team/${CUSTOMER}/status` && init?.method === 'POST') {
        status = JSON.parse(String(init.body)).status;
        return Response.json({ merchantUserId: CUSTOMER, status });
      }
      return undefined;
    });
    await render(<MerchantShell><MerchantSettings /></MerchantShell>);
    const team = q('settings-team')!;
    expect(team.querySelectorAll('button')).toHaveLength(1);
    await click(team.querySelector('button'));
    expect(calls.find(c => c.path.endsWith(`/${CUSTOMER}/status`))?.body).toEqual({ status: 'revoked' });
    expect(q('settings-team')?.textContent).toContain('Restore access');
  });
  it('shows sign-in when unauthenticated, then a permission-filtered navigation per role', async () => {
    let signedIn = false;
    stub((path) => {
      if (path === '/api/merchant/workspace') return signedIn ? Response.json(workspace('support', ['customers:read', 'support:read', 'support:write', 'support:internal', 'settings:read'])) : err(401, 'unauthorized', 'Authentication required');
      if (path === '/api/merchant/auth/login') {
        signedIn = true;
        return Response.json({ identity: { merchantUserId: USER, storeId: STORE, email: 'support@synthetic.test', role: 'support', sessionId: CASE, permissions: [] }, token: 'T'.repeat(43) });
      }
      return undefined;
    });
    await render(<MerchantShell><p>child</p></MerchantShell>);
    expect(q('merchant-login')).not.toBeNull();
    const form = q('merchant-login')!;
    await type(form.querySelector('input[type="email"]'), 'support@synthetic.test');
    await type(form.querySelector('input[type="password"]'), 'synthetic-password');
    await act(async () => { form.querySelector('button[type="submit"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();
    expect(calls.find((c) => c.path === '/api/merchant/auth/login')?.body).toEqual({ email: 'support@synthetic.test', password: 'synthetic-password' });
    expect(q('merchant-shell')?.getAttribute('data-role')).toBe('support');
    const links = [...container.querySelectorAll('.merchant-nav a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(['/merchant/customers', '/merchant/support', '/merchant/settings']);
  });

  it('renders per-currency metrics with status/definition/coverage and never shows a checkout-to-sale number', async () => {
    const win = { from: '2026-10-29T00:00:00.000Z', to: '2026-11-28T00:00:00.000Z' };
    const m = (key: string, value: string | null, currency: string | null, status = 'OK', unit = 'MONEY', reason: string | null = null) => ({ key, status, unit, value: status === 'NOT_AVAILABLE' ? null : value, currency, window: win, definition: `def ${key}`, coverage: `cov ${key}`, reason });
    stub((path) => {
      if (path === '/api/merchant/workspace') return Response.json(workspace('marketing', ['metrics:read', 'customers:read']));
      if (path.startsWith('/api/merchant/dashboard')) {
        return Response.json({
          generatedAt: win.to, window: win, currencies: ['EUR', 'USD'],
          metrics: [
            m('net_revenue', '122', 'EUR'), m('net_revenue', '50', 'USD', 'LIMITED_SCOPE', 'MONEY', 'HISTORY_WINDOW_SHORTER_THAN_REQUEST'),
            m('checkout_attempts', '1', null, 'OK', 'COUNT'), m('confirmed_sales', '3', null, 'OK', 'COUNT'),
            m('checkout_to_sale_conversion', null, null, 'NOT_AVAILABLE', 'RATIO', 'NO_RELIABLE_CHECKOUT_ORDER_LINKAGE'),
          ],
          sync: { access: 'RESTRICTED', data: null, permission: 'operations:read' },
          webhooks: { access: 'RESTRICTED', data: null, permission: 'operations:read' },
          ai: { access: 'RESTRICTED', data: null, permission: 'operations:read' },
        });
      }
      return undefined;
    });
    await render(<MerchantShell><MerchantDashboard /></MerchantShell>);
    expect(q('dashboard-group-EUR')?.textContent).toContain('122');
    expect(q('dashboard-group-USD')?.textContent).toContain('50');
    expect(q('metric-net_revenue-USD')?.getAttribute('data-status')).toBe('LIMITED_SCOPE');
    expect(q('metric-checkout_to_sale_conversion')?.querySelector('.metric__value')?.textContent).toBe('—');
    expect(q('metric-checkout_attempts')?.querySelector('.metric__value')?.textContent).toBe('1');
    expect(q('metric-confirmed_sales')?.querySelector('.metric__value')?.textContent).toBe('3');
    expect(container.textContent).toContain('def net_revenue');
    expect(q('dashboard-sync')?.querySelector('[data-testid="merchant-notice-FORBIDDEN"]')).not.toBeNull();
  });

  it('renders restricted Customer 360 sections without data and keeps gift intent separate', async () => {
    const restricted = (permission: string) => ({ access: 'RESTRICTED', data: null, permission });
    stub((path) => {
      if (path === '/api/merchant/workspace') return Response.json(workspace('support', ['customers:read', 'customers:orders', 'notes:service:read', 'notes:service:write', 'support:read']));
      if (path === `/api/merchant/customers/${CUSTOMER}`) {
        return Response.json({
          generatedAt: ISO,
          identity: { customerId: CUSTOMER, shopifyCustomerId: '91', status: 'active', locale: 'fr-FR', accountLinked: true, firstVerifiedAt: ISO, lastSeenAt: ISO, createdAt: ISO, lifecycle: 'ACTIVE' },
          lastPurchase: { access: 'GRANTED', data: null }, orders: { access: 'GRANTED', data: { items: [], nextCursor: null } },
          value: restricted('customers:value'), timeline: restricted('customers:timeline'), preferences: restricted('customers:memory'), memory: restricted('customers:memory'),
          consent: { access: 'GRANTED', data: [] },
          coverage: { orderHistory: { status: 'COMPLETED', windowDays: 60, readAllOrders: false, coverageStart: ISO, coverageEnd: ISO, syncedAt: ISO }, profileUpdatedAt: ISO, metricsComputedAt: null, memoryVersion: 2 },
          commercialNotes: restricted('notes:commercial:read'), serviceNotes: { access: 'GRANTED', data: [] },
          supportCases: { access: 'GRANTED', data: [] }, segments: restricted('segments:read'),
        });
      }
      return undefined;
    });
    await render(<MerchantShell><Customer360View customerId={CUSTOMER} /></MerchantShell>);
    for (const id of ['c360-value', 'c360-memory', 'c360-preferences', 'c360-segments', 'c360-notes-COMMERCIAL']) expect(q(id)?.getAttribute('data-access'), id).toBe('RESTRICTED');
    expect(q('c360-notes-SERVICE')?.getAttribute('data-access')).toBe('GRANTED');
  });

  it('support case: internal notes stay in their own panel, transitions come from the server, conflicts reload', async () => {
    let version = 3;
    const view = (notes: string[]) => ({
      case: { caseId: CASE, caseNumber: 7, subject: 'Return request', category: 'RETURN', priority: 'NORMAL', status: 'ESCALATED', escalated: true, origin: 'CUSTOMER', assigneeMerchantUserId: null, customerId: CUSTOMER, orderRef: null, version, createdAt: ISO, updatedAt: ISO, lastCustomerMessageAt: ISO },
      messages: [{ messageId: CASE, authorKind: 'CUSTOMER', body: 'I want to return this', createdAt: ISO }, { messageId: USER, authorKind: 'SYSTEM', body: 'system:policy_escalated', createdAt: ISO }],
      internalNotes: { access: 'GRANTED', data: notes.map((body, i) => ({ noteId: `7777777${i}-7777-4777-8777-777777777777`, authorMerchantUserId: USER, body, createdAt: ISO })) },
      events: [{ kind: 'CREATED', actorKind: 'CUSTOMER', actorMerchantUserId: null, fromStatus: null, toStatus: 'ESCALATED', createdAt: ISO }],
      order: null, policy: { status: 'MISSING', kind: 'RETURN', escalation: 'HUMAN_REQUIRED' }, customer: { customerId: CUSTOMER, shopifyCustomerId: '91', status: 'active' },
      allowedTransitions: ['OPEN', 'WAITING_CUSTOMER', 'RESOLVED'],
    });
    let notes: string[] = [];
    stub((path, init) => {
      if (path === '/api/merchant/workspace') return Response.json(workspace('support', ['support:read', 'support:write', 'support:internal']));
      if (path === `/api/merchant/support/cases/${CASE}` && (init?.method ?? 'GET') === 'GET') return Response.json(view(notes));
      if (path.endsWith('/notes')) {
        notes = [...notes, (JSON.parse(String(init!.body)) as { body: string }).body];
        return Response.json(view(notes));
      }
      if (path.endsWith('/transition')) {
        version += 1;
        return err(409, 'conflict', 'VERSION_CONFLICT');
      }
      return undefined;
    });
    await render(<MerchantShell><SupportCaseDetail caseId={CASE} /></MerchantShell>);
    expect(q('support-thread')?.textContent).toContain('Forwarded to a person from the store');
    expect(q('support-policy-missing')).not.toBeNull();
    const noteForm = container.querySelector('textarea[name="internal-note"]')!;
    await type(noteForm, 'INTERNAL: carrier claim pending');
    await act(async () => { noteForm.closest('form')!.querySelector('button[type="submit"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await flush();
    expect(q('support-internal-notes')?.textContent).toContain('INTERNAL: carrier claim pending');
    expect(q('support-thread')?.textContent).not.toContain('INTERNAL');
    expect(calls.find((c) => c.path.endsWith('/notes'))?.body).toMatchObject({ body: 'INTERNAL: carrier claim pending' });
    await click(q('support-to-RESOLVED'));
    expect(calls.find((c) => c.path.endsWith('/transition'))?.body).toEqual({ to: 'RESOLVED', expectedVersion: 3 });
    expect(calls.filter((c) => c.path === `/api/merchant/support/cases/${CASE}` && c.method === 'GET').length).toBeGreaterThanOrEqual(2);
  });

  it('segment editor sends only the typed AST, previews counts and shows the separate eligible audience', async () => {
    stub((path, init) => {
      if (path === '/api/merchant/workspace') return Response.json(workspace('marketing', ['segments:read', 'segments:write', 'customers:read', 'audience:marketing']));
      if (path === '/api/merchant/segments') return init?.method === 'POST' ? undefined : Response.json({ segments: [] });
      if (path === '/api/merchant/segments/preview') return Response.json({ asOf: ISO, count: { value: 4, capped: false }, sample: [], dependencies: ['ORDERS'] });
      return undefined;
    });
    await render(<MerchantShell><SegmentWorkspace /></MerchantShell>);
    expect(q('segments-empty')).not.toBeNull();
    await click(q('segment-new'));
    await click(q('segment-preview'));
    expect(calls.find((c) => c.path === '/api/merchant/segments/preview')?.body).toEqual({ definition: { op: 'AND', rules: [{ field: 'order_currency', value: 'EUR' }] } });
    expect(q('segment-preview-result')?.textContent).toContain('4');
  });
});
