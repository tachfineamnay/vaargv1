/**
 * Single source of truth for the Shopify contract (Admin API, Storefront API
 * and webhooks). Every Shopify module imports these values so the API version,
 * the requested scopes and the webhook topic mapping can never drift apart.
 *
 * Verified against shopify.dev (2026-10):
 *  - standalone apps use the authorization code grant with a stored state
 *    nonce, a client-secret HMAC over the callback query and an anchored shop
 *    domain pattern;
 *  - apps created on or after 2026-12-01 must request expiring offline access
 *    tokens (`expiring=1`), which carry a refresh token;
 *  - a `write_*` scope implies its matching `read_*` scope.
 */
export const SHOPIFY_API_VERSION = '2026-10' as const;

/** Least-privilege scopes the Shopify connect flow requires to operate. */
export const SHOPIFY_REQUIRED_SCOPES = [
  'read_products',
  'write_products',
  'read_inventory',
  'write_inventory',
  'read_orders',
  'read_customers',
  'read_fulfillments',
  'read_locations',
  'read_webhooks',
  'write_webhooks',
] as const;

/**
 * Optional scopes. They unlock provider-owned writes and full order history;
 * the merchant may grant or withhold them, so they never block an install.
 * `read_all_orders` additionally requires Shopify approval.
 */
export const SHOPIFY_OPTIONAL_SCOPES = [
  'write_orders',
  'write_customers',
  'write_fulfillments',
  'read_all_orders',
] as const;

export type ShopifyRequiredScope = (typeof SHOPIFY_REQUIRED_SCOPES)[number];
export type ShopifyOptionalScope = (typeof SHOPIFY_OPTIONAL_SCOPES)[number];

/** REST-style webhook topic -> GraphQL `WebhookSubscriptionTopic` enum. */
export const SHOPIFY_WEBHOOK_TOPIC_MAP = {
  'orders/create': 'ORDERS_CREATE',
  'orders/updated': 'ORDERS_UPDATED',
  'orders/paid': 'ORDERS_PAID',
  'orders/cancelled': 'ORDERS_CANCELLED',
  'orders/fulfilled': 'ORDERS_FULFILLED',
  'refunds/create': 'REFUNDS_CREATE',
  'customers/create': 'CUSTOMERS_CREATE',
  'customers/update': 'CUSTOMERS_UPDATE',
  'customers/delete': 'CUSTOMERS_DELETE',
  'customers/data_request': 'CUSTOMERS_DATA_REQUEST',
  'customers/redact': 'CUSTOMERS_REDACT',
  'shop/redact': 'SHOP_REDACT',
  'app/uninstalled': 'APP_UNINSTALLED',
  'products/update': 'PRODUCTS_UPDATE',
  'inventory_levels/update': 'INVENTORY_LEVELS_UPDATE',
} as const;

export type ShopifyWebhookTopic = keyof typeof SHOPIFY_WEBHOOK_TOPIC_MAP;
export type ShopifyGraphqlWebhookTopic =
  (typeof SHOPIFY_WEBHOOK_TOPIC_MAP)[ShopifyWebhookTopic];

/** Topics registered for every merchant-managed installation. */
export const SHOPIFY_DEFAULT_WEBHOOK_TOPICS: readonly ShopifyWebhookTopic[] = [
  'app/uninstalled',
  'orders/create',
  'orders/updated',
  'orders/paid',
  'orders/cancelled',
  'orders/fulfilled',
  'refunds/create',
  'customers/create',
  'customers/update',
  'customers/delete',
  'customers/data_request',
  'customers/redact',
  'shop/redact',
  'products/update',
  'inventory_levels/update',
];

export function shopifyGraphqlEndpoint(domain: string, apiVersion: string = SHOPIFY_API_VERSION): string {
  return `https://${domain}/admin/api/${apiVersion}/graphql.json`;
}

export function shopifyStorefrontEndpoint(domain: string, apiVersion: string = SHOPIFY_API_VERSION): string {
  return `https://${domain}/api/${apiVersion}/graphql.json`;
}

/**
 * Scopes the merchant did not grant. A `write_*` grant satisfies the matching
 * `read_*` requirement, exactly like Shopify scopes it.
 */
export function missingShopifyScopes(
  granted: readonly string[],
  required: readonly string[] = SHOPIFY_REQUIRED_SCOPES,
): string[] {
  const set = new Set(granted);
  return required.filter(
    (scope) => !set.has(scope) && !set.has(scope.replace(/^read_/, 'write_')),
  );
}
