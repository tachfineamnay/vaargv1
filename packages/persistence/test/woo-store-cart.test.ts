import { describe, expect, it, vi } from 'vitest';
import { createWooStoreCart, makeWooCartReference, parseWooCartReference, WooStoreCartError } from '../src/commerce/woo-store-cart.js';

const currency = { currency_code: 'EUR', currency_minor_unit: 2 };
const cart = { items: [], totals: { ...currency, total_items: '0', total_price: '0' } };
const token = `header.${Buffer.from(JSON.stringify({ iss: 'store-api', user_id: 'guest-id' })).toString('base64url')}.signature`;

describe('WooCommerce Store API cart', () => {
  it('binds a cart token to its original store installation', () => {
    const reference = makeWooCartReference('https://shop.example/store', token);
    expect(parseWooCartReference('https://shop.example/store/', reference)).toBe(token);
    expect(() => parseWooCartReference('https://other.example/store', reference)).toThrow();
    expect(() => parseWooCartReference('https://shop.example', reference)).toThrow();
  });
  it('creates a token session and sends mutations in that session without exposing it in URLs', async () => {
    const transport = vi.fn(async (_url: URL, _request: { method: 'GET' | 'POST'; token?: string; body?: unknown; signal?: AbortSignal }) => ({ status: 200, token, body: cart }));
    const client = createWooStoreCart('https://shop.example/store', { transport });
    const session = await client.create();
    await client.add(session.token, 42, 2);
    expect(transport).toHaveBeenCalledTimes(2);
    const [url, request] = transport.mock.calls[1]!;
    expect(String(url)).toBe('https://shop.example/store/wp-json/wc/store/v1/cart/add-item');
    expect(request).toMatchObject({ method: 'POST', token: session.token, body: { id: 42, quantity: 2, variation: [] } });
    expect(String(url)).not.toContain(session.token);
  });

  it('rejects a replacement cart if a provider does not recognize the original token', async () => {
    const replacement = `header.${Buffer.from(JSON.stringify({ iss: 'store-api', user_id: 'other-guest' })).toString('base64url')}.signature`;
    const client = createWooStoreCart('https://shop.example', { transport: async () => ({ status: 200, token: replacement, body: cart }) });
    await expect(client.read(token)).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    await expect(client.add(token, 42, 1)).rejects.toMatchObject({ code: 'UNKNOWN' });
  });

  it('treats unconfirmed mutations as ambiguous and rejects invalid inputs before sending', async () => {
    const transport = vi.fn(async () => ({ status: 500, body: {} }));
    const client = createWooStoreCart('https://shop.example', { transport });
    await expect(client.update('session.token', 'a'.repeat(32), 1)).rejects.toMatchObject({ code: 'UNKNOWN' });
    expect(() => client.remove('session.token', '../private')).toThrow();
    await expect(client.read('bad\r\nheader')).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(new WooStoreCartError('UNKNOWN').message).toBe('UNKNOWN');
  });
});
