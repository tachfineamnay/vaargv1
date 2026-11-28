import { supportProxy } from '../../../../../lib/support-bff';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** FL10 customer support BFF (closed allowlist; visitor session cookie only). */
async function handler(request: Request, context: { params: Promise<{ path?: string[] }> }): Promise<Response> {
  const { path } = await context.params;
  return supportProxy(request, path ?? []);
}

export const GET = handler;
export const POST = handler;
