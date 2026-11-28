import { accountDeclarePreferenceRequestSchema } from '@vaarg/shared';
import { accountProxy } from '../../../../lib/account-bff';

export const runtime = 'nodejs';

/** The customer's own memory records (with provenance/subject/expiry). */
export async function GET(request: Request): Promise<Response> {
  return accountProxy(request, { method: 'GET', apiPath: '/v1/account/memory' });
}

/** Explicit declaration (DECLARED provenance; wins over inferred memory). */
export async function POST(request: Request): Promise<Response> {
  return accountProxy(request, { method: 'POST', apiPath: '/v1/account/memory', body: accountDeclarePreferenceRequestSchema });
}
