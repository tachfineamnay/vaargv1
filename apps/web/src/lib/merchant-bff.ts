import { assertSameOrigin, bffHost, bffJsonError, forwardToApi, newBffRequestId, readJsonBody } from './bff';

/**
 * FL10 merchant BFF: a closed allowlist of (method, path pattern) → fixed API
 * path. Only the HttpOnly merchant session cookie is forwarded (never the
 * visitor cookie: separate auth planes). Path parameters are validated
 * (UUID), query keys are allowlisted and bounded, mutations require
 * same-origin, and bodies are size-limited JSON. Authorization itself is
 * enforced by the API (RBAC + purpose + store ownership) — never here.
 */
export const MERCHANT_SESSION_COOKIE = 'vaarg_merchant_session';
const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

interface MerchantRoute {
  method: 'GET' | 'POST';
  pattern: RegExp;
  api: (match: RegExpMatchArray) => string;
  query?: readonly string[];
  body?: boolean;
}

const r = (method: 'GET' | 'POST', path: string, api: (m: RegExpMatchArray) => string, extra: Partial<MerchantRoute> = {}): MerchantRoute => ({
  method,
  pattern: new RegExp(`^${path}$`),
  api,
  ...(method === 'POST' ? { body: true } : {}),
  ...extra,
});

