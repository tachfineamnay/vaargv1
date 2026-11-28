import { accountPersonalizationRequestSchema } from '@vaarg/shared';
import { accountProxy } from '../../../../lib/account-bff';

export const runtime = 'nodejs';

/** Explicit personalization grant/withdrawal (never implied by purchase or login). */
export async function POST(request: Request): Promise<Response> {
  return accountProxy(request, { method: 'POST', apiPath: '/v1/account/personalization', body: accountPersonalizationRequestSchema });
}
