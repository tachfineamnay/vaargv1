import { accountProxy } from '../../../lib/account-bff';

export const runtime = 'nodejs';

/** Account overview (state: NOT_CONFIGURED | ANONYMOUS | AUTHENTICATED | REAUTH_REQUIRED). */
export async function GET(request: Request): Promise<Response> {
  return accountProxy(request, { method: 'GET', apiPath: '/v1/account' });
}
