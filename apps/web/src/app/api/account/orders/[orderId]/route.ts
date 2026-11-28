import { accountOrderIdParamSchema } from '@vaarg/shared';
import { accountProxy, invalidParam } from '../../../../../lib/account-bff';

export const runtime = 'nodejs';

/** Verified order detail / tracking. A foreign order resolves to 404 at the provider. */
export async function GET(request: Request, { params }: { params: Promise<{ orderId: string }> }): Promise<Response> {
  const { orderId } = await params;
  const parsed = accountOrderIdParamSchema.safeParse(orderId);
  if (!parsed.success) return invalidParam('Invalid order id');
  return accountProxy(request, { method: 'GET', apiPath: `/v1/account/orders/${parsed.data}` });
}
