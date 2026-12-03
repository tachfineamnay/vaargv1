import { z } from 'zod';
import { shopifyCustomerGidSchema, shopifyOrderGidSchema } from '@vaarg/shared';
import { DEFAULT_ORDER_HISTORY_WINDOW_DAYS, type AdminReadyConfig } from './config.js';
import { boundedJsonFetch, type OidcFetcher } from './oidc.js';

/**
 * Minimal typed Shopify Admin GraphQL read adapter (API 2026-10, verified on
 * shopify.dev). Least privilege: read_orders (+ read_customers, optional
 * read_returns, read_all_orders only when Shopify approved it). Read-only —
 * no mutations exist in this adapter. Money uses `shopMoney` exact decimals
 * with their currency; nothing is converted or summed across currencies.
 */

export class AdminApiError extends Error {
  constructor(
    readonly code: 'NOT_CONFIGURED' | 'LIMITED_SCOPE' | 'THROTTLED' | 'UNAUTHORIZED' | 'UNAVAILABLE' | 'INVALID_RESPONSE' | 'NOT_FOUND',
    readonly retryable: boolean = code === 'THROTTLED' || code === 'UNAVAILABLE',
  ) {
    super(code);
    this.name = 'AdminApiError';
  }
}

const decimal = z.string().regex(/^-?\d{1,14}(\.\d{1,6})?$/);
const money = z.object({ shopMoney: z.object({ amount: decimal, currencyCode: z.string().regex(/^[A-Z]{3}$/) }) });

export interface ProviderOrderLine {
  lineItemGid: string;
  productGid: string | null;
  variantGid: string | null;
  title: string;
  variantTitle: string | null;
  sku: string | null;
  quantity: number;
  refundableQuantity: number | null;
  unitAmount: string;
  totalAmount: string;
  currency: string;
}
export interface ProviderOrder {
  orderGid: string;
  customerGid: string | null;
  name: string;
  currency: string;
  totalAmount: string;
  subtotalAmount: string | null;
  totalRefundedAmount: string;
  financialStatus: string | null;
  fulfillmentStatus: string;
  returnStatus: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  processedAt: string;
  createdAt: string;
  updatedAt: string;
  test: boolean;
  lines: ProviderOrderLine[];
  refunds: { refundGid: string; amount: string; currency: string; createdAt: string }[];
  returns: { returnGid: string; name: string | null; status: string }[];
  transactions: { transactionGid: string; kind: string; status: string; amount: string; currency: string; processedAt: string | null }[];
  fulfillments: { status: string; carrier: string | null; trackingNumber: string | null; trackingUrl: string | null; estimatedDeliveryAt: string | null; updatedAt: string | null }[];
}

export interface AdminScopeReport {
  scopes: string[];
  ordersReadable: boolean;
  customersReadable: boolean;
  returnsReadable: boolean;
  /** read_all_orders granted by Shopify AND declared approved by the operator. */
  fullHistory: boolean;
  windowDays: number | null;
  status: 'READY' | 'LIMITED_SCOPE';
}

function orderFields(includeReturns: boolean): string {
  return `id name createdAt processedAt updatedAt cancelledAt cancelReason currencyCode test
  displayFinancialStatus displayFulfillmentStatus returnStatus
  customer { id }
  totalPriceSet { shopMoney { amount currencyCode } }
  subtotalPriceSet { shopMoney { amount currencyCode } }
  totalRefundedSet { shopMoney { amount currencyCode } }
  lineItems(first: 100) { nodes { id title variantTitle sku quantity refundableQuantity product { id } variant { id }
    originalUnitPriceSet { shopMoney { amount currencyCode } } discountedTotalSet { shopMoney { amount currencyCode } } } }
  refunds(first: 50) { id createdAt totalRefundedSet { shopMoney { amount currencyCode } } }
  ${includeReturns ? 'returns(first: 20) { nodes { id name status } }' : ''}
  transactions(first: 50) { id kind status processedAt amountSet { shopMoney { amount currencyCode } } }
  fulfillments(first: 20) { status displayStatus updatedAt estimatedDeliveryAt trackingInfo(first: 5) { company number url } }`;
}

