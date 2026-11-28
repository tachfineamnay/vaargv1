// @vitest-environment jsdom
import { act, StrictMode, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionProvider } from '../src/components/SessionProvider';
import { AccountCallback } from '../src/components/account/AccountCallback';
import { AccountOverview } from '../src/components/account/AccountOverview';
import { AccountAddresses, AccountOrderDetail, AccountOrders } from '../src/components/account/AccountOrders';
import { AccountPreferences } from '../src/components/account/AccountPreferences';
import { AccountPrivacy } from '../src/components/account/AccountPrivacy';
import { AccountNavLink } from '../src/components/AccountNavLink';
import { accountCondition, safeReturnPath } from '../src/lib/account-client';
import { StorefrontError } from '../src/lib/errors';
import { t } from '../src/lib/i18n';
import { accountDe, accountEn, accountFr } from '../src/lib/account-i18n';

/**
 * FL09 account frontend: real components + real SessionProvider against a
 * synthetic same-origin BFF (fetch stub). No Shopify, no runtime mock data
 * in the app — fixtures live only in this test.
 */
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router, usePathname: () => '/account' }));

const STORE_ID = '22222222-2222-4222-8222-222222222222';
const ANON_SESSION = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_SESSION = '33333333-3333-4333-8333-333333333333';
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444';
const STATE = 'S'.repeat(43);
const CODE = 'synthetic-one-time-code-SECRET';

function envelope(sessionId: string, customerId: string | null = null) {
  return {
    session: {
      sessionId, storeId: STORE_ID, customerId, context: 'default', status: 'active',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), createdAt: new Date().toISOString(),
    },
    tenant: { storeId: STORE_ID, host: 'synthetic.example', country: 'FR', language: 'FR', currency: 'EUR', storeStatus: 'active', correlationId: 'corr-0001' },
  };
}
const money = (amount: string) => ({ amount, currencyCode: 'EUR' });
const order = (n: number) => ({
  orderRef: `gid://shopify/Order/${n}`, name: `#${n}`, processedAt: '2026-11-20T10:00:00.000Z', financialStatus: 'PAID',
  fulfillmentStatus: 'FULFILLED', cancelled: false, total: money('40.00'), totalRefunded: money('0.00'),
});
const apiError = (status: number, kind: string, message: string) =>
  Response.json({ error: { kind, message, requestId: 'r-1' } }, { status });

type Handler = (path: string, init: RequestInit | undefined) => Response | Promise<Response> | undefined;
let calls: { path: string; method: string; body: unknown }[] = [];
let currentSession = ANON_SESSION;
let root: Root | null = null;
let container: HTMLDivElement;

function stubFetch(handler: Handler) {
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (path === '/api/session' || path === '/api/session/rotate') {
      return Response.json(envelope(currentSession, currentSession === CUSTOMER_SESSION ? CUSTOMER_ID : null));
    }
    if (path.startsWith('/api/experience') || path.startsWith('/api/cart')) return apiError(404, 'not_found', 'n/a');
    const response = await handler(path, init);
    if (response) return response;
    return apiError(500, 'internal', 'unexpected');
  }));
}