export const MERCHANT_ROUTES: readonly MerchantRoute[] = [
  r('POST', 'auth/login', () => '/v1/merchant/auth/login'),
  r('POST', 'auth/invitations/accept', () => '/v1/merchant/auth/invitations/accept'),
  r('POST', 'auth/logout', () => '/v1/merchant/auth/logout', { body: false }),
  r('GET', 'workspace', () => '/v1/merchant/workspace'),
  r('GET', 'dashboard', () => '/v1/merchant/dashboard', { query: ['from', 'to', 'currency'] }),
  r('GET', 'catalog/products', () => '/v1/merchant/catalog/products', { query: ['q', 'cursor', 'limit', 'available', 'collection', 'sort'] }),
  r('GET', 'catalog/products/([a-zA-Z0-9][a-zA-Z0-9-]{0,254})', (m) => `/v1/merchant/catalog/products/${m[1]}`),
  r('GET', 'catalog/collections', () => '/v1/merchant/catalog/collections', { query: ['q', 'cursor', 'limit'] }),
  r('GET', 'catalog/status', () => '/v1/merchant/catalog/status'),
  r('GET', 'catalog/sync', () => '/v1/merchant/catalog/sync'),
  r('POST', 'catalog/sync', () => '/v1/merchant/catalog/sync', { body: false }),
  r('POST', 'catalog/sync/step', () => '/v1/merchant/catalog/sync/step', { body: false }),
  r('GET', 'customers', () => '/v1/merchant/customers', {
    query: ['q', 'lifecycle', 'language', 'currency', 'minNet', 'personalization', 'marketingEmail', 'segmentId', 'sort', 'limit', 'cursor'],
  }),
  r('GET', `customers/(${UUID})`, (m) => `/v1/merchant/customers/${m[1]}`),
  r('GET', `customers/(${UUID})/orders`, (m) => `/v1/merchant/customers/${m[1]}/orders`, { query: ['cursor'] }),
  r('POST', `customers/(${UUID})/notes`, (m) => `/v1/merchant/customers/${m[1]}/notes`),
  r('GET', 'segments', () => '/v1/merchant/segments', { query: ['archived'] }),
  r('POST', 'segments', () => '/v1/merchant/segments'),
  r('POST', 'segments/preview', () => '/v1/merchant/segments/preview'),
  r('GET', `segments/(${UUID})`, (m) => `/v1/merchant/segments/${m[1]}`),
  r('POST', `segments/(${UUID})/revisions`, (m) => `/v1/merchant/segments/${m[1]}/revisions`),
  r('POST', `segments/(${UUID})/archive`, (m) => `/v1/merchant/segments/${m[1]}/archive`),
  r('POST', `segments/(${UUID})/evaluate`, (m) => `/v1/merchant/segments/${m[1]}/evaluate`, { body: false }),
  r('GET', `segments/(${UUID})/audience`, (m) => `/v1/merchant/segments/${m[1]}/audience`),
  r('GET', 'support/cases', () => '/v1/merchant/support/cases', { query: ['status', 'priority', 'category', 'assignee', 'escalated', 'q', 'customerId', 'limit', 'cursor'] }),
  r('POST', 'support/cases', () => '/v1/merchant/support/cases'),
  r('GET', `support/cases/(${UUID})`, (m) => `/v1/merchant/support/cases/${m[1]}`),
  r('POST', `support/cases/(${UUID})/(replies|notes|transition|assign|update)`, (m) => `/v1/merchant/support/cases/${m[1]}/${m[2]}`),
  r('GET', 'settings', () => '/v1/merchant/settings'),
  r('GET', 'storefront', () => '/v1/merchant/storefront'),
  r('GET', `storefront/revisions/([1-9][0-9]{0,8})`, (m) => `/v1/merchant/storefront/revisions/${m[1]}`),
  r('POST', 'storefront/drafts', () => '/v1/merchant/storefront/drafts'),
  r('POST', 'storefront/([1-9][0-9]{0,8})/publish', (m) => `/v1/merchant/storefront/${m[1]}/publish`),
  r('GET', 'settings/store', () => '/v1/merchant/settings/store'),
  r('POST', 'settings/store', () => '/v1/merchant/settings/store'),
  r('GET', 'settings/shopify', () => '/v1/merchant/settings/shopify'),
  r('POST', 'settings/shopify', () => '/v1/merchant/settings/shopify'),
  r('POST', 'settings/shopify/install', () => '/v1/merchant/settings/shopify/install'),
  r('POST', 'settings/shopify/customer-account', () => '/v1/merchant/settings/shopify/customer-account'),
  r('POST', 'settings/shopify/verify', () => '/v1/merchant/settings/shopify/verify', { body: false }),
  r('POST', 'settings/shopify/refresh', () => '/v1/merchant/settings/shopify/refresh', { body: false }),
  r('POST', 'settings/shopify/webhooks/reconcile', () => '/v1/merchant/settings/shopify/webhooks/reconcile', { body: false }),
  r('POST', 'settings/shopify/rotate-vault', () => '/v1/merchant/settings/shopify/rotate-vault', { body: false }),
  r('POST', 'settings/shopify/disconnect', () => '/v1/merchant/settings/shopify/disconnect', { body: false }),
  r('GET', 'settings/woocommerce', () => '/v1/merchant/settings/woocommerce'),
  r('GET', 'settings/woocommerce/bridge/manifest', () => '/v1/merchant/settings/woocommerce/bridge/manifest'),
  r('GET', 'settings/woocommerce/bridge/plugin', () => '/v1/merchant/settings/woocommerce/bridge/plugin'),
  r('POST', 'settings/woocommerce', () => '/v1/merchant/settings/woocommerce'),
  r('POST', 'settings/woocommerce/verify', () => '/v1/merchant/settings/woocommerce/verify', { body: false }),
  r('POST', 'settings/woocommerce/disconnect', () => '/v1/merchant/settings/woocommerce/disconnect', { body: false }),
  r('GET', 'diagnostics', () => '/v1/merchant/diagnostics'),
  r('POST', 'diagnostics/reconcile', () => '/v1/merchant/diagnostics/reconcile'),
  r('GET', 'settings/limits', () => '/v1/merchant/settings/limits'),
  r('POST', 'settings/limits', () => '/v1/merchant/settings/limits'),
  r('GET', 'settings/team', () => '/v1/merchant/settings/team'),
  r('GET', 'settings/team/manage', () => '/v1/merchant/settings/team/manage'),
  r('POST', 'settings/team/invitations', () => '/v1/merchant/settings/team/invitations'),
  r('GET', 'settings/team/invitations', () => '/v1/merchant/settings/team/invitations'),
  r('POST', `settings/team/invitations/(${UUID})/revoke`, (m) => `/v1/merchant/settings/team/invitations/${m[1]}/revoke`, { body: false }),
  r('POST', `settings/team/(${UUID})/status`, (m) => `/v1/merchant/settings/team/${m[1]}/status`),
  r('GET', 'settings/policies', () => '/v1/merchant/settings/policies'),
  r('POST', 'settings/policies', () => '/v1/merchant/settings/policies'),
  r('POST', `settings/policies/(${UUID})/(verify|archive)`, (m) => `/v1/merchant/settings/policies/${m[1]}/${m[2]}`),
  // FL11 — Campaign Studio.
  r('GET', 'campaigns', () => '/v1/marketing/campaigns'),
  r('POST', 'campaigns', () => '/v1/marketing/campaigns'),
  r('GET', `campaigns/(${UUID})`, (m) => `/v1/marketing/campaigns/${m[1]}`),
  r('POST', `campaigns/(${UUID})`, (m) => `/v1/marketing/campaigns/${m[1]}`),
  r('POST', `campaigns/(${UUID})/content`, (m) => `/v1/marketing/campaigns/${m[1]}/content`),
  r('POST', `campaigns/(${UUID})/prepare`, (m) => `/v1/marketing/campaigns/${m[1]}/prepare`, { body: false }),
  r('GET', `campaigns/(${UUID})/recipients`, (m) => `/v1/marketing/campaigns/${m[1]}/recipients`, { query: ['cursor'] }),
  r('GET', `campaigns/(${UUID})/metrics`, (m) => `/v1/marketing/campaigns/${m[1]}/metrics`),
  r('POST', `campaigns/(${UUID})/approvals`, (m) => `/v1/marketing/campaigns/${m[1]}/approvals`),
  r('POST', `campaigns/(${UUID})/schedule`, (m) => `/v1/marketing/campaigns/${m[1]}/schedule`),
  r('POST', `campaigns/(${UUID})/cancel`, (m) => `/v1/marketing/campaigns/${m[1]}/cancel`),
  r('POST', `campaigns/(${UUID})/dispatch`, (m) => `/v1/marketing/campaigns/${m[1]}/dispatch`, { body: false }),
  r('POST', `campaigns/(${UUID})/test-send`, (m) => `/v1/marketing/campaigns/${m[1]}/test-send`),
  r('GET', `campaigns/(${UUID})/preview`, (m) => `/v1/marketing/campaigns/${m[1]}/preview`, { query: ['revision'] }),
  // Dynamic store management (own storefront: domains, markets, onboarding).
  r('POST', 'auth/register', () => '/v1/merchant/register'),
  r('GET', 'stores', () => '/v1/merchant/stores'),
  r('GET', 'stores/domains', () => '/v1/merchant/stores/domains'),
  r('POST', 'stores/domains', () => '/v1/merchant/stores/domains'),
  r('POST', `stores/domains/(${UUID})/verify`, (m) => `/v1/merchant/stores/domains/${m[1]}/verify`),
  r('GET', 'stores/markets', () => '/v1/merchant/stores/markets'),
  r('POST', 'stores/markets', () => '/v1/merchant/stores/markets'),
  r('GET', 'stores/onboarding', () => '/v1/merchant/stores/onboarding'),
  r('POST', 'stores/onboarding/step', () => '/v1/merchant/stores/onboarding/step'),
  r('POST', 'stores/onboarding/complete', () => '/v1/merchant/stores/onboarding/complete'),
];