const orderNodeSchema = z.object({
  id: shopifyOrderGidSchema,
  name: z.string().min(1).max(64),
  createdAt: z.string(),
  processedAt: z.string(),
  updatedAt: z.string(),
  cancelledAt: z.string().nullable().optional(),
  cancelReason: z.string().nullable().optional(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  test: z.boolean().optional(),
  displayFinancialStatus: z.string().nullable().optional(),
  displayFulfillmentStatus: z.string(),
  returnStatus: z.string().nullable().optional(),
  customer: z.object({ id: shopifyCustomerGidSchema }).nullable().optional(),
  totalPriceSet: money,
  subtotalPriceSet: money.nullable().optional(),
  totalRefundedSet: money,
  lineItems: z.object({
    nodes: z.array(
      z.object({
        id: z.string().regex(/^gid:\/\/shopify\/LineItem\/\d+$/),
        title: z.string(),
        variantTitle: z.string().nullable().optional(),
        sku: z.string().nullable().optional(),
        quantity: z.number().int().nonnegative(),
        refundableQuantity: z.number().int().nonnegative().nullable().optional(),
        product: z.object({ id: z.string() }).nullable().optional(),
        variant: z.object({ id: z.string() }).nullable().optional(),
        originalUnitPriceSet: money,
        discountedTotalSet: money,
      }),
    ),
  }),
  refunds: z.array(z.object({ id: z.string().regex(/^gid:\/\/shopify\/Refund\/\d+$/), createdAt: z.string(), totalRefundedSet: money })),
  returns: z.object({ nodes: z.array(z.object({ id: z.string().regex(/^gid:\/\/shopify\/Return\/\d+$/), name: z.string().nullable().optional(), status: z.string() })) }).optional(),
  transactions: z.array(
    z.object({
      id: z.string().regex(/^gid:\/\/shopify\/OrderTransaction\/\d+$/),
      kind: z.string(),
      status: z.string(),
      processedAt: z.string().nullable().optional(),
      amountSet: money,
    }),
  ),
  fulfillments: z.array(
    z.object({
      status: z.string(),
      displayStatus: z.string().nullable().optional(),
      updatedAt: z.string().nullable().optional(),
      estimatedDeliveryAt: z.string().nullable().optional(),
      trackingInfo: z.array(z.object({ company: z.string().nullable().optional(), number: z.string().nullable().optional(), url: z.string().nullable().optional() })),
    }),
  ),
});

function iso(value: string): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new AdminApiError('INVALID_RESPONSE', false);
  return new Date(time).toISOString();
}

function httpsOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

