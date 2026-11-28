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
