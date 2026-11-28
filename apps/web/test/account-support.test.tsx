// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../src/components/SessionProvider';
import { AccountSupport, AccountSupportCase } from '../src/components/account/AccountSupport';

/** FL10 customer support UI (synthetic BFF, real SessionProvider). */
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), usePathname: () => '/account/support' }));

const STORE = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';
const CASE = '66666666-6666-4666-8666-666666666666';
const PROPOSAL = '77777777-7777-4777-8777-777777777777';
const ISO = '2026-11-20T10:00:00.000Z';
let root: Root | null = null;
let container: HTMLDivElement;
let calls: { path: string; method: string; body: unknown }[] = [];

const envelope = {
  session: { sessionId: SESSION, storeId: STORE, customerId: '44444444-4444-4444-8444-444444444444', context: 'default', status: 'active', expiresAt: new Date(Date.now() + 86_400_000).toISOString(), createdAt: ISO },
  tenant: { storeId: STORE, host: 'synthetic.example', country: 'FR', language: 'FR', currency: 'EUR', storeStatus: 'active', correlationId: 'corr-0001' },
};
const summary = (status = 'ESCALATED', version = 1) => ({ caseId: CASE, caseNumber: 12, subject: 'Return request', category: 'RETURN', priority: 'NORMAL', status, escalated: status === 'ESCALATED', origin: 'CUSTOMER', orderRef: 'gid://shopify/Order/1001', version, createdAt: ISO, updatedAt: ISO, lastCustomerMessageAt: ISO });
const caseView = (status = 'ESCALATED', version = 1) => ({
  case: summary(status, version),
  messages: [{ messageId: CASE, authorKind: 'CUSTOMER', body: 'I want to return this', createdAt: ISO }, { messageId: PROPOSAL, authorKind: 'SYSTEM', body: 'system:policy_escalated', createdAt: ISO }],
  order: { orderRef: 'gid://shopify/Order/1001', name: '#1001', processedAt: ISO, financialStatus: 'PAID', fulfillmentStatus: 'FULFILLED', cancelled: false, total: { amount: '40', currencyCode: 'EUR' }, refunded: { amount: '0', currencyCode: 'EUR' } },
  policy: { status: 'MISSING', kind: 'RETURN', escalation: 'HUMAN_REQUIRED' },
  canReopen: status === 'RESOLVED',
  canEscalate: status === 'OPEN',
});
const proposalPayload = { kind: 'CREATE_CASE', category: 'ORDER_STATUS', subject: 'Where is my parcel', message: 'Drafted by the assistant.', orderRef: null };

function stub(handler: (path: string, init?: RequestInit) => Response | undefined) {
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input);
    calls.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === '/api/session') return Response.json(envelope);
    if (path.startsWith('/api/experience') || path.startsWith('/api/cart')) return Response.json({ error: { kind: 'not_found', message: 'n/a' } }, { status: 404 });
    return handler(path, init) ?? Response.json({ error: { kind: 'internal', message: 'unexpected' } }, { status: 500 });
  }));
}
async function flush() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function render(el: ReactElement) {
  root = createRoot(container);
  await act(async () => { root!.render(<SessionProvider>{el}</SessionProvider>); });
  await flush();
}
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`);
async function setValue(el: Element | null, value: string) {
  const input = el as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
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

it('creates a case on an own order, shows policy escalation honestly, and confirms an assistant proposal via the SupportCard boundary', async () => {
  let cases: unknown[] = [];
  let proposals = [{ proposalId: PROPOSAL, expiresAt: new Date(Date.now() + 600_000).toISOString(), payload: proposalPayload }];
  stub((path, init) => {
    if (path === '/api/account/support' && (init?.method ?? 'GET') === 'GET') return Response.json({ cases });
    if (path === '/api/account/support' && init?.method === 'POST') {
      cases = [summary()];
      return Response.json(caseView());
    }
    if (path === '/api/account/support/proposals') return Response.json({ proposals });
    if (path === '/api/account/support/proposals/confirm') {
      proposals = [];
      return Response.json(caseView('OPEN'));
    }
    if (path.startsWith('/api/account/orders')) {
      return Response.json({ status: 'READY', source: 'CUSTOMER_ACCOUNT_API', orders: [{ orderRef: 'gid://shopify/Order/1001', name: '#1001', processedAt: ISO, financialStatus: 'PAID', fulfillmentStatus: 'FULFILLED', cancelled: false, total: { amount: '40', currencyCode: 'EUR' }, totalRefunded: { amount: '0', currencyCode: 'EUR' } }], nextCursor: null });
    }
    return undefined;
  });
  await render(<AccountSupport />);
  expect(q('support-empty')).not.toBeNull();
  // Assistant proposal rendered through the validated SupportCard (server-authorized id only).
  expect(q('a2ui-support-card')).not.toBeNull();
  expect(q('a2ui-validation-fallback')).toBeNull();
  expect(q('support-proposal')?.textContent).toContain('Drafted by the assistant.');
  // Nothing created until explicit confirmation.
  expect(calls.some((c) => c.path === '/api/account/support/proposals/confirm')).toBe(false);
  await act(async () => { (q('support-proposal-confirm') as HTMLElement).click(); });
  await flush();
  expect(calls.find((c) => c.path === '/api/account/support/proposals/confirm')?.body).toEqual({ proposalId: PROPOSAL, payload: proposalPayload });
  expect(q('support-proposals')).toBeNull();

  const form = q('support-new')!;
  await setValue(form.querySelector('select[name="category"]'), 'RETURN');
  await setValue(form.querySelector('select[name="orderId"]'), '1001');
  await setValue(form.querySelector('input[name="subject"]'), 'Return request');
  await setValue(form.querySelector('textarea[name="message"]'), 'I want to return this');
  await act(async () => { form.querySelector('button[type="submit"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
  const created = calls.find((c) => c.path === '/api/account/support' && c.method === 'POST')!.body as Record<string, unknown>;
  expect(created).toMatchObject({ category: 'RETURN', subject: 'Return request', message: 'I want to return this', orderId: '1001' });
  expect(String(created.idempotencyKey)).toMatch(/^case-/);
  expect(created).not.toHaveProperty('customerId');
  expect(q('support-created')?.textContent).toContain('No return, refund or delivery commitment');
  expect(q('support-cases')?.textContent).toContain('Return request');
});

it('case detail localizes system messages and requests a person with the expected version', async () => {
  stub((path, init) => {
    if (path === `/api/account/support/${CASE}` && (init?.method ?? 'GET') === 'GET') return Response.json(caseView('OPEN', 4));
    if (path.endsWith('/escalate')) return Response.json(caseView('ESCALATED', 5));
    return undefined;
  });
  await render(<AccountSupportCase caseId={CASE} />);
  expect(q('support-thread')?.textContent).toContain('Forwarded to a person from the store');
  expect(q('support-policy-missing')).not.toBeNull();
  await act(async () => { (q('support-escalate') as HTMLElement).click(); });
  await flush();
  expect(calls.find((c) => c.path.endsWith('/escalate'))?.body).toEqual({ expectedVersion: 4 });
  expect(q('support-escalate')).toBeNull();
});