export function normalizeAdminOrder(node: z.infer<typeof orderNodeSchema>): ProviderOrder {
  const currency = node.currencyCode;
  const expect = (m: z.infer<typeof money>): string => {
    if (m.shopMoney.currencyCode !== currency) throw new AdminApiError('INVALID_RESPONSE', false);
    return m.shopMoney.amount;
  };
  return {
    orderGid: node.id,
    customerGid: node.customer?.id ?? null,
    name: node.name,
    currency,
    totalAmount: expect(node.totalPriceSet),
    subtotalAmount: node.subtotalPriceSet ? expect(node.subtotalPriceSet) : null,
    totalRefundedAmount: expect(node.totalRefundedSet),
    financialStatus: node.displayFinancialStatus ?? null,
    fulfillmentStatus: node.displayFulfillmentStatus,
    returnStatus: node.returnStatus ?? null,
    cancelledAt: node.cancelledAt ? iso(node.cancelledAt) : null,
    cancelReason: node.cancelReason ?? null,
    processedAt: iso(node.processedAt),
    createdAt: iso(node.createdAt),
    updatedAt: iso(node.updatedAt),
    test: node.test ?? false,
    lines: node.lineItems.nodes.map((line) => ({
      lineItemGid: line.id,
      productGid: line.product?.id && /^gid:\/\/shopify\/Product\/\d+$/.test(line.product.id) ? line.product.id : null,
      variantGid: line.variant?.id && /^gid:\/\/shopify\/ProductVariant\/\d+$/.test(line.variant.id) ? line.variant.id : null,
      title: line.title.slice(0, 300),
      variantTitle: line.variantTitle?.slice(0, 300) ?? null,
      sku: line.sku?.slice(0, 255) ?? null,
      quantity: line.quantity,
      refundableQuantity: line.refundableQuantity ?? null,
      unitAmount: expect(line.originalUnitPriceSet),
      totalAmount: expect(line.discountedTotalSet),
      currency,
    })),
    refunds: node.refunds.map((r) => ({ refundGid: r.id, amount: expect(r.totalRefundedSet), currency, createdAt: iso(r.createdAt) })),
    returns: (node.returns?.nodes ?? []).map((r) => ({ returnGid: r.id, name: r.name ?? null, status: r.status.slice(0, 64) })),
    transactions: node.transactions.map((t) => ({
      transactionGid: t.id,
      kind: t.kind.slice(0, 32),
      status: t.status.slice(0, 32),
      amount: expect(t.amountSet),
      currency,
      processedAt: t.processedAt ? iso(t.processedAt) : null,
    })),
    fulfillments: node.fulfillments.map((f) => ({
      status: (f.displayStatus ?? f.status).slice(0, 64),
      carrier: f.trackingInfo[0]?.company?.slice(0, 120) ?? null,
      trackingNumber: f.trackingInfo[0]?.number?.slice(0, 120) ?? null,
      trackingUrl: httpsOrNull(f.trackingInfo[0]?.url),
      estimatedDeliveryAt: f.estimatedDeliveryAt ? iso(f.estimatedDeliveryAt) : null,
      updatedAt: f.updatedAt ? iso(f.updatedAt) : null,
    })),
  };
}

export interface AdminCustomerSnapshot {
  customerGid: string;
  state: string | null;
  locale: string | null;
  updatedAt: string;
}

export interface ShopifyAdminReadPort {
  readScopes(): Promise<AdminScopeReport>;
  readOrder(orderGid: string, scopes: AdminScopeReport): Promise<ProviderOrder | null>;
  listOrdersUpdatedSince(
    sinceIso: string,
    after: string | null,
    scopes: AdminScopeReport,
    first?: number,
  ): Promise<{ orders: ProviderOrder[]; nextCursor: string | null }>;
  readCustomer(customerGid: string): Promise<AdminCustomerSnapshot | null>;
}

