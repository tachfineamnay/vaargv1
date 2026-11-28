import {
  assertSameOrigin,
  bffHost,
  bffJsonError,
  forwardToApi,
  newBffRequestId,
  readJsonBody,
  readVisitorCookie,
} from './bff';

/**
 * FL09 customer-account BFF: fixed API paths only, strict body validation
 * with the shared contracts, same-origin enforcement on every mutation and
 * session-cookie-only forwarding. Identity is never accepted from the
 * browser; the API resolves the verified customer from the session.
 */
export interface BodySchema<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
}

export async function accountProxy<T = never>(
  request: Request,
  options: {
    method: 'GET' | 'POST' | 'DELETE';
    apiPath: string;
    body?: BodySchema<T>;
  },
): Promise<Response> {
  const requestId = newBffRequestId();
  let host: string;
  try {
    host = bffHost(request);
  } catch {
    return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId);
  }
  if (options.method !== 'GET') {
    try {
      assertSameOrigin(request);
    } catch (error) {
      return bffJsonError(403, 'forbidden', error instanceof Error ? error.message : 'Forbidden', requestId);
    }
  }
  let body: unknown;
  if (options.body) {
    let raw: unknown;
    try {
      raw = await readJsonBody(request);
    } catch (error) {
      return bffJsonError(400, 'bad_request', error instanceof Error ? error.message : 'Invalid body', requestId);
    }
    const parsed = options.body.safeParse(raw);
    if (!parsed.success) return bffJsonError(400, 'bad_request', 'Invalid account request', requestId);
    body = parsed.data;
  }
  return forwardToApi({
    method: options.method,
    apiPath: options.apiPath,
    host,
    ...(body === undefined ? {} : { body }),
    cookie: readVisitorCookie(request),
    requestId,
  });
}

export function invalidParam(message: string): Response {
  return bffJsonError(400, 'bad_request', message, newBffRequestId());
}
