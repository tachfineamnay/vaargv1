import { bffHost, bffJsonError, forwardToApi, newBffRequestId } from '../../../../../lib/bff';

export const runtime = 'nodejs';

const tokenPattern = /^[A-Za-z0-9_-]{20,256}$/;

export async function GET(request: Request): Promise<Response> {
  const requestId = newBffRequestId();
  const token = new URL(request.url).searchParams.get('token') ?? '';
  if (!tokenPattern.test(token)) return bffJsonError(400, 'bad_request', 'Invalid confirmation link', requestId);
  try {
    const response = await forwardToApi({ method: 'GET', apiPath: `/v1/marketing/optin/confirm?token=${token}`, host: bffHost(request), cookie: null, requestId });
    response.headers.set('referrer-policy', 'no-referrer');
    return response;
  } catch {
    return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId);
  }
}

export async function POST(request: Request): Promise<Response> {
  const requestId = newBffRequestId();
  const contentType = request.headers.get('content-type')?.toLowerCase() ?? '';
  let token: string | null = null;
  if (contentType.startsWith('application/x-www-form-urlencoded')) {
    const raw = await request.text();
    if (raw.length > 2048) return bffJsonError(400, 'bad_request', 'Invalid confirmation request', requestId);
    token = new URLSearchParams(raw).get('token');
  } else if (contentType.startsWith('application/json')) {
    try {
      const json = (await request.json()) as Record<string, unknown>;
      token = typeof json.token === 'string' ? json.token : null;
    } catch {
      return bffJsonError(400, 'bad_request', 'Invalid confirmation request', requestId);
    }
  } else {
    return bffJsonError(415, 'bad_request', 'Invalid confirmation request', requestId);
  }
  if (!token || !tokenPattern.test(token)) return bffJsonError(400, 'bad_request', 'Invalid confirmation link', requestId);
  try {
    const response = await forwardToApi({ method: 'POST', apiPath: '/v1/marketing/optin/confirm', host: bffHost(request), body: { token }, cookie: null, requestId });
    response.headers.set('referrer-policy', 'no-referrer');
    return response;
  } catch {
    return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId);
  }
}