export function createShopifyAdminReadPort(
  config: AdminReadyConfig,
  fetcher: OidcFetcher = fetch,
): ShopifyAdminReadPort {
  const endpoint = `https://${config.shopifyDomain}/admin/api/${config.apiVersion}/graphql.json`;
  async function call(query: string, variables: Record<string, unknown>): Promise<unknown> {
    let res: { status: number; json: unknown };
    try {
      res = await boundedJsonFetch(fetcher, endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-shopify-access-token': config.accessToken,
        },
        body: JSON.stringify({ query, variables }),
      }, 10_000);
    } catch {
      throw new AdminApiError('UNAVAILABLE');
    }
    if (res.status === 401) throw new AdminApiError('UNAUTHORIZED', false);
    if (res.status === 403) throw new AdminApiError('LIMITED_SCOPE', false);
    if (res.status === 429) throw new AdminApiError('THROTTLED');
    if (res.status !== 200) throw new AdminApiError('UNAVAILABLE');
    const envelope = z
      .object({
        data: z.unknown().optional(),
        errors: z.array(z.object({ message: z.string(), extensions: z.object({ code: z.string().optional() }).optional() })).optional(),
      })
      .safeParse(res.json);
    if (!envelope.success) throw new AdminApiError('INVALID_RESPONSE', false);
    const codes = (envelope.data.errors ?? []).map((e) => e.extensions?.code ?? '');
    if (codes.includes('THROTTLED')) throw new AdminApiError('THROTTLED');
    if (codes.includes('ACCESS_DENIED')) throw new AdminApiError('LIMITED_SCOPE', false);
    if (envelope.data.errors?.length) throw new AdminApiError('UNAVAILABLE');
    return envelope.data.data;
  }
  return {
    async readScopes() {
      const data = z
        .object({ currentAppInstallation: z.object({ accessScopes: z.array(z.object({ handle: z.string() })) }) })
        .safeParse(await call('query VaargScopes { currentAppInstallation { accessScopes { handle } } }', {}));
      if (!data.success) throw new AdminApiError('INVALID_RESPONSE', false);
      const scopes = data.data.currentAppInstallation.accessScopes.map((s) => s.handle).sort();
      const has = (s: string) => scopes.includes(s) || scopes.includes(s.replace('read_', 'write_'));
      const ordersReadable = has('read_orders');
      const fullHistory = ordersReadable && scopes.includes('read_all_orders') && config.readAllOrdersApproved;
      return {
        scopes,
        ordersReadable,
        customersReadable: has('read_customers'),
        returnsReadable: has('read_returns'),
        fullHistory,
        windowDays: fullHistory ? null : DEFAULT_ORDER_HISTORY_WINDOW_DAYS,
        status: ordersReadable ? 'READY' : 'LIMITED_SCOPE',
      };
    },
    async readOrder(orderGid, scopes) {
      if (!scopes.ordersReadable) throw new AdminApiError('LIMITED_SCOPE', false);
      const gid = shopifyOrderGidSchema.parse(orderGid);
      const data = z
        .object({ order: orderNodeSchema.nullable() })
        .safeParse(await call(`query VaargOrder($id: ID!) { order(id: $id) { ${orderFields(scopes.returnsReadable)} } }`, { id: gid }));
      if (!data.success) throw new AdminApiError('INVALID_RESPONSE', false);
      return data.data.order ? normalizeAdminOrder(data.data.order) : null;
    },
    async listOrdersUpdatedSince(sinceIso, after, scopes, first = 25) {
      if (!scopes.ordersReadable) throw new AdminApiError('LIMITED_SCOPE', false);
      const since = new Date(sinceIso).toISOString();
      const data = z
        .object({
          orders: z.object({
            nodes: z.array(orderNodeSchema),
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          }),
        })
        .safeParse(
          await call(
            `query VaargOrders($first: Int!, $after: String, $query: String!) {
              orders(first: $first, after: $after, sortKey: UPDATED_AT, query: $query) {
                nodes { ${orderFields(scopes.returnsReadable)} }
                pageInfo { hasNextPage endCursor }
              }
            }`,
            { first: Math.min(Math.max(first, 1), 50), after, query: `updated_at:>='${since}'` },
          ),
        );
      if (!data.success) throw new AdminApiError('INVALID_RESPONSE', false);
      return {
        orders: data.data.orders.nodes.map(normalizeAdminOrder),
        nextCursor: data.data.orders.pageInfo.hasNextPage ? data.data.orders.pageInfo.endCursor : null,
      };
    },
    async readCustomer(customerGid) {
      const gid = shopifyCustomerGidSchema.parse(customerGid);
      const data = z
        .object({
          customer: z
            .object({ id: shopifyCustomerGidSchema, state: z.string().nullable().optional(), locale: z.string().nullable().optional(), updatedAt: z.string() })
            .nullable(),
        })
        .safeParse(await call('query VaargCustomer($id: ID!) { customer(id: $id) { id state locale updatedAt } }', { id: gid }));
      if (!data.success) throw new AdminApiError('INVALID_RESPONSE', false);
      const c = data.data.customer;
      return c ? { customerGid: c.id, state: c.state ?? null, locale: c.locale ?? null, updatedAt: iso(c.updatedAt) } : null;
    },
  };
}


// ============================================================================
// WooCommerce Admin REST API
import { normalizeWooCommerceWebsite, publicAddress, type WooCommerceCredentials } from '../commerce/woocommerce.js';
// read adapter (WC REST API v3, verified on developer.woocommerce.com)
// Least privilege: read access to orders, customers, products, refunds via consumer key/secret.
// Read-only — no mutations exist in this adapter. Money uses exact decimal strings.
// ============================================================================
import { request } from 'node:https';
import { BlockList } from 'node:net';



