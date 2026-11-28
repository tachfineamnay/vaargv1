import { accountOrdersQuerySchema } from '@vaarg/shared';
import { accountProxy, invalidParam } from '../../../../lib/account-bff';

export const runtime = 'nodejs';

/** Verified order list (Customer Account API, the customer's own authorization). */
export async function GET(request: Request): Promise<Response> {
  const after = new URL(request.url).searchParams.get('after');
  const parsed = accountOrdersQuerySchema.safeParse(after ? { after } : {});
  if (!parsed.success) return invalidParam('Invalid cursor');
  const query = parsed.data.after ? `?after=${encodeURIComponent(parsed.data.after)}` : '';
  return accountProxy(request, { method: 'GET', apiPath: `/v1/account/orders${query}` });
}
