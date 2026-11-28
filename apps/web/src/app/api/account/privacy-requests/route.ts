import { accountPrivacyRequestSchema } from '@vaarg/shared';
import { accountProxy } from '../../../../lib/account-bff';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  return accountProxy(request, { method: 'GET', apiPath: '/v1/account/privacy-requests' });
}

/** Erasure / rectification / objection request entry point. */
export async function POST(request: Request): Promise<Response> {
  return accountProxy(request, { method: 'POST', apiPath: '/v1/account/privacy-requests', body: accountPrivacyRequestSchema });
}
