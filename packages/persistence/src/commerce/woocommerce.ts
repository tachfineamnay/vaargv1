import { resolve4 } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(network, prefix, 'ipv4');

/** Restrict merchant endpoints to HTTPS DNS names and ordinary path segments. */
export function normalizeWooCommerceWebsite(raw: string): string {
  if (typeof raw !== 'string' || raw.length > 2048 || /[\\\s]/.test(raw)) throw new Error('INVALID_WOOCOMMERCE_WEBSITE');
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('INVALID_WOOCOMMERCE_WEBSITE'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || isIP(url.hostname) || !url.hostname.includes('.') || url.hostname.endsWith('.local') || !/^[a-z0-9.-]+$/.test(url.hostname) || !/^\/(?:[A-Za-z0-9_-]+\/?)*$/.test(url.pathname)) throw new Error('INVALID_WOOCOMMERCE_WEBSITE');
  return `${url.origin}${url.pathname.replace(/\/$/, '')}`;
}

/** Resolve once per request and pin the checked address to the TLS connection. */
export async function publicAddress(host: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      resolve4(host),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('DNS_TIMEOUT')), 5000); }),
    ]);
    const address = addresses.find(item => isIP(item) === 4 && !blocked.check(item, 'ipv4'));
    if (!address) throw new Error('UNSAFE_WOOCOMMERCE_ADDRESS');
    return address;
  } catch { throw new Error('WOOCOMMERCE_UNREACHABLE'); }
  finally { if (timer) clearTimeout(timer); }
}

export type WooCommerceCredentials = { website: string; consumerKey: string; consumerSecret: string };
export type WooCommerceReadResource = 'products' | 'products/categories' | 'products/attributes' | 'customers' | 'orders' | 'refunds' | 'payment_gateways' | 'webhooks' | 'settings/general' | `products/${number}/variations` | `products/attributes/${number}/terms` | `orders/${number}/refunds`;
const resources = /^(?:products|products\/categories|products\/attributes|customers|orders|refunds|payment_gateways|webhooks|settings\/general|products\/[1-9]\d{0,15}\/variations|products\/attributes\/[1-9]\d{0,15}\/terms|orders\/[1-9]\d{0,15}\/refunds)$/;

/** Read a bounded REST page. Does not follow redirects or put credentials in URLs. */
export async function readWooCommercePage(credentials: WooCommerceCredentials, resource: WooCommerceReadResource, page = 1, perPage = 50, options: { category?: number; status?: 'publish'; signal?: AbortSignal } = {}): Promise<{ items: unknown[]; totalPages: number }> {
  if (!resources.test(resource)) throw new Error('INVALID_WOOCOMMERCE_RESOURCE');
  z.number().int().min(1).max(100000).parse(page);
  z.number().int().min(1).max(100).parse(perPage);
  const website = normalizeWooCommerceWebsite(credentials.website);
  const key = z.string().regex(/^ck_[A-Za-z0-9]+$/).max(256).parse(credentials.consumerKey);
  const secret = z.string().regex(/^cs_[A-Za-z0-9]+$/).max(256).parse(credentials.consumerSecret);
  const url = new URL(`${website}/wp-json/wc/v3/${resource}`);
  url.searchParams.set('page', String(page));
  url.searchParams.set('per_page', String(perPage));
  if (options.category !== undefined) {
    if (resource !== 'products') throw new Error('INVALID_WOOCOMMERCE_RESOURCE');
    url.searchParams.set('category', String(z.number().int().positive().safe().parse(options.category)));
  }
  if (options.status) url.searchParams.set('status', options.status);
  if (options.signal?.aborted) throw new Error('CANCELLED');
  const address = await publicAddress(url.hostname);
  if (options.signal?.aborted) throw new Error('CANCELLED');
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'GET', agent: false, family: 4, signal: options.signal,
      headers: { accept: 'application/json', authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}` },
      lookup: (_hostname, _options, callback) => callback(null, address, 4),
    }, response => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) { response.resume(); reject(new Error(status === 401 || status === 403 ? 'WOOCOMMERCE_FORBIDDEN' : 'WOOCOMMERCE_REQUEST_FAILED')); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4_000_000) { response.destroy(new Error('RESPONSE_TOO_LARGE')); return; }
        chunks.push(chunk);
      });
      response.on('error', () => reject(new Error('WOOCOMMERCE_REQUEST_FAILED')));
      response.on('end', () => {
        try {
          const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!Array.isArray(data)) throw new Error();
          const rawPages = response.headers['x-wp-totalpages'];
          if (resource === 'settings/general' && rawPages === undefined) { resolve({ items: data, totalPages: 1 }); return; }
          if (typeof rawPages !== 'string' || !/^\d{1,6}$/.test(rawPages)) throw new Error();
          resolve({ items: data, totalPages: Number(rawPages) });
        } catch { reject(new Error('WOOCOMMERCE_INVALID_RESPONSE')); }
      });
    });
    req.setTimeout(10000, () => req.destroy());
    req.on('error', () => reject(new Error('WOOCOMMERCE_REQUEST_FAILED')));
    req.end();
  });
}

/** Read provider evidence; never infer a catalog currency from merchant input. */
export async function readWooCommerceStoreSettings(credentials: WooCommerceCredentials): Promise<{ currency: string; country: string }> {
  const { items, totalPages } = await readWooCommercePage(credentials, 'settings/general');
  if (totalPages !== 1) throw new Error('WOOCOMMERCE_INVALID_SETTINGS');
  return parseWooCommerceStoreSettings(items);
}

export function parseWooCommerceStoreSettings(items: unknown[]): { currency: string; country: string } {
  const entries = z.array(z.object({ id: z.string(), value: z.unknown() })).parse(items);
  const unique = (id: string): unknown => {
    const matches = entries.filter(entry => entry.id === id);
    if (matches.length !== 1) throw new Error('WOOCOMMERCE_INVALID_SETTINGS');
    return matches[0]!.value;
  };
  const currency = z.string().regex(/^[A-Z]{3}$/).parse(unique('woocommerce_currency'));
  const location = z.string().regex(/^[A-Z]{2}(?::[A-Za-z0-9_-]+)?$/).parse(unique('woocommerce_default_country'));
  return { currency, country: location.slice(0, 2) };
}

/** Convert decimal minor units without floating-point arithmetic. */
export function wooMinorUnitsToDecimal(value: string, decimals: number): string {
  z.string().regex(/^\d{1,64}$/).parse(value);
  z.number().int().min(0).max(12).parse(decimals);
  const digits = value.replace(/^0+(?=\d)/, '').padStart(decimals + 1, '0');
  return decimals ? `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}` : digits;
}
