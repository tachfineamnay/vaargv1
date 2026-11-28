import { accountCallbackRequestSchema } from '@vaarg/shared';
import { accountProxy } from '../../../../lib/account-bff';

export const runtime = 'nodejs';

/**
 * OAuth callback relay: `code` + `state` are verified server-side against
 * the flow bound to this visitor session. The rotated session cookie is
 * relayed back to the browser.
 */
export async function POST(request: Request): Promise<Response> {
  return accountProxy(request, { method: 'POST', apiPath: '/v1/account/callback', body: accountCallbackRequestSchema });
}
