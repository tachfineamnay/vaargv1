import { cartCreateRequestSchema } from '@vaarg/shared';
import { assertSameOrigin, bffHost, bffJsonError, forwardToApi, newBffRequestId, readIdempotencyKey, readJsonBody, readVisitorCookie } from '../../../lib/bff';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  const requestId = newBffRequestId();
  if (new URL(request.url).search) return bffJsonError(400, 'bad_request', 'Invalid cart request', requestId);
  let host: string;
  try { host = bffHost(request); } catch { return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId); }
  return forwardToApi({ method: 'GET', apiPath: '/v1/cart', host, cookie: readVisitorCookie(request), requestId });
}

export async function POST(request: Request): Promise<Response> {
  const requestId = newBffRequestId();
  if (new URL(request.url).search) return bffJsonError(400, 'bad_request', 'Invalid cart request', requestId);
  let host: string;
  try { host = bffHost(request); } catch { return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId); }
  try { assertSameOrigin(request); } catch { return bffJsonError(403, 'forbidden', 'Same-origin request required', requestId); }
  const key = readIdempotencyKey(request);
  if (!key) return bffJsonError(400, 'bad_request', 'Idempotency key required', requestId);
  let raw: unknown;
  try { raw = await readJsonBody(request); } catch { return bffJsonError(400, 'bad_request', 'Invalid request body', requestId); }
  const parsed = cartCreateRequestSchema.safeParse(raw);
  if (!parsed.success) return bffJsonError(400, 'bad_request', 'Invalid cart request', requestId);
  return forwardToApi({ method: 'POST', apiPath: '/v1/cart', host, body: parsed.data, cookie: readVisitorCookie(request), idempotencyKey: key, requestId, timeoutMs: 30000 });
}