export interface WooCommerceOrder {
  id: number;
  parent_id: number;
  status: string;
  currency: string;
  date_created_gmt: string;
  date_modified_gmt: string;
  total: string;
  subtotal: string;
  total_refunded: string;
  customer_id: number;
  line_items: Array<{
    id: number;
    name: string;
    product_id: number;
    variation_id: number;
    quantity: number;
    total: string;
    subtotal: string;
    sku: string;
    price: string;
  }>;
  refunds: Array<{
    id: number;
    total: string;
    currency: string;
    date_created_gmt: string;
    reason: string;
  }>;
}

export interface WooCommerceCustomer {
  id: number;
  email: string;
  first_name: string;
  last_name: string;
  username: string;
  date_created_gmt: string;
  date_modified_gmt: string;
}

export interface WooCommerceAdminScopeReport {
  ordersReadable: boolean;
  customersReadable: boolean;
  productsReadable: boolean;
  status: 'READY' | 'LIMITED_SCOPE';
}

export interface WooCommerceAdminReadPort {
  readScopes(): Promise<WooCommerceAdminScopeReport>;
  getOrder(orderId: number): Promise<WooCommerceOrder | null>;
  listOrdersUpdatedSince(sinceIso: string, scopes: WooCommerceAdminScopeReport, page?: number, perPage?: number): Promise<{ orders: WooCommerceOrder[]; nextCursor: string | null }>;
  getCustomer(customerId: number): Promise<WooCommerceCustomer | null>;
}

const wooBlocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) wooBlocked.addSubnet(network, prefix, 'ipv4');

async function wooRequest<T>(credentials: WooCommerceCredentials, path: string, signal?: AbortSignal): Promise<T> {
  const website = normalizeWooCommerceWebsite(credentials.website);
  const key = z.string().regex(/^ck_[A-Za-z0-9]+$/).max(256).parse(credentials.consumerKey);
  const secret = z.string().regex(/^cs_[A-Za-z0-9]+$/).max(256).parse(credentials.consumerSecret);
  const url = new URL(website + path);
  const address = await publicAddress(url.hostname);
  if (signal?.aborted) throw new Error('CANCELLED');
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'GET', agent: false, family: 4, signal,
      headers: { accept: 'application/json', authorization: 'Basic ' + Buffer.from(key + ':' + secret).toString('base64') },
      lookup: (_h, _o, cb) => cb(null, address, 4),
    }, res => {
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) { res.resume(); reject(new Error(status === 401 || status === 403 ? 'WOOCOMMERCE_FORBIDDEN' : 'WOOCOMMERCE_REQUEST_FAILED')); return; }
      const chunks: Buffer[] = []; let size = 0;
      res.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 4000000) { res.destroy(new Error('RESPONSE_TOO_LARGE')); return; } chunks.push(chunk); });
      res.on('error', () => reject(new Error('WOOCOMMERCE_REQUEST_FAILED')));
      res.on('end', () => {
        try {
          const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(data as T);
        } catch { reject(new Error('WOOCOMMERCE_INVALID_RESPONSE')); }
      });
    });
    req.setTimeout(10000, () => req.destroy());
    req.on('error', () => reject(new Error('WOOCOMMERCE_REQUEST_FAILED')));
    req.end();
  });
}