/** Extract only the merchant session cookie as `name=value`. */
export function readMerchantCookie(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== MERCHANT_SESSION_COOKIE) continue;
    const value = part.slice(separator + 1).trim();
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? `${MERCHANT_SESSION_COOKIE}=${value}` : null;
  }
  return null;
}

export function resolveMerchantRoute(method: string, segments: readonly string[]): { route: MerchantRoute; apiPath: string } | null {
  const path = segments.join('/');
  if (path.length > 200 || segments.some((s) => s === '..' || s === '.' || s.length === 0)) return null;
  for (const route of MERCHANT_ROUTES) {
    if (route.method !== method) continue;
    const match = path.match(route.pattern);
    if (match) return { route, apiPath: route.api(match) };
  }
  return null;
}

/** Control characters are rejected without a literal control-character range. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function buildQuery(url: URL, allowed: readonly string[] | undefined): string | null {
  const params = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    if (!allowed?.includes(key)) return null;
    if (value.length > (key === 'cursor' ? 500 : 400) || (key === 'q' ? hasControlCharacter(value) : !/^[A-Za-z0-9#:._+\-=]*$/.test(value))) return null;
    params.append(key, value);
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

export async function merchantProxy(request: Request, segments: readonly string[]): Promise<Response> {
  const requestId = newBffRequestId();
  let host: string;
  try {
    host = bffHost(request);
  } catch {
    return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId);
  }
  const resolved = resolveMerchantRoute(request.method, segments);
  if (!resolved) return bffJsonError(404, 'not_found', 'Unknown merchant route', requestId);
  const query = buildQuery(new URL(request.url), resolved.route.query);
  if (query === null) return bffJsonError(400, 'bad_request', 'Invalid query', requestId);
  let body: unknown;
  if (resolved.route.method === 'POST') {
    try {
      assertSameOrigin(request);
    } catch (error) {
      return bffJsonError(403, 'forbidden', error instanceof Error ? error.message : 'Forbidden', requestId);
    }
    if (resolved.route.body) {
      try {
        body = await readJsonBody(request);
      } catch (error) {
        return bffJsonError(400, 'bad_request', error instanceof Error ? error.message : 'Invalid body', requestId);
      }
    }
  }
  return forwardToApi({
    method: resolved.route.method,
    apiPath: `${resolved.apiPath}${query}`,
    host,
    ...(body === undefined ? {} : { body }),
    cookie: readMerchantCookie(request),
    requestId,
  });
}
