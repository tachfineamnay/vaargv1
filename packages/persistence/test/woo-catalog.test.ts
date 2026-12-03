import { describe, expect, it } from 'vitest';
import { createWooCommerceCatalog } from '../src/commerce/woo-catalog.js';

const credentials = { website: 'https://shop.example', consumerKey: 'ck_test', consumerSecret: 'cs_test' };
const market = { country: 'FR', language: 'FR', currency: 'EUR' };
const product = {
  id: 17, name: 'Shirt', slug: 'shirt', type: 'variable', status: 'publish',
  catalog_visibility: 'visible', description: '<p>Soft cotton</p>', date_modified_gmt: '2026-01-02T10:00:00',
  price: '12.50', purchasable: true, stock_status: 'instock',
  images: [{ id: 9, src: 'https://shop.example/shirt.jpg', alt: 'Shirt' }],
  attributes: [{ id: 1, name: 'Colour', options: ['Black'] }],
};
const colour = { id: 42, status: 'publish', price: '12.50', regular_price: '15.00', on_sale: true,
  purchasable: true, stock_status: 'instock', attributes: [{ name: 'Colour', option: 'Black' }] };

describe('WooCommerce catalog', () => {
  it('normalizes variants, category memberships and pagination without inventing a Shopify ID', async () => {
    const port = createWooCommerceCatalog(credentials, market, {
      readSettings: async () => ({ currency: 'EUR', country: 'FR' }),
      readPage: async (_credentials, resource, page = 1, _perPage, options) => {
        if (resource === 'products/17/variations') return { items: [colour], totalPages: 1 };
        if (resource === 'products/categories') return { items: [{ id: 3, name: 'Clothes', slug: 'clothes', description: '' }], totalPages: 1 };
        return { items: [product], totalPages: options?.category ? 1 : page === 1 ? 2 : 2 };
      },
    });
    const page = await port.products(market, null);
    expect(page.nextCursor).toBe('2');
    expect(page.items[0]).toMatchObject({ id: 'woo://product/17', description: 'Soft cotton', variants: { nodes: [{ id: 'woo://variant/42', price: { amount: '12.50', currencyCode: 'EUR' }, compareAtPrice: { amount: '15.00', currencyCode: 'EUR' } }] } });
    const categories = await port.collections(market, null);
    expect(categories.items[0]).toMatchObject({ id: 'woo://collection/3', products: { nodes: [{ id: 'woo://product/17' }] } });
  });

  it('rejects currency mismatch before requesting products', async () => {
    const port = createWooCommerceCatalog(credentials, market, {
      readSettings: async () => ({ currency: 'USD', country: 'US' }),
      readPage: async () => { throw new Error('must not fetch'); },
    });
    await expect(port.products(market, null)).rejects.toThrow('WOOCOMMERCE_CURRENCY_MISMATCH');
  });

  it('rejects an unverified country', async () => {
    const port = createWooCommerceCatalog(credentials, market, {
      readSettings: async () => ({ currency: 'EUR', country: 'DE' }),
      readPage: async () => { throw new Error('must not fetch'); },
    });
    await expect(port.products(market, null)).rejects.toThrow('WOOCOMMERCE_COUNTRY_MISMATCH');
  });
});
