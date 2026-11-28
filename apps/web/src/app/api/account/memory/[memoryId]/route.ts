import { accountMemoryIdParamSchema } from '@vaarg/shared';
import { accountProxy, invalidParam } from '../../../../../lib/account-bff';

export const runtime = 'nodejs';

export async function DELETE(request: Request, { params }: { params: Promise<{ memoryId: string }> }): Promise<Response> {
  const { memoryId } = await params;
  const parsed = accountMemoryIdParamSchema.safeParse(memoryId);
  if (!parsed.success) return invalidParam('Invalid memory id');
  return accountProxy(request, { method: 'DELETE', apiPath: `/v1/account/memory/${parsed.data}` });
}
