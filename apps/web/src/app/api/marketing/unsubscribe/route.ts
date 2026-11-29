import { bffHost, bffJsonError, forwardToApi, newBffRequestId } from '../../../../lib/bff';

export const runtime = 'nodejs';

const tokenPattern = /^[A-Za-z0-9_-]{20,256}$/;

export async function GET(request: Request): Promise<Response> {
  const requestId = newBffRequestId();
  const token = new URL(request.url).searchParams.get('token') ?? '';
  if (!tokenPattern.test(token)) return bffJsonError(400, 'bad_request', 'Invalid unsubscribe link', requestId);
  try {
    const response = await forwardToApi({ method: 'GET', apiPath: `/v1/marketing/unsubscribe?token=${token}`, host: bffHost(request), cookie: null, requestId });
    response.headers.set('referrer-policy', 'no-referrer');
    return response;
  } catch {
    return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId);
  }
}

export async function POST(request: Request): Promise<Response> {
  const requestId = newBffRequestId();
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    return bffJsonError(415, 'bad_request', 'Invalid unsubscribe request', requestId);
  }
  const body = await request.text();
  if (body.length > 2048) return bffJsonError(400, 'bad_request', 'Invalid unsubscribe request', requestId);
  const form = new URLSearchParams(body);
  const queryToken = new URL(request.url).searchParams.get('token');
  const oneClick = form.get('List-Unsubscribe') === 'One-Click';
  const token = oneClick ? queryToken : form.get('token');
  if (!token || !tokenPattern.test(token)) return bffJsonError(400, 'bad_request', 'Invalid unsubscribe link', requestId);
  try {
    const response = await forwardToApi({ method: 'POST', apiPath: '/v1/marketing/unsubscribe', host: bffHost(request), body: { token }, cookie: null, requestId });
    response.headers.set('referrer-policy', 'no-referrer');
    return response;
  } catch {
    return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId);
  }
}
