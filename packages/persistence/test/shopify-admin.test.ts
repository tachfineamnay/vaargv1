import { describe, expect, it, vi } from 'vitest';
import { createShopifyAdminCatalog, readShopifyGrantedScopes } from '../src/commerce/shopify-admin.js';
import { CommerceError } from '../src/commerce/shopify.js';

const config = { domain: 'acme.myshopify.com', accessToken: 'shpat_token' };
const context = { country: 'FR', language: 'FR' };

function productNode(currency = 'EUR') {
  return {
    id: 'gid://shopify/Product/1',
    handle: 'running-shoe',
    title: 'Running shoe',
    description: 'A shoe',
    productType: 'Shoes',
    vendor: 'VAARG',
    tags: ['new'],
    status: 'ACTIVE',
    updatedAt: '2026-10-01T10:00:00Z',
    publishedAt: '2026-09-01T10:00:00Z',
    variants: {
      nodes: [
        {
          id: 'gid://shopify/ProductVariant/1',
          title: '42',
          sku: 'SKU-1',
          availableForSale: true,
          position: 1,
          selectedOptions: [{ name: 'Size', value: '42' }],
          inventoryQuantity: 7,
          contextualPricing: {
            price: { amount: '49.90', currencyCode: currency },
            compareAtPrice: { amount: '59.90', currencyCode: currency },
          },
          image: { url: 'https://cdn.example.com/shoe.png', altText: 'Shoe' },
        },
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
    media: {
      nodes: [
        {
          __typename: 'MediaImage',
          id: 'gid://shopify/MediaImage/1',
          mediaContentType: 'IMAGE',
          alt: 'Shoe',
          previewImage: { url: 'https://cdn.example.com/shoe.png', altText: 'Shoe' },
          image: { url: 'https://cdn.example.com/shoe.png', altText: 'Shoe' },
        },
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  };
}

function graphResponse(data: unknown): Response {
  return new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('Shopify Admin catalog adapter', () => {
  it('maps products, variants, inventory and contextual prices', async () => {
    const fetcher = vi.fn(async () => graphResponse({ products: { nodes: [productNode()], pageInfo: { hasNextPage: false, endCursor: null } } }));
    const adapter = createShopifyAdminCatalog(config, { fetcher, expectedCurrency: 'EUR' });
    if (adapter.status !== 'READY') throw new Error('expected ready');
    const page = await adapter.port.products(context, null);
    expect(page.items).toHaveLength(1);
    const product = page.items[0]!;
    expect(product.id).toBe('gid://shopify/Product/1');
    expect(product.availableForSale).toBe(true);
    expect(product.variants.nodes[0]?.price).toEqual({ amount: '49.90', currencyCode: 'EUR' });
    expect(product.variants.nodes[0]?.compareAtPrice).toEqual({ amount: '59.90', currencyCode: 'EUR' });
    expect(product.variants.nodes[0]?.quantityAvailable).toBe(7);
    expect(product.variants.nodes[0]?.sku).toBe('SKU-1');
    expect(product.images.nodes[0]?.url).toBe('https://cdn.example.com/shoe.png');
    expect(product.media.nodes[0]?.__typename).toBe('MediaImage');
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('https://acme.myshopify.com/admin/api/2026-10/graphql.json');
    expect(new Headers(init?.headers).get('x-shopify-access-token')).toBe('shpat_token');
    expect(JSON.parse(String(init?.body)).variables).toMatchObject({ after: null, pricing: { country: 'FR' } });
  });

  it('rejects a price that does not match the store market', async () => {
    const fetcher = vi.fn(async () => graphResponse({ products: { nodes: [productNode('USD')], pageInfo: { hasNextPage: false, endCursor: null } } }));
    const adapter = createShopifyAdminCatalog(config, { fetcher, expectedCurrency: 'EUR' });
    if (adapter.status !== 'READY') throw new Error('expected ready');
    await expect(adapter.port.products(context, null)).rejects.toBeInstanceOf(CommerceError);
  });

  it('returns the provider cursor for the next page', async () => {
    const fetcher = vi.fn(async () => graphResponse({ products: { nodes: [productNode()], pageInfo: { hasNextPage: true, endCursor: 'cursor-1' } } }));
    const adapter = createShopifyAdminCatalog(config, { fetcher, expectedCurrency: 'EUR' });
    if (adapter.status !== 'READY') throw new Error('expected ready');
    const page = await adapter.port.products(context, 'cursor-0');
    expect(page.nextCursor).toBe('cursor-1');
  });

  it('reports an unauthorized installation instead of pretending to be ready', async () => {
    const fetcher = vi.fn(async () => new Response('unauthorized', { status: 401 }));
    const adapter = createShopifyAdminCatalog(config, { fetcher, expectedCurrency: 'EUR' });
    if (adapter.status !== 'READY') throw new Error('expected ready');
    await expect(adapter.port.products(context, null)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  });

  it('reads the granted scopes from the installation', async () => {
    const fetcher = vi.fn(async () => graphResponse({ currentAppInstallation: { accessScopes: [{ handle: 'read_products' }, { handle: 'write_orders' }] } }));
    const adapter = createShopifyAdminCatalog(config, { fetcher });
    if (adapter.status !== 'READY') throw new Error('expected ready');
    await expect(readShopifyGrantedScopes(adapter.client)).resolves.toEqual(['read_products', 'write_orders']);
  });
});
