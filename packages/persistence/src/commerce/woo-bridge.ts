import { request } from 'node:https';
import { z } from 'zod';
import {
  normalizeWooCommerceWebsite,
  publicAddress,
  type WooCommerceCredentials,
} from './woocommerce.js';

/**
 * WooCommerce connection diagnostics and provider-owned writes.
 *
 * Everything here talks to the merchant installation over the same SSRF-safe
 * HTTPS transport as the catalog adapter: one DNS resolution per request, the
 * checked address is pinned to the connection, credentials never appear in the
 * URL and responses are bounded.
 */

/** Minimum bridge version VAARG can verify (the health route was added in 1.1). */
export const WOO_BRIDGE_MIN_VERSION = '1.1.0';
/** WooCommerce version that introduced the cart-link token helpers. */
export const WOO_BRIDGE_MIN_WC_VERSION = '11.3';

export interface WooRestResponse {
  status: number;
  body: unknown;
}

export interface WooRestInput {
  url: URL;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /** Basic authorization header built from the REST key. */
  authorization?: string;
}

export type WooRestTransport = (input: WooRestInput) => Promise<WooRestResponse>;

const pathSchema = z.string().min(1).max(512).regex(/^[A-Za-z0-9/_-]+$/);

/** Default transport: bounded, pinned, no redirects, credentials in the header. */
export const defaultWooRestTransport: WooRestTransport = async (input) => {
  const address = await publicAddress(input.url.hostname);
  if (input.signal?.aborted) throw new Error('CANCELLED');
  const payload = input.body === undefined ? undefined : Buffer.from(JSON.stringify(input.body));
  return new Promise((resolve, reject) => {
    const req = request(
      input.url,
      {
        method: input.method,
        agent: false,
        family: 4,
        signal: input.signal,
        lookup: (_hostname, _options, callback) => callback(null, address, 4),
        headers: {
          accept: 'application/json',
          ...(input.authorization ? { authorization: input.authorization } : {}),
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2_000_000) {
            response.destroy(new Error('RESPONSE_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', () => reject(new Error('WOOCOMMERCE_REQUEST_FAILED')));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: unknown = null;
          if (text.length) {
            try {
              body = JSON.parse(text);
            } catch {
              body = null;
            }
          }
          resolve({ status: response.statusCode ?? 0, body });
        });
      },
    );
    req.setTimeout(10000, () => req.destroy());
    req.on('error', () => reject(new Error('WOOCOMMERCE_REQUEST_FAILED')));
    if (payload) req.write(payload);
    req.end();
  });
};

/** Authenticated REST call against the merchant installation. */
export async function wooRestRequest(
  credentials: WooCommerceCredentials,
  path: string,
  options: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown; signal?: AbortSignal } = {},
  deps: { transport?: WooRestTransport } = {},
): Promise<WooRestResponse> {
  const website = normalizeWooCommerceWebsite(credentials.website);
  const key = z.string().regex(/^ck_[A-Za-z0-9]+$/).max(256).parse(credentials.consumerKey);
  const secret = z.string().regex(/^cs_[A-Za-z0-9]+$/).max(256).parse(credentials.consumerSecret);
  const url = new URL(`${website}/${pathSchema.parse(path)}`);
  const transport = deps.transport ?? defaultWooRestTransport;
  const response = await transport({
    url,
    method: options.method ?? 'GET',
    ...(options.body === undefined ? {} : { body: options.body }),
    ...(options.signal ? { signal: options.signal } : {}),
    authorization: `Basic ${Buffer.from(`${key}:${secret}`).toString('base64')}`,
  });
  return response;
}

export type WooBridgeReadiness =
  | 'READY'
  | 'OUTDATED'
  | 'INCOMPATIBLE'
  | 'ABSENT'
  | 'UNAUTHORIZED'
  | 'UNREACHABLE';

export interface WooBridgeStatus {
  readiness: WooBridgeReadiness;
  bridgeVersion: string | null;
  wooCommerceVersion: string | null;
  minWooCommerceVersion: string;
  cartLinkSupported: boolean;
  checkedAt: string;
  detail: string | null;
}

const bridgeInfoSchema = z.object({
  bridge_version: z.string().min(1).max(40),
  wc_version: z.string().max(40).optional().default(''),
  php_version: z.string().max(40).optional().default(''),
  min_wc_version: z.string().max(40).optional().default(WOO_BRIDGE_MIN_WC_VERSION),
  cart_link_supported: z.boolean(),
  compatible: z.boolean(),
});

