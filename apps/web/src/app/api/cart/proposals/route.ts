import {
  bffHost,
  bffJsonError,
  forwardToApi,
  newBffRequestId,
  readVisitorCookie,
} from '../../../../lib/bff';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  const requestId = newBffRequestId();
  if (new URL(request.url).search)
    return bffJsonError(400, 'bad_request', 'Invalid cart request', requestId);
  let host: string;
  try {
    host = bffHost(request);
  } catch {
    return bffJsonError(400, 'bad_request', 'Invalid storefront host', requestId);
  }
  return forwardToApi({
    method: 'GET',
    apiPath: '/v1/cart/proposals',
    host,
    cookie: readVisitorCookie(request),
    requestId,
  });
}
