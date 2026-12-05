import type { MetadataRoute } from 'next';
import { tenantOrigin } from '../lib/seo';
import { storefrontHost } from '../lib/storefront';

export const dynamic = 'force-dynamic';

/**
 * Robots rules for the tenant behind the request host. Private surfaces
 * (merchant studio, accounts, APIs, health) are never indexed, and the sitemap
 * points at the verified tenant origin.
 */
export default async function robots(): Promise<MetadataRoute.Robots> {
  const origin = tenantOrigin(await storefrontHost().catch(() => null));
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/', '/health/', '/merchant/', '/account/', '/join', '/salon-prive'],
      },
    ],
    ...(origin ? { sitemap: new URL('/sitemap.xml', origin).toString() } : {}),
  };
}
