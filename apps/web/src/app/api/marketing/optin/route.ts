import { bffHost, bffJsonError, forwardToApi, newBffRequestId } from '../../../../lib/bff';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const requestId = newBffRequestId();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return bffJsonError(400, 'bad_request', 'Invalid opt-in request', requestId);
  }
  try {
    const response = await forwardToApi({ method: 'POST', apiPath: '/v1/marketing/optin', host: bffHost(request), body, cookie: null, requestId });
    response.headers.set('referrer-policy', 'no-referrer');
    return response;
  } catch {
    return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId);
  }
}
