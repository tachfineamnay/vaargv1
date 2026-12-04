import { NextResponse, type NextRequest } from 'next/server';
import { forwardRequest } from '../../../../../../lib/transport';
import { storefrontOrigin } from '../../../../../../lib/host';

/**
 * Shopify OAuth callback target.
 *
 * Shopify redirects the merchant here. The raw query string is forwarded
 * unchanged to the API, which verifies the HMAC over the sorted parameters and
 * consumes the single-use state. The browser is then sent back to the studio
 * with a stable status, never with provider payloads.
 */
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<Response> {
  const rawQuery = request.nextUrl.search.replace(/^\?/, '');
  const host = request.headers.get('host') ?? '';
  const target = new URL('/merchant/settings', request.nextUrl.origin);
  try {
    const response = await forwardRequest({
      method: 'GET',
      path: `/v1/merchant/settings/shopify/oauth/callback${rawQuery ? `?${rawQuery}` : ''}`,
      host,
      cookie: null,
      origin: storefrontOrigin(host),
      requestId: `shopify-oauth-${Date.now().toString(36)}`,
    });
    target.searchParams.set('shopify', response.status >= 200 && response.status < 300 ? 'connected' : 'error');
  } catch {
    target.searchParams.set('shopify', 'error');
  }
  return NextResponse.redirect(target);
}
