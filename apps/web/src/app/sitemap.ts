import type { MetadataRoute } from 'next';
import { createCatalogClient } from '../lib/catalog';
import { tenantOrigin } from '../lib/seo';
import { storefrontHost } from '../lib/storefront';

export const dynamic = 'force-dynamic';
export const revalidate = 3600;

type CatalogPage = { items: { handle: string; updatedAt: string }[]; nextCursor: string | null };

/** The sitemap never exceeds the 50,000 URL limit of the protocol. */
const MAX_URLS = 49_998;

async function catalogEntries(
  list: (query: { limit: string; cursor?: string }) => Promise<CatalogPage>,
  origin: string,
  path: 'products' | 'collections',
): Promise<MetadataRoute.Sitemap> {
  const entries: MetadataRoute.Sitemap = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  // One page holds 100 entries; the cap keeps a large catalog bounded while
  // leaving room for the static routes.
  for (let page = 0; page < 500 && entries.length < MAX_URLS; page++) {
    let result: CatalogPage;
    try {
      result = await list({ limit: '100', ...(cursor ? { cursor } : {}) });
    } catch {
      break;
    }
    for (const item of result.items.slice(0, MAX_URLS - entries.length)) {
      entries.push({
        url: new URL(`/${path}/${encodeURIComponent(item.handle)}`, origin).toString(),
        lastModified: item.updatedAt,
        changeFrequency: 'weekly',
        priority: path === 'collections' ? 0.6 : 0.5,
      });
    }
    if (!result.nextCursor || cursors.has(result.nextCursor)) break;
    cursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  return entries;
}

/**
 * Sitemap from verified catalog data. The tenant origin comes from the
 * verified request host (never a global base URL), and the catalog is only
 * walked when the provider reports a synchronized catalog — an unsynced store
 * publishes the static browse surfaces instead of hammering the API.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const host = await storefrontHost().catch(() => null);
  const origin = tenantOrigin(host);
  if (!origin) return [];
  const entries: MetadataRoute.Sitemap = [
    { url: new URL('/', origin).toString(), changeFrequency: 'daily', priority: 1 },
    { url: new URL('/collections', origin).toString(), changeFrequency: 'daily', priority: 0.8 },
    { url: new URL('/products', origin).toString(), changeFrequency: 'daily', priority: 0.8 },
    { url: new URL('/search', origin).toString(), changeFrequency: 'weekly', priority: 0.4 },
  ];
  try {
    const client = createCatalogClient(host!);
    const status = await client.getCatalogStatus();
    if (status.status === 'NOT_CONFIGURED' || status.status === 'NOT_SYNCED') return entries;
    const [collections, products] = await Promise.all([
      catalogEntries(client.listCollections, origin, 'collections'),
      catalogEntries(client.listProducts, origin, 'products'),
    ]);
    entries.push(...collections, ...products);
  } catch {
    // The API is unreachable: the static browse surfaces keep the file valid.
  }
  return entries;
}
