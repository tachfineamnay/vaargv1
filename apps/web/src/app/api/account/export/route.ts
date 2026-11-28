import { accountProxy } from '../../../../lib/account-bff';

export const runtime = 'nodejs';

/** Data export (access request recorded server-side). */
export async function GET(request: Request): Promise<Response> {
  return accountProxy(request, { method: 'GET', apiPath: '/v1/account/export' });
}
