import { beforeEach, describe, expect, it, vi } from 'vitest';

const catalog = vi.hoisted(() => ({ listProducts: vi.fn(), listCollections: vi.fn() }));
vi.mock('../src/lib/catalog', () => ({ createCatalogClient: () => catalog }));
vi.mock('../src/lib/seo', () => ({ absoluteBaseUrl: () => 'https://store.example' }));
vi.mock('../src/lib/storefront', () => ({ storefrontHost: async () => 'store.example' }));

import sitemap from '../src/app/sitemap';

describe('storefront sitemap', () => {
  beforeEach(() => {
    catalog.listProducts.mockReset();
    catalog.listCollections.mockReset();
  });

  it('includes subsequent catalog pages with safely encoded handles', async () => {
    catalog.listCollections.mockResolvedValue({ items: [{ handle: 'collection', updatedAt: '2026-01-01' }], nextCursor: null });
    catalog.listProducts
      .mockResolvedValueOnce({ items: [{ handle: 'first', updatedAt: '2026-01-01' }], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ items: [{ handle: 'second product', updatedAt: '2026-01-02' }], nextCursor: null });
    const urls = (await sitemap()).map((entry) => entry.url);
    expect(urls).toContain('https://store.example/products/first');
    expect(urls).toContain('https://store.example/products/second%20product');
    expect(urls).toContain('https://store.example/collections/collection');
    expect(catalog.listProducts).toHaveBeenLastCalledWith({ limit: '50', cursor: 'page-2' });
  });

  it('keeps products when collection retrieval fails', async () => {
    catalog.listCollections.mockRejectedValue(new Error('Unavailable'));
    catalog.listProducts.mockResolvedValue({ items: [{ handle: 'first', updatedAt: '2026-01-01' }], nextCursor: null });
    expect((await sitemap()).map((entry) => entry.url)).toContain('https://store.example/products/first');
  });
});
