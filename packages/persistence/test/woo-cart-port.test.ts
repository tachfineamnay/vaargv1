import { expect, it, vi } from 'vitest';
import { createWooCartPort } from '../src/commerce/woo-cart-port.js';
import { createWooStoreCart, makeWooCartReference } from '../src/commerce/woo-store-cart.js';

const credentials = { website: 'https://shop.example', consumerKey: 'ck_test', consumerSecret: 'cs_test' };
const context = { country: 'FR', language: 'FR' };
const token = `x.${Buffer.from(JSON.stringify({ iss: 'store-api', user_id: 'guest' })).toString('base64url')}.x`;
const product = { id: 4, parent: 0, type: 'simple', name: 'Test', slug: 'test', variation: '', is_purchasable: true, is_in_stock: true, is_password_protected: false, prices: { currency_code: 'EUR', currency_minor_unit: 2, price: '1234' }, add_to_cart: { minimum: 1, maximum: 99, multiple_of: 1 } };
const cart = { items: [{ key: 'a'.repeat(32), id: 4, quantity: 1, name: 'Test', prices: { currency_code: 'EUR', currency_minor_unit: 2, price: '1234' }, totals: { currency_code: 'EUR', currency_minor_unit: 2, line_total: '1234' } }], coupons: [], totals: { currency_code: 'EUR', currency_minor_unit: 2, total_items: '1234', total_price: '1234' } };

it('maps verified Woo product and cart data and rejects references from another store', async () => {
  const client = { create: vi.fn(async () => ({ token, cart })), read: vi.fn(async () => cart), product: vi.fn(async () => product), add: vi.fn(async () => cart), update: vi.fn(async () => cart), remove: vi.fn(async () => cart) } as unknown as ReturnType<typeof createWooStoreCart>;
  const port = createWooCartPort(credentials, { ...context, currency: 'EUR' }, { client, readSettings: async () => ({ currency: 'EUR', country: 'FR' }) });
  const created = await port.create(context);
  expect(created.cart?.id).toBe(makeWooCartReference(credentials.website, token));
  expect(await port.readVariant(context, 'woo://variant/4')).toMatchObject({ product: { id: 'woo://product/4' }, price: { amount: '12.34', currencyCode: 'EUR' } });
  expect(await port.read(context, created.cart!.id)).toMatchObject({ checkoutUrl: '', lines: { nodes: [{ merchandise: { id: 'woo://variant/4', product: { id: 'woo://product/4' } } }] } });
  await expect(port.read(context, makeWooCartReference('https://other.example', token))).rejects.toThrow();
  expect(client.read).toHaveBeenCalledTimes(1);
});
