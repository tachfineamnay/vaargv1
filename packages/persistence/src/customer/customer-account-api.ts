import { z } from 'zod';
import {
  accountAddressSchema,
  accountOrderDetailSchema,
  accountOrderSummarySchema,
  shopifyCustomerGidSchema,
  type AccountOrderDetail,
  type AccountOrderSummary,
} from '@vaarg/shared';
import { assertTrustedEndpoint, boundedJsonFetch, CustomerAuthError, type OidcFetcher } from './oidc.js';

/**
 * Typed Shopify Customer Account GraphQL client (2026-10). The endpoint comes
 * from `/.well-known/customer-account-api` discovery and must be on a trusted
 * host. Requests carry the raw access token in `Authorization` (no Bearer
 * prefix, per Shopify). Only the customer's OWN data is reachable: Shopify
 * authorizes every read against the token, VAARG never passes customer ids.
 */

const moneyV2 = z.object({ amount: z.string().regex(/^-?\d{1,14}(\.\d{1,6})?$/), currencyCode: z.string().regex(/^[A-Z]{3}$/) });

const customerQuery = `query VaargCustomer {
  customer {
    id
    displayName
    emailAddress { emailAddress }
    defaultAddress { id }
    addresses(first: 20) { nodes { id formatted } }
  }
}`;

const orderSummaryFields = `id name processedAt financialStatus fulfillmentStatus cancelledAt
  totalPrice { amount currencyCode } totalRefunded { amount currencyCode }`;