function compareVersions(left: string, right: string): number {
  const a = left.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const b = right.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Bridge readiness. Checkout continuity is only advertised when the bridge
 * answers, is new enough and reports a compatible WooCommerce installation.
 */
export async function readWooCommerceBridgeStatus(
  credentials: WooCommerceCredentials,
  deps: { transport?: WooRestTransport; now?: () => Date } = {},
): Promise<WooBridgeStatus> {
  const checkedAt = (deps.now?.() ?? new Date()).toISOString();
  const base: Omit<WooBridgeStatus, 'readiness'> = {
    bridgeVersion: null,
    wooCommerceVersion: null,
    minWooCommerceVersion: WOO_BRIDGE_MIN_WC_VERSION,
    cartLinkSupported: false,
    checkedAt,
    detail: null,
  };
  let response: WooRestResponse;
  try {
    response = await wooRestRequest(credentials, 'wp-json/vaarg/v1/bridge', {}, deps);
  } catch {
    return { ...base, readiness: 'UNREACHABLE', detail: 'BRIDGE_UNREACHABLE' };
  }
  if (response.status === 404) return { ...base, readiness: 'ABSENT', detail: 'BRIDGE_NOT_INSTALLED' };
  if (response.status === 401 || response.status === 403) {
    return { ...base, readiness: 'UNAUTHORIZED', detail: 'BRIDGE_UNAUTHORIZED' };
  }
  if (response.status < 200 || response.status >= 300) {
    return { ...base, readiness: 'UNREACHABLE', detail: 'BRIDGE_UNREACHABLE' };
  }
  const parsed = bridgeInfoSchema.safeParse(response.body);
  if (!parsed.success) return { ...base, readiness: 'OUTDATED', detail: 'BRIDGE_REPORT_INVALID' };
  const info = parsed.data;
  const status: Omit<WooBridgeStatus, 'readiness'> = {
    ...base,
    bridgeVersion: info.bridge_version,
    wooCommerceVersion: info.wc_version || null,
    cartLinkSupported: info.cart_link_supported,
  };
  if (compareVersions(info.bridge_version, WOO_BRIDGE_MIN_VERSION) < 0) {
    return { ...status, readiness: 'OUTDATED', detail: 'BRIDGE_UPDATE_REQUIRED' };
  }
  if (!info.compatible || !info.cart_link_supported) {
    return { ...status, readiness: 'INCOMPATIBLE', detail: 'WOOCOMMERCE_VERSION_UNSUPPORTED' };
  }
  return { ...status, readiness: 'READY', detail: null };
}

export type WooPermission = 'READ' | 'FORBIDDEN' | 'UNAUTHORIZED' | 'NOT_FOUND' | 'UNKNOWN';

export interface WooPermissionReport {
  resources: Record<string, WooPermission>;
  writable: 'UNKNOWN' | 'LIKELY' | 'NO';
  checkedAt: string;
}

const permissionResources = [
  'products',
  'products/categories',
  'customers',
  'orders',
  'refunds',
  'webhooks',
  'settings/general',
] as const;

/**
 * Permission diagnostics. WooCommerce does not expose the permission set of a
 * REST key, so every capability is the observed result of a bounded read.
 */
export async function checkWooCommercePermissions(
  credentials: WooCommerceCredentials,
  deps: { transport?: WooRestTransport; now?: () => Date } = {},
): Promise<WooPermissionReport> {
  const checkedAt = (deps.now?.() ?? new Date()).toISOString();
  const resources: Record<string, WooPermission> = {};
  for (const resource of permissionResources) {
    try {
      const response = await wooRestRequest(credentials, `wp-json/wc/v3/${resource}`, {}, deps);
      resources[resource] =
        response.status >= 200 && response.status < 300
          ? 'READ'
          : response.status === 403
            ? 'FORBIDDEN'
            : response.status === 401
              ? 'UNAUTHORIZED'
              : response.status === 404
                ? 'NOT_FOUND'
                : 'UNKNOWN';
    } catch {
      resources[resource] = 'UNKNOWN';
    }
  }
  const readable = Object.values(resources).filter((value) => value === 'READ').length;
  const writable = readable === 0 ? 'NO' : 'UNKNOWN';
  return { resources, writable, checkedAt };
}

// ---------------------------------------------------------------------------
// Provider-owned writes (WooCommerce stays authoritative)
// ---------------------------------------------------------------------------

const orderIdSchema = z.number().int().positive().safe();
const productIdSchema = z.number().int().positive().safe();

/** Update the provider order status and optionally add a customer note. */
export async function updateWooCommerceOrder(
  credentials: WooCommerceCredentials,
  orderId: number,
  input: { status?: 'processing' | 'on-hold' | 'completed' | 'cancelled'; note?: string },
  deps: { transport?: WooRestTransport; signal?: AbortSignal } = {},
): Promise<{ orderId: number; status: string; updated: boolean }> {
  const id = orderIdSchema.parse(orderId);
  const body: Record<string, unknown> = {};
  if (input.status) body.status = input.status;
  if (!Object.keys(body).length && !input.note) throw new Error('INVALID_WOOCOMMERCE_ORDER_UPDATE');
  let updated = false;
  if (Object.keys(body).length) {
    const response = await wooRestRequest(credentials, `wp-json/wc/v3/orders/${id}`, { method: 'PUT', body, ...(deps.signal ? { signal: deps.signal } : {}) }, deps);
    if (response.status < 200 || response.status >= 300) throw new Error('WOOCOMMERCE_WRITE_FAILED');
    updated = true;
  }
  if (input.note) {
    const note = z.string().min(1).max(1000).parse(input.note);
    const response = await wooRestRequest(credentials, `wp-json/wc/v3/orders/${id}/notes`, { method: 'POST', body: { note }, ...(deps.signal ? { signal: deps.signal } : {}) }, deps);
    if (response.status < 200 || response.status >= 300) throw new Error('WOOCOMMERCE_WRITE_FAILED');
    updated = true;
  }
  return { orderId: id, status: input.status ?? 'unchanged', updated };
}

/** Create a provider refund. The provider decides the refund identity. */
export async function createWooCommerceRefund(
  credentials: WooCommerceCredentials,
  orderId: number,
  input: { amount: string; reason?: string },
  deps: { transport?: WooRestTransport; signal?: AbortSignal } = {},
): Promise<{ refundId: number; orderId: number; amount: string }> {
  const id = orderIdSchema.parse(orderId);
  const amount = z.string().regex(/^\d{1,14}(?:\.\d{1,2})?$/).parse(input.amount);
  const body: Record<string, unknown> = { amount };
  if (input.reason) body.reason = z.string().min(1).max(255).parse(input.reason);
  const response = await wooRestRequest(credentials, `wp-json/wc/v3/orders/${id}/refunds`, { method: 'POST', body, ...(deps.signal ? { signal: deps.signal } : {}) }, deps);
  if (response.status < 200 || response.status >= 300) throw new Error('WOOCOMMERCE_WRITE_FAILED');
  const parsed = z.object({ id: z.number().int().positive().safe(), amount: z.string() }).safeParse(response.body);
  if (!parsed.success) throw new Error('WOOCOMMERCE_INVALID_RESPONSE');
  return { refundId: parsed.data.id, orderId: id, amount: parsed.data.amount };
}

/** Update provider product pricing, stock and publication status. */
export async function updateWooCommerceProduct(
  credentials: WooCommerceCredentials,
  productId: number,
  input: { regularPrice?: string; salePrice?: string; stockQuantity?: number; status?: 'publish' | 'draft' | 'private' },
  deps: { transport?: WooRestTransport; signal?: AbortSignal } = {},
): Promise<{ productId: number; updated: boolean }> {
  const id = productIdSchema.parse(productId);
  const body: Record<string, unknown> = {};
  if (input.regularPrice !== undefined) body.regular_price = z.string().regex(/^\d{1,14}(?:\.\d{1,2})?$/).parse(input.regularPrice);
  if (input.salePrice !== undefined) body.sale_price = z.string().regex(/^\d{1,14}(?:\.\d{1,2})?$/).parse(input.salePrice);
  if (input.stockQuantity !== undefined) body.stock_quantity = z.number().int().min(0).max(1_000_000).parse(input.stockQuantity);
  if (input.status !== undefined) body.status = input.status;
  if (!Object.keys(body).length) throw new Error('INVALID_WOOCOMMERCE_PRODUCT_UPDATE');
  const response = await wooRestRequest(credentials, `wp-json/wc/v3/products/${id}`, { method: 'PUT', body, ...(deps.signal ? { signal: deps.signal } : {}) }, deps);
  if (response.status < 200 || response.status >= 300) throw new Error('WOOCOMMERCE_WRITE_FAILED');
  return { productId: id, updated: true };
}
