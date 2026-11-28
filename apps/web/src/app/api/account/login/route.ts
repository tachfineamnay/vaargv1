import { accountLoginRequestSchema } from '@vaarg/shared';
import { accountProxy } from '../../../../lib/account-bff';

export const runtime = 'nodejs';

/** Start Shopify Customer Account login (Authorization Code + PKCE). Returns the provider URL. */
export async function POST(request: Request): Promise<Response> {
  return accountProxy(request, { method: 'POST', apiPath: '/v1/account/login', body: accountLoginRequestSchema });
}