function parseWooOrder(raw: unknown): WooCommerceOrder {
  const schema = z.object({
    id: z.number().int().positive(),
    parent_id: z.number().int().nonnegative(),
    status: z.string(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    date_created_gmt: z.string(),
    date_modified_gmt: z.string(),
    total: z.string().regex(/^\d+(\.\d+)?$/),
    subtotal: z.string().regex(/^\d+(\.\d+)?$/),
    total_refunded: z.string().regex(/^\d+(\.\d+)?$/),
    customer_id: z.number().int().nonnegative(),
    line_items: z.array(z.object({
      id: z.number().int().positive(),
      name: z.string(),
      product_id: z.number().int().nonnegative(),
      variation_id: z.number().int().nonnegative(),
      quantity: z.number().int().positive(),
      total: z.string().regex(/^\d+(\.\d+)?$/),
      subtotal: z.string().regex(/^\d+(\.\d+)?$/),
      sku: z.string(),
      price: z.string().regex(/^\d+(\.\d+)?$/),
    })),
    refunds: z.array(z.object({
      id: z.number().int().positive(),
      total: z.string().regex(/^\d+(\.\d+)?$/),
      currency: z.string().regex(/^[A-Z]{3}$/),
      date_created_gmt: z.string(),
      reason: z.string().default(''),
    })),
  });
  return schema.parse(raw);
}

function parseWooCustomer(raw: unknown): WooCommerceCustomer {
  const schema = z.object({
    id: z.number().int().positive(),
    email: z.string().email(),
    first_name: z.string(),
    last_name: z.string(),
    username: z.string(),
    date_created_gmt: z.string(),
    date_modified_gmt: z.string(),
  });
  return schema.parse(raw);
}

export function createWooCommerceAdminRead(credentials: WooCommerceCredentials): WooCommerceAdminReadPort {
  return {
    async readScopes(): Promise<WooCommerceAdminScopeReport> {
      try {
        await wooRequest<unknown>(credentials, '/wp-json/wc/v3/orders?per_page=1');
        return { ordersReadable: true, customersReadable: true, productsReadable: true, status: 'READY' };
      } catch (e) {
        return { ordersReadable: false, customersReadable: false, productsReadable: false, status: 'LIMITED_SCOPE' };
      }
    },
    async getOrder(orderId: number): Promise<WooCommerceOrder | null> {
      try {
        const raw = await wooRequest<unknown>(credentials, '/wp-json/wc/v3/orders/' + orderId);
        return parseWooOrder(raw);
      } catch (e) {
        if (e instanceof Error && e.message.includes('404')) return null;
        throw e;
      }
    },
    async listOrdersUpdatedSince(sinceIso: string, scopes: WooCommerceAdminScopeReport, page = 1, perPage = 50): Promise<{ orders: WooCommerceOrder[]; nextCursor: string | null }> {
      if (!scopes.ordersReadable) throw new Error('WOOCOMMERCE_LIMITED_SCOPE');
      const since = new Date(sinceIso).toISOString();
      const path = '/wp-json/wc/v3/orders?per_page=' + perPage + '&page=' + page + '&modified_after=' + encodeURIComponent(since) + '&orderby=modified&order=asc';
      const raw = await wooRequest<unknown>(credentials, path);
      const orders = z.array(z.unknown()).parse(raw).map(parseWooOrder);
      return { orders, nextCursor: orders.length === perPage ? String(page + 1) : null };
    },
    async getCustomer(customerId: number): Promise<WooCommerceCustomer | null> {
      try {
        const raw = await wooRequest<unknown>(credentials, '/wp-json/wc/v3/customers/' + customerId);
        return parseWooCustomer(raw);
      } catch (e) {
        if (e instanceof Error && e.message.includes('404')) return null;
        throw e;
      }
    },
  };
}

export type WooCommerceReadyConfig = { credentials: WooCommerceCredentials; status: 'READY' | 'LIMITED_SCOPE' };

export function resolveWooCommerceAdminConfig(
  bindings: readonly import('../commerce/store-config.js').StorefrontBinding[],
  storeId: string,
  env: NodeJS.ProcessEnv,
): WooCommerceReadyConfig | null {
  const binding = bindings.find(b => b.storeId === storeId);
  if (!binding) return null;
  const integration = binding.wooCommerce;
  if (!integration) return { credentials: { website: '', consumerKey: '', consumerSecret: '' }, status: 'LIMITED_SCOPE' };
  return { credentials: { website: integration.website, consumerKey: env[integration.consumerKeyEnv] ?? '', consumerSecret: env[integration.consumerSecretEnv] ?? '' }, status: 'READY' };
}
