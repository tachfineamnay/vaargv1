import { request } from 'node:https';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeWooCommerceWebsite, publicAddress } from './woocommerce.js';

// A Cart-Token is a bearer credential. Keep it server-side in the encrypted cart reference.
const tokenSchema = z.string().min(1).max(4096).regex(/^[A-Za-z0-9._~-]+$/);
const keySchema = z.string().regex(/^[a-f0-9]{32}$/);
const productIdSchema = z.number().int().positive().safe();
const quantitySchema = z.number().int().min(1).max(999);
const moneyFields = { currency_code: z.string().regex(/^[A-Z]{3}$/), currency_minor_unit: z.number().int().min(0).max(12) };
const amount = z.string().regex(/^\d{1,64}$/);
function sessionSubject(token: string): string {
  try {
    const parts = tokenSchema.parse(token).split('.');
    if (parts.length !== 3) throw new Error();
    const claims = z.object({ iss: z.literal('store-api'), user_id: z.string().min(1).max(255) }).parse(JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')));
    return claims.user_id;
  } catch { throw new WooStoreCartError('INVALID_RESPONSE'); }
}
function websiteHash(website: string): string {
  return createHash('sha256').update(normalizeWooCommerceWebsite(website)).digest('hex');
}

/** Bind the encrypted reference to the exact provider installation. */
export function makeWooCartReference(website: string, token: string): string {
  sessionSubject(token);
  return `woo://cart/${websiteHash(website)}/${token}`;
}
export function parseWooCartReference(website: string, reference: string): string {
  const prefix = `woo://cart/${websiteHash(website)}/`;
  if (!reference.startsWith(prefix)) throw new WooStoreCartError('INVALID_RESPONSE');
  const token = reference.slice(prefix.length);
  sessionSubject(token);
  return token;
}
const cartSchema = z.object({
  items: z.array(z.object({
    key: keySchema, id: productIdSchema, quantity: quantitySchema,
    name: z.string(), prices: z.object({ ...moneyFields, price: amount }),
    totals: z.object({ ...moneyFields, line_total: amount }),
  })).max(250),
  coupons: z.array(z.object({ code: z.string().max(255) })).max(250).default([]),
  totals: z.object({ ...moneyFields, total_items: amount, total_price: amount }),
});
type Cart = z.infer<typeof cartSchema>;

export type Result = { status: number; token?: string; body: unknown };
export type Transport = (url: URL, request: { method: 'GET' | 'POST'; token?: string; authorization?: string; body?: unknown; signal?: AbortSignal }) => Promise<Result>;

/** WooCommerce mutations can have succeeded even when the response was lost. */
export class WooStoreCartError extends Error {
  constructor(readonly code: 'CANCELLED' | 'PROVIDER_ERROR' | 'INVALID_RESPONSE' | 'UNKNOWN') { super(code); }
}

/** SSRF-safe HTTPS transport shared by the Store API cart and the checkout bridge. */
export async function wooStoreTransport(url: URL, input: Parameters<Transport>[1]): Promise<Result> {
  if (input.signal?.aborted) throw new WooStoreCartError('CANCELLED');
  const address = await publicAddress(url.hostname);
  if (input.signal?.aborted) throw new WooStoreCartError('CANCELLED');
  const payload = input.body === undefined ? undefined : Buffer.from(JSON.stringify(input.body));
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: input.method, agent: false, family: 4,
      lookup: (_hostname, _options, callback) => callback(null, address, 4),
      signal: input.signal,
      headers: { accept: 'application/json', ...(input.token ? { 'Cart-Token': input.token } : {}),
        ...(input.authorization ? { authorization: input.authorization } : {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}) },
    }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4_000_000) response.destroy(new Error('RESPONSE_TOO_LARGE'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const rawToken = response.headers['cart-token'];
          resolve({ status: response.statusCode ?? 0, ...(typeof rawToken === 'string' ? { token: rawToken } : {}), body: value });
        } catch { reject(new Error('INVALID_JSON')); }
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error('TIMEOUT')));
    const deadline = setTimeout(() => req.destroy(new Error('TIMEOUT')), 10000);
    req.on('close', () => clearTimeout(deadline));
    req.on('error', reject);
    req.end(payload);
  });
}

