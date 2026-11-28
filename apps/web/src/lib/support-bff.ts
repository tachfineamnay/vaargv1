import { assertSameOrigin, bffHost, bffJsonError, forwardToApi, newBffRequestId, readJsonBody, readVisitorCookie } from './bff';

/**
 * FL10 customer support BFF. Fixed API paths only; the visitor session cookie
 * is the sole credential (the API derives the verified customer from it).
 * Mutations require same-origin. No identity is accepted from the browser.
 */
const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const ROUTES: readonly { method: 'GET' | 'POST'; pattern: RegExp; api: (m: RegExpMatchArray) => string }[] = [
  { method: 'GET', pattern: /^$/, api: () => '/v1/account/support' },
  { method: 'POST', pattern: /^$/, api: () => '/v1/account/support' },
  { method: 'GET', pattern: /^proposals$/, api: () => '/v1/account/support/proposals' },
  { method: 'POST', pattern: /^proposals\/confirm$/, api: () => '/v1/account/support/proposals/confirm' },
  { method: 'GET', pattern: new RegExp(`^(${UUID})$`), api: (m) => `/v1/account/support/${m[1]}` },
  { method: 'POST', pattern: new RegExp(`^(${UUID})/(replies|escalate|reopen)$`), api: (m) => `/v1/account/support/${m[1]}/${m[2]}` },
];

export async function supportProxy(request: Request, segments: readonly string[]): Promise<Response> {
  const requestId = newBffRequestId();
  let host: string;
  try {
    host = bffHost(request);
  } catch {
    return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId);
  }
  if (new URL(request.url).search) return bffJsonError(400, 'bad_request', 'Invalid query', requestId);
  const path = segments.join('/');
  const route = ROUTES.find((r) => r.method === request.method && r.pattern.test(path));
  const match = route ? path.match(route.pattern) : null;
  if (!route || !match) return bffJsonError(404, 'not_found', 'Unknown support route', requestId);
  let body: unknown;
  if (route.method === 'POST') {
    try {
      assertSameOrigin(request);
    } catch (error) {
      return bffJsonError(403, 'forbidden', error instanceof Error ? error.message : 'Forbidden', requestId);
    }
    try {
      body = await readJsonBody(request);
    } catch (error) {
      return bffJsonError(400, 'bad_request', error instanceof Error ? error.message : 'Invalid body', requestId);
    }
  }
  return forwardToApi({ method: route.method, apiPath: route.api(match), host, ...(body === undefined ? {} : { body }), cookie: readVisitorCookie(request), requestId });
}