async function render(element: ReactElement) {
  root = createRoot(container);
  await act(async () => {
    root!.render(<StrictMode><SessionProvider>{element}</SessionProvider></StrictMode>);
  });
  await flush();
}
async function flush() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`);
async function click(element: Element | null) {
  if (!element) throw new Error('element not found');
  await act(async () => { (element as HTMLElement).click(); });
  await flush();
}
async function typeInto(element: Element | null, value: string) {
  const input = element as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls = [];
  currentSession = ANON_SESSION;
  router.replace.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  window.sessionStorage.clear();
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('callback: strips code/state from history before any request, submits exactly once (StrictMode), never logs the code, refreshes the rotated session and returns', async () => {
  const logs: unknown[] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args); });
  }
  window.history.replaceState(null, '', `/account/callback?code=${CODE}&state=${STATE}`);
  let urlAtSubmit = '';
  stubFetch((path, init) => {
    if (path === '/api/account/callback' && init?.method === 'POST') {
      urlAtSubmit = window.location.href;
      currentSession = CUSTOMER_SESSION; // the API rotated the HttpOnly cookie
      return Response.json({ authenticated: true, returnPath: '/account/orders', linkedOrders: 2 });
    }
    return undefined;
  });
  await render(<AccountCallback />);
  const submits = calls.filter((c) => c.path === '/api/account/callback');
  expect(submits).toHaveLength(1);
  expect(submits[0]!.body).toEqual({ code: CODE, state: STATE });
  expect(urlAtSubmit).not.toContain('code=');
  expect(window.location.search).toBe('');
  expect(byTestId('account-callback')?.getAttribute('data-phase')).toBe('success');
  // Session refreshed after the cookie rotation (rebinding Cart + Experience to the new session).
  const lastSessionRead = calls.map((c, i) => ({ ...c, i })).filter((c) => c.path === '/api/session').pop()!;
  expect(lastSessionRead.i).toBeGreaterThan(calls.findIndex((c) => c.path === '/api/account/callback'));
  expect(router.replace).toHaveBeenCalledWith('/account/orders');
  expect(JSON.stringify(logs)).not.toContain(CODE);
  expect(container.innerHTML).not.toContain(CODE);

  // Back/forward to a URL still carrying the same state cannot resubmit.
  act(() => root?.unmount());
  window.history.replaceState(null, '', `/account/callback?code=${CODE}&state=${STATE}`);
  calls = [];
  await render(<AccountCallback />);
  expect(calls.filter((c) => c.path === '/api/account/callback')).toHaveLength(0);
  expect(byTestId('account-callback')?.getAttribute('data-phase')).toBe('missing');
});

it('callback: provider denial and failed verification never link an account', async () => {
  window.history.replaceState(null, '', '/account/callback?error=access_denied&state=x');
  stubFetch(() => undefined);
  await render(<AccountCallback />);
  expect(calls.filter((c) => c.path === '/api/account/callback')).toHaveLength(0);
  expect(byTestId('account-callback')?.getAttribute('data-phase')).toBe('denied');
  expect(window.location.search).toBe('');
  act(() => root?.unmount());

  window.history.replaceState(null, '', `/account/callback?code=${CODE}&state=${'T'.repeat(43)}`);
  stubFetch((path) => (path === '/api/account/callback' ? apiError(400, 'bad_request', 'STATE_INVALID') : undefined));
  await render(<AccountCallback />);
  expect(byTestId('account-callback')?.getAttribute('data-phase')).toBe('failed');
  expect(router.replace).not.toHaveBeenCalled();
});

it('overview: NOT_CONFIGURED, ANONYMOUS login start, AUTHENTICATED logout clears experience binding and follows end-session', async () => {
  const assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign, search: '', pathname: '/account', href: 'https://synthetic.example/account' });
  stubFetch((path) => (path === '/api/account' ? Response.json({ state: 'NOT_CONFIGURED', customer: null, personalization: null, ordersCoverage: null }) : undefined));
  await render(<AccountOverview />);
  expect(byTestId('account-not-configured')).not.toBeNull();
  expect(byTestId('account-login')).toBeNull();
  act(() => root?.unmount());

  stubFetch((path) => {
    if (path === '/api/account') return Response.json({ state: 'ANONYMOUS', customer: null, personalization: null, ordersCoverage: null });
    if (path === '/api/account/login') return Response.json({ authorizationUrl: 'https://shopify.com/authentication/1/oauth/authorize?state=x' });
    return undefined;
  });
  await render(<AccountOverview />);
  await click(byTestId('account-login'));
  expect(calls.find((c) => c.path === '/api/account/login')?.body).toEqual({ returnPath: '/account' });
  expect(assign).toHaveBeenCalledWith('https://shopify.com/authentication/1/oauth/authorize?state=x');
  act(() => root?.unmount());

  currentSession = CUSTOMER_SESSION;
  stubFetch((path) => {
    if (path === '/api/account') {
      return Response.json({
        state: 'AUTHENTICATED', customer: { customerId: CUSTOMER_ID, displayName: 'Synthetic Customer', email: null }, personalization: true,
        ordersCoverage: { status: 'READY', windowDays: 60, syncedAt: null },
      });
    }
    if (path === '/api/account/logout') return Response.json({ loggedOut: true, endSessionUrl: 'https://shopify.com/authentication/1/logout?id_token_hint=x' });
    return undefined;
  });
  await render(<AccountOverview />);
  expect(byTestId('account-name')?.textContent).toBe('Synthetic Customer');
  expect(byTestId('account-coverage')?.textContent).toContain('60');
  await click(byTestId('account-logout'));
  expect(calls.find((c) => c.path === '/api/account/logout')?.method).toBe('POST');
  expect(assign).toHaveBeenCalledWith('https://shopify.com/authentication/1/logout?id_token_hint=x');
});

it('maps NOT_CONFIGURED / LIMITED_SCOPE / REAUTH_REQUIRED / signed-out / unavailable responses to distinct states', async () => {
  const cases: [Response, string][] = [
    [apiError(503, 'unavailable', 'CUSTOMER_ACCOUNT_NOT_CONFIGURED'), 'account-not-configured'],
    [apiError(403, 'forbidden', 'LIMITED_SCOPE'), 'account-limited-scope'],
    [apiError(401, 'unauthorized', 'REAUTH_REQUIRED'), 'account-reauth'],
    [apiError(401, 'unauthorized', 'ANONYMOUS'), 'account-signed-out'],
    [apiError(503, 'unavailable', 'CUSTOMER_API_FAILED'), 'account-error'],
  ];
  for (const [response, testId] of cases) {
    stubFetch((path) => (path === '/api/account/addresses' ? response.clone() : undefined));
    await render(<AccountAddresses />);
    expect(byTestId(testId), testId).not.toBeNull();
    act(() => root?.unmount());
  }
  expect(accountCondition(new StorefrontError('network', 'x'))).toBe('UNAVAILABLE');
  expect(safeReturnPath('//evil.example/x')).toBe('/account');
  expect(safeReturnPath('https://evil.example')).toBe('/account');
  expect(safeReturnPath('/account/orders')).toBe('/account/orders');
});

it('orders: paginates with the opaque cursor, links to authorized detail; detail renders tracking and refuses foreign/invalid ids', async () => {
  currentSession = CUSTOMER_SESSION;
  stubFetch((path) => {
    if (path === '/api/account/orders') return Response.json({ status: 'READY', source: 'CUSTOMER_ACCOUNT_API', orders: [order(1001), order(1002)], nextCursor: 'cursor-1' });
    if (path === '/api/account/orders?after=cursor-1') return Response.json({ status: 'READY', source: 'CUSTOMER_ACCOUNT_API', orders: [order(1003)], nextCursor: null });
    return undefined;
  });
  await render(<AccountOrders />);
  expect(container.querySelectorAll('[data-testid="order-row"]')).toHaveLength(2);
  expect(container.querySelector('a[href="/account/orders/1001"]')).not.toBeNull();
  await click(byTestId('orders-more'));
  expect(container.querySelectorAll('[data-testid="order-row"]')).toHaveLength(3);
  expect(byTestId('orders-more')).toBeNull();
  act(() => root?.unmount());

  stubFetch((path) => (path === '/api/account/orders' ? Response.json({ status: 'READY', source: 'CUSTOMER_ACCOUNT_API', orders: [], nextCursor: null }) : undefined));
  await render(<AccountOrders />);
  expect(byTestId('orders-empty')).not.toBeNull();
  act(() => root?.unmount());

  stubFetch((path) => {
    if (path === '/api/account/orders/1001') {
      return Response.json({
        ...order(1001),
        lines: [{ title: 'Synthetic shirt', variantTitle: 'M', quantity: 2, total: money('40.00') }],
        fulfillments: [{ status: 'IN_TRANSIT', carrier: 'Synthetic Post', trackingNumber: 'TRK1', trackingUrl: 'https://track.example/TRK1', estimatedDeliveryAt: null, updatedAt: null }],
        refunds: [], statusPageUrl: null,
      });
    }
    if (path === '/api/account/orders/2002') return apiError(404, 'not_found', 'ORDER_NOT_FOUND');
    return undefined;
  });
  await render(<AccountOrderDetail orderId="1001" />);
  expect(byTestId('order-detail')?.textContent).toContain('Synthetic shirt');
  expect(byTestId('order-fulfillments')?.textContent).toContain('TRK1');
  act(() => root?.unmount());
  await render(<AccountOrderDetail orderId="2002" />);
  expect(byTestId('account-not-found')).not.toBeNull();
  act(() => root?.unmount());
  calls = [];
  await render(<AccountOrderDetail orderId="../admin" />);
  expect(byTestId('account-not-found')).not.toBeNull();
  expect(calls.some((c) => c.path.startsWith('/api/account/orders'))).toBe(false);
});

it('preferences: declares, corrects and deletes memory, withdraws personalization, always re-reading server state', async () => {
  currentSession = CUSTOMER_SESSION;
  let granted = true;
  let records = [{
    memoryId: '55555555-5555-4555-8555-555555555555', key: 'color', value: 'navy', scope: 'PREFERENCE', subject: 'SELF', polarity: 'POSITIVE',
    provenance: 'DECLARED', confidence: 1, purpose: 'PERSONALIZATION', status: 'ACTIVE', version: 1, supersedesMemoryId: null,
    observedAt: '2026-11-20T10:00:00.000Z', expiresAt: null, createdAt: '2026-11-20T10:00:00.000Z',
  }];
  stubFetch((path, init) => {
    if (path === '/api/account/memory' && (init?.method ?? 'GET') === 'GET') return Response.json({ memoryVersion: 3, personalization: granted, records });
    if (path === '/api/account/memory' && init?.method === 'POST') return Response.json({ accepted: 1, duplicates: 0, rejected: [], memoryVersion: 4 });
    if (path.endsWith('/correct')) {
      records = [{ ...records[0]!, value: 'black', memoryId: '66666666-6666-4666-8666-666666666666' }];
      return Response.json({ accepted: 1, duplicates: 0, rejected: [], memoryVersion: 5 });
    }
    if (path === '/api/account/personalization') {
      granted = false;
      return Response.json({ granted: false, removed: 1, memoryVersion: 6 });
    }
    if (path.startsWith('/api/account/memory/') && init?.method === 'DELETE') {
      records = [];
      return Response.json({ memoryVersion: 7 });
    }
    return undefined;
  });
  await render(<AccountPreferences />);
  expect(byTestId('memory-list')?.textContent).toContain('navy');

  const form = byTestId('declare-form')!;
  await typeInto(form.querySelector('input[name="key"]'), 'Favourite material');
  await typeInto(form.querySelector('input[name="value"]'), 'linen');
  await act(async () => { form.querySelector('button[type="submit"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
  expect(calls.find((c) => c.path === '/api/account/memory' && c.method === 'POST')?.body).toEqual({ key: 'favourite_material', value: 'linen', scope: 'PREFERENCE', subject: 'SELF' });

  await click(byTestId('memory-correct'));
  const row = byTestId('memory-row')!;
  await typeInto(row.querySelector('input'), 'black');
  await act(async () => { row.querySelector('button[type="submit"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await flush();
  expect(calls.find((c) => c.path.endsWith('/correct'))?.body).toEqual({ value: 'black', polarity: 'POSITIVE' });
  expect(byTestId('memory-list')?.textContent).toContain('black');

  await click(byTestId('personalization-toggle'));
  expect(calls.find((c) => c.path === '/api/account/personalization')?.body).toEqual({ granted: false });
  expect(byTestId('personalization-state')?.textContent).toBe(t('prefs.personalizationOff'));

  await click(byTestId('memory-delete'));
  expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
  expect(byTestId('memory-empty')).not.toBeNull();
});

it('privacy: export downloads the server document; erasure requires explicit confirmation and is listed', async () => {
  currentSession = CUSTOMER_SESSION;
  const requests: unknown[] = [];
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  stubFetch((path, init) => {
    if (path === '/api/account/privacy-requests' && (init?.method ?? 'GET') === 'GET') return Response.json({ requests });
    if (path === '/api/account/export') {
      return Response.json({ requestId: '77777777-7777-4777-8777-777777777777', export: { format: 'vaarg-customer-export-v1', generatedAt: new Date().toISOString(), storeId: STORE_ID, memory: [] } });
    }
    if (path === '/api/account/privacy-requests' && init?.method === 'POST') {
      const id = '88888888-8888-4888-8888-888888888888';
      requests.push({ requestId: id, type: 'erasure', status: 'pending', createdAt: new Date().toISOString(), completedAt: null });
      return Response.json({ requestId: id, type: 'erasure', status: 'pending' });
    }
    return undefined;
  });
  await render(<AccountPrivacy />);
  expect(byTestId('privacy-empty')).not.toBeNull();
  await click(byTestId('privacy-export'));
  expect(byTestId('privacy-notice')?.textContent).toBe(t('privacy.exportReady'));
  expect(download).toHaveBeenCalledTimes(1);

  const select = byTestId('privacy-form')!.querySelector('select')!;
  await act(async () => {
    select.value = 'erasure';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect((byTestId('privacy-submit') as HTMLButtonElement).disabled).toBe(true);
  await click(byTestId('privacy-confirm'));
  await click(byTestId('privacy-submit'));
  expect(calls.find((c) => c.path === '/api/account/privacy-requests' && c.method === 'POST')?.body).toEqual({ type: 'erasure' });
  expect(byTestId('privacy-requests')?.textContent).toContain(t('privacy.statuspending'));
});

it('private account state is discarded when the verified session changes (logout / account switch)', async () => {
  currentSession = CUSTOMER_SESSION;
  stubFetch((path) => {
    if (path === '/api/account/addresses') {
      return currentSession === CUSTOMER_SESSION
        ? Response.json({ status: 'READY', addresses: [{ addressRef: 'a1', isDefault: true, lines: ['1 Synthetic Street'] }] })
        : apiError(401, 'unauthorized', 'ANONYMOUS');
    }
    return undefined;
  });
  let refresh: (() => Promise<void>) | null = null;
  const { useSession } = await import('../src/components/SessionProvider');
  function Grab(): null { refresh = useSession().refresh; return null; }
  await render(<><Grab /><AccountAddresses /></>);
  expect(byTestId('addresses-list')?.textContent).toContain('1 Synthetic Street');
  currentSession = ANON_SESSION;
  await act(async () => { await refresh!(); });
  await flush();
  expect(container.textContent).not.toContain('1 Synthetic Street');
  expect(byTestId('account-signed-out')).not.toBeNull();
});

it('header exposes a localized account entry and EN/FR/DE dictionaries are complete', async () => {
  stubFetch(() => undefined);
  await render(<AccountNavLink />);
  expect(byTestId('nav-account')?.getAttribute('href')).toBe('/account');
  for (const dict of [accountFr, accountDe]) {
    expect(Object.keys(dict).sort()).toEqual(Object.keys(accountEn).sort());
    for (const value of Object.values(dict)) expect(value.trim()).not.toBe('');
  }
  expect(t('nav.account', undefined, 'fr')).toBe('Compte');
  expect(t('nav.account', undefined, 'de')).toBe('Konto');
});