const ordersQuery = `query VaargCustomerOrders($first: Int!, $after: String) {
  customer {
    orders(first: $first, after: $after, sortKey: PROCESSED_AT, reverse: true) {
      nodes { ${orderSummaryFields} }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const orderQuery = `query VaargCustomerOrder($id: ID!) {
  order(id: $id) {
    ${orderSummaryFields}
    statusPageUrl
    lineItems(first: 100) { nodes { title variantTitle quantity totalPrice { amount currencyCode } } }
    fulfillments(first: 20) { nodes { status updatedAt estimatedDeliveryAt trackingInformation { company number url } } }
    refunds { createdAt totalRefunded { amount currencyCode } }
  }
}`;

const orderSummaryNode = z.object({
  id: z.string(),
  name: z.string(),
  processedAt: z.string(),
  financialStatus: z.string().nullable().optional(),
  fulfillmentStatus: z.string(),
  cancelledAt: z.string().nullable().optional(),
  totalPrice: moneyV2,
  totalRefunded: moneyV2,
});
const customerNode = z.object({
  id: shopifyCustomerGidSchema,
  displayName: z.string().max(200).nullable().optional(),
  emailAddress: z.object({ emailAddress: z.string().max(320).nullable().optional() }).nullable().optional(),
  defaultAddress: z.object({ id: z.string() }).nullable().optional(),
  addresses: z.object({ nodes: z.array(z.object({ id: z.string(), formatted: z.array(z.string()) })) }).optional(),
});

export interface CustomerAccountProfile {
  customerGid: string;
  displayName: string | null;
  email: string | null;
  addresses: z.infer<typeof accountAddressSchema>[];
}

export class CustomerAccountApiError extends Error {
  constructor(readonly code: 'UNAUTHORIZED' | 'LIMITED_SCOPE' | 'NOT_FOUND' | 'UNAVAILABLE' | 'INVALID_RESPONSE') {
    super(code);
    this.name = 'CustomerAccountApiError';
  }
}

function toIso(value: string): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new CustomerAccountApiError('INVALID_RESPONSE');
  return new Date(time).toISOString();
}

function toSummary(node: z.infer<typeof orderSummaryNode>): AccountOrderSummary {
  return accountOrderSummarySchema.parse({
    orderRef: node.id,
    name: node.name,
    processedAt: toIso(node.processedAt),
    financialStatus: node.financialStatus ?? null,
    fulfillmentStatus: node.fulfillmentStatus,
    cancelled: Boolean(node.cancelledAt),
    total: node.totalPrice,
    totalRefunded: node.totalRefunded,
  });
}

export interface CustomerAccountApiClient {
  readProfile(accessToken: string): Promise<CustomerAccountProfile>;
  listOrders(accessToken: string, first: number, after: string | null): Promise<{ orders: AccountOrderSummary[]; nextCursor: string | null }>;
  readOrder(accessToken: string, orderGid: string): Promise<AccountOrderDetail | null>;
}

export function createCustomerAccountApiClient(options: {
  graphqlApi: string;
  trustedHosts: readonly string[];
  origin: string;
  fetcher?: OidcFetcher;
}): CustomerAccountApiClient {
  const endpoint = assertTrustedEndpoint(options.graphqlApi, options.trustedHosts);
  const fetcher = options.fetcher ?? fetch;
  async function call(accessToken: string, query: string, variables: Record<string, unknown>): Promise<unknown> {
    let res: { status: number; json: unknown };
    try {
      res = await boundedJsonFetch(fetcher, endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: accessToken,
          origin: options.origin,
          'user-agent': 'VAARG-Storefront/1.0 (+customer-account)',
        },
        body: JSON.stringify({ query, variables }),
      });
    } catch {
      throw new CustomerAccountApiError('UNAVAILABLE');
    }
    if (res.status === 401) throw new CustomerAccountApiError('UNAUTHORIZED');
    if (res.status === 403) throw new CustomerAccountApiError('LIMITED_SCOPE');
    if (res.status !== 200) throw new CustomerAccountApiError('UNAVAILABLE');
    const envelope = z
      .object({
        data: z.unknown().optional(),
        errors: z.array(z.object({ message: z.string(), extensions: z.object({ code: z.string().optional() }).optional() })).optional(),
      })
      .safeParse(res.json);
    if (!envelope.success) throw new CustomerAccountApiError('INVALID_RESPONSE');
    const codes = (envelope.data.errors ?? []).map((e) => e.extensions?.code ?? '');
    if (codes.some((c) => c === 'ACCESS_DENIED' || c === 'FORBIDDEN')) throw new CustomerAccountApiError('LIMITED_SCOPE');
    if (codes.some((c) => c === 'UNAUTHENTICATED')) throw new CustomerAccountApiError('UNAUTHORIZED');
    if (envelope.data.errors?.length && !envelope.data.data) throw new CustomerAccountApiError('UNAVAILABLE');
    return envelope.data.data;
  }
  return {
    async readProfile(accessToken) {
      const data = z.object({ customer: customerNode }).safeParse(await call(accessToken, customerQuery, {}));
      if (!data.success) throw new CustomerAccountApiError('INVALID_RESPONSE');
      const c = data.data.customer;
      const defaultId = c.defaultAddress?.id ?? null;
      return {
        customerGid: c.id,
        displayName: c.displayName ?? null,
        email: c.emailAddress?.emailAddress ?? null,
        addresses: (c.addresses?.nodes ?? []).slice(0, 50).map((a) =>
          accountAddressSchema.parse({
            addressRef: a.id.slice(0, 200),
            isDefault: a.id === defaultId,
            lines: a.formatted.slice(0, 8).map((line) => line.slice(0, 300)),
          }),
        ),
      };
    },
    async listOrders(accessToken, first, after) {
      const data = z
        .object({
          customer: z.object({
            orders: z.object({
              nodes: z.array(orderSummaryNode),
              pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
            }),
          }),
        })
        .safeParse(await call(accessToken, ordersQuery, { first: Math.min(Math.max(first, 1), 50), after }));
      if (!data.success) throw new CustomerAccountApiError('INVALID_RESPONSE');
      const page = data.data.customer.orders;
      return {
        orders: page.nodes.map(toSummary),
        nextCursor: page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null,
      };
    },
    async readOrder(accessToken, orderGid) {
      const raw = await call(accessToken, orderQuery, { id: orderGid });
      const data = z
        .object({
          order: orderSummaryNode
            .extend({
              statusPageUrl: z.string().url().nullable().optional(),
              lineItems: z.object({
                nodes: z.array(z.object({ title: z.string(), variantTitle: z.string().nullable().optional(), quantity: z.number().int(), totalPrice: moneyV2.nullable().optional() })),
              }),
              fulfillments: z.object({
                nodes: z.array(
                  z.object({
                    status: z.string().nullable().optional(),
                    updatedAt: z.string().nullable().optional(),
                    estimatedDeliveryAt: z.string().nullable().optional(),
                    trackingInformation: z.array(z.object({ company: z.string().nullable().optional(), number: z.string().nullable().optional(), url: z.string().nullable().optional() })),
                  }),
                ),
              }),
              refunds: z.array(z.object({ createdAt: z.string(), totalRefunded: moneyV2 })),
            })
            .nullable(),
        })
        .safeParse(raw);
      if (!data.success) throw new CustomerAccountApiError('INVALID_RESPONSE');
      const order = data.data.order;
      if (!order) return null;
      const summary = toSummary(order);
      const safeUrl = (value: string | null | undefined): string | null => {
        if (!value) return null;
        try {
          const url = new URL(value);
          return url.protocol === 'https:' ? url.toString() : null;
        } catch {
          return null;
        }
      };
      return accountOrderDetailSchema.parse({
        ...summary,
        lines: order.lineItems.nodes.map((line) => ({
          title: line.title.slice(0, 300),
          variantTitle: line.variantTitle ?? null,
          quantity: line.quantity,
          total: line.totalPrice ?? { amount: '0', currencyCode: summary.total.currencyCode },
        })),
        fulfillments: order.fulfillments.nodes.map((f) => {
          const tracking = f.trackingInformation[0];
          return {
            status: (f.status ?? 'UNKNOWN').slice(0, 64),
            carrier: tracking?.company ?? null,
            trackingNumber: tracking?.number ?? null,
            trackingUrl: safeUrl(tracking?.url),
            estimatedDeliveryAt: f.estimatedDeliveryAt ? toIso(f.estimatedDeliveryAt) : null,
            updatedAt: f.updatedAt ? toIso(f.updatedAt) : null,
          };
        }),
        refunds: order.refunds.map((r) => ({ amount: r.totalRefunded, createdAt: toIso(r.createdAt) })),
        statusPageUrl: safeUrl(order.statusPageUrl),
      });
    },
  };
}

/** Re-exported for callers mapping errors to HTTP. */
export { CustomerAuthError };
