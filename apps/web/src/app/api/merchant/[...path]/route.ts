import { merchantProxy } from '../../../../lib/merchant-bff';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** FL10 merchant workspace BFF (closed route allowlist; merchant cookie only). */
async function handler(request: Request, context: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await context.params;
  return merchantProxy(request, path);
}

export const GET = handler;
export const POST = handler;
