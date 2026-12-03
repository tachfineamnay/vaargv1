import type { MetadataRoute } from 'next';
import { createCatalogClient } from '../lib/catalog';
import { absoluteBaseUrl } from '../lib/seo';
import { storefrontHost } from '../lib/storefront';

export const dynamic = 'force-dynamic';

type CatalogPage = { items: { handle: string; updatedAt: string }[]; nextCursor: string | null };

async function catalogEntries(
  list: (query: { limit: string; cursor?: string }) => Promise<CatalogPage>,
  base: string,
  path: 'products' | 'collections',
): Promise<MetadataRoute.Sitemap> {
  const entries: MetadataRoute.Sitemap = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  // Leave room for both catalog types and static routes within the 50,000 URL sitemap limit.
  for (let page = 0; page < 500 && entries.length < 24998; page++) {
    let result: CatalogPage;
    try {
      result = await list({ limit: '50', ...(cursor ? { cursor } : {}) });
    } catch {
      break;
    }
    for (const item of result.items.slice(0, 24998 - entries.length)) {
      entries.push({
        url: new URL(`/${path}/${encodeURIComponent(item.handle)}`, base).toString(),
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
 * Sitemap from verified catalog data; when the API is unreachable it falls
 * back to the static browse surfaces so the file always stays valid.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const base = absoluteBaseUrl() ?? 'http://localhost:3000';
  const entries: MetadataRoute.Sitemap = [
    { url: new URL('/', base).toString(), changeFrequency: 'daily', priority: 1 },
    { url: new URL('/collections', base).toString(), changeFrequency: 'daily', priority: 0.8 },
    { url: new URL('/products', base).toString(), changeFrequency: 'daily', priority: 0.8 },
    { url: new URL('/search', base).toString(), changeFrequency: 'weekly', priority: 0.4 },
  ];
  try {
    const host = await storefrontHost();
    const client = createCatalogClient(host);
    const [collections, products] = await Promise.all([
      catalogEntries(client.listCollections, base, 'collections'),
      catalogEntries(client.listProducts, base, 'products'),
    ]);
    entries.push(...collections, ...products);
  } catch {
    // Static entries only — build/runtime without API access stays valid.
  }
  return entries;
}