/** Session-aware Store API client. Never retries a mutation or follows redirects. */
export function createWooStoreCart(website: string, options: { transport?: Transport } = {}) {
  const base = normalizeWooCommerceWebsite(website);
  const send = options.transport ?? wooStoreTransport;
  async function call(path: string, method: 'GET' | 'POST', token?: string, body?: unknown, signal?: AbortSignal) {
    if (token !== undefined) tokenSchema.parse(token);
    if (signal?.aborted) throw new WooStoreCartError('CANCELLED');
    try {
      const response = await send(new URL(`${base}/wp-json/wc/store/v1/${path}`), {
        method, ...(token !== undefined ? { token } : {}), ...(body !== undefined ? { body } : {}), ...(signal ? { signal } : {}),
      });
      if (response.status < 200 || response.status >= 300) throw new WooStoreCartError(method === 'POST' ? 'UNKNOWN' : 'PROVIDER_ERROR');
      // A rejected or expired token may cause WooCommerce to create a new guest
      // cart. Never mistake it for the caller's original session.
      try {
        if (!response.token || (token && sessionSubject(response.token) !== sessionSubject(token))) throw new Error();
        sessionSubject(response.token);
      } catch { throw new WooStoreCartError(method === 'POST' ? 'UNKNOWN' : 'INVALID_RESPONSE'); }
      return response;
    } catch (error) {
      if (error instanceof WooStoreCartError) throw error;
      throw new WooStoreCartError(method === 'POST' ? 'UNKNOWN' : signal?.aborted ? 'CANCELLED' : 'PROVIDER_ERROR');
    }
  }
  function parseCart(response: Result): Cart {
    const parsed = cartSchema.safeParse(response.body);
    if (!parsed.success) throw new WooStoreCartError('INVALID_RESPONSE');
    const { currency_code: code, currency_minor_unit: unit } = parsed.data.totals;
    if (parsed.data.items.some(item => item.prices.currency_code !== code || item.totals.currency_code !== code || item.prices.currency_minor_unit !== unit || item.totals.currency_minor_unit !== unit)) throw new WooStoreCartError('INVALID_RESPONSE');
    return parsed.data;
  }
  async function mutate(token: string, path: string, body: unknown, signal?: AbortSignal) {
    const response = await call(path, 'POST', token, body, signal);
    // The operation may have completed even if its result cannot be interpreted.
    try { return parseCart(response); } catch { throw new WooStoreCartError('UNKNOWN'); }
  }
  return {
    async product(id: number, signal?: AbortSignal) {
      productIdSchema.parse(id);
      if (signal?.aborted) throw new WooStoreCartError('CANCELLED');
      try {
        const result = await send(new URL(`${base}/wp-json/wc/store/v1/products/${id}`), { method: 'GET', ...(signal ? { signal } : {}) });
        if (result.status === 404) return null;
        if (result.status < 200 || result.status >= 300) throw new Error();
        return result.body;
      } catch { throw new WooStoreCartError(signal?.aborted ? 'CANCELLED' : 'PROVIDER_ERROR'); }
    },
    async create(signal?: AbortSignal) {
      const response = await call('cart', 'GET', undefined, undefined, signal);
      const token = tokenSchema.safeParse(response.token);
      if (!token.success) throw new WooStoreCartError('INVALID_RESPONSE');
      return { token: token.data, cart: parseCart(response) };
    },
    async read(token: string, signal?: AbortSignal) { return parseCart(await call('cart', 'GET', token, undefined, signal)); },
    add(token: string, id: number, quantity: number, variation: { attribute: string; value: string }[] = [], signal?: AbortSignal) {
      const body = z.strictObject({ id: productIdSchema, quantity: quantitySchema, variation: z.array(z.strictObject({ attribute: z.string().min(1).max(255), value: z.string().max(255) })).max(20) }).parse({ id, quantity, variation });
      return mutate(token, 'cart/add-item', body, signal);
    },
    update(token: string, key: string, quantity: number, signal?: AbortSignal) {
      return mutate(token, 'cart/update-item', { key: keySchema.parse(key), quantity: quantitySchema.parse(quantity) }, signal);
    },
    remove(token: string, key: string, signal?: AbortSignal) {
      return mutate(token, 'cart/remove-item', { key: keySchema.parse(key) }, signal);
    },
  };
}
