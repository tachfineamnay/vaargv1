import { accountProxy } from '../../../../lib/account-bff';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  return accountProxy(request, { method: 'POST', apiPath: '/v1/account/logout' });
}
