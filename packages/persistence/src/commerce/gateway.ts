import type { Pool } from 'pg';
import { createShopifyCommerce } from './shopify.js';
import { createShopifyCart } from './shopify-cart.js';
import { createShopifyRateLimiter, type RateLimitClient } from './rate-limit.js';
import { listCommerceIntegrations, loadCommerceCredentialVault, readShopifyAdminCredentials, readWooCommerceCredentials, resolveShopifyStorefront, type CommerceProvider } from './integration-config.js';
import { createShopifyAdminCatalog } from './shopify-admin.js';
import { createWooCommerceCatalog } from './woo-catalog.js';
import { createWordPressCatalog } from './wordpress.js';
import { readWordPressCredentials } from './integration-config.js';
import { createWooCartPort } from './woo-cart-port.js';
import type { StorefrontBinding } from './store-config.js';
import type { CatalogPort, CartPort, CheckoutPort } from './contracts.js';
import { operationalDefaults, readStoreRateLimit } from '../merchant/operations.js';

/** Provider factories own credential resolution and adapter construction. */
export type CommerceGatewayFactory = (binding: StorefrontBinding) => Promise<CommerceGatewayConnection | null>;
export type CommerceGatewayConnection = {
  provider: CommerceProvider;
  capabilities: { catalog: boolean; cart: boolean; checkout: boolean };
  catalog: CatalogPort | null;
  cart: CartPort | null;
  checkout: CheckoutPort | null;
  /** Hosts a provider may redirect a shopper to for checkout. */
  checkoutHosts?: readonly string[];
};

export async function resolveCommerceGateway(pool: Pool, rateClient: RateLimitClient, binding: StorefrontBinding, env: NodeJS.ProcessEnv = process.env, factories: Partial<Record<CommerceProvider, CommerceGatewayFactory>> = {}): Promise<CommerceGatewayConnection | null> {
  const integrations = await listCommerceIntegrations(pool, binding.storeId);
  const enabled = integrations.filter(item => item.enabled);
  if (enabled.length > 1) throw new Error('MULTIPLE_ACTIVE_COMMERCE_INTEGRATIONS');
  const provider = enabled[0]?.provider ?? (integrations.some(item => item.provider === 'shopify') ? null : 'shopify');
  if (!provider) return null;
  const factory = factories[provider];
  if (factory) {
    const connection = await factory(binding);
    if (connection && connection.provider !== provider) throw new Error('COMMERCE_PROVIDER_MISMATCH');
    return connection
      ? { ...connection, checkoutHosts: connection.checkoutHosts ?? binding.checkoutHosts ?? [] }
      : null;
  }
  if (provider === 'woocommerce') {
    const vault = loadCommerceCredentialVault(env);
    if (!vault) throw new Error('COMMERCE_VAULT_NOT_CONFIGURED');
    const credentials = await readWooCommerceCredentials(pool, vault, binding.storeId);
    if (!credentials) return null;
    const catalog = createWooCommerceCatalog(credentials, { country: binding.country, language: binding.language, currency: binding.currency });
    const cart = createWooCartPort(credentials, { country: binding.country, language: binding.language, currency: binding.currency });
    // The native WooCommerce checkout lives on the merchant installation itself.
    const checkoutHosts = [...new Set([...(binding.checkoutHosts ?? []), new URL(credentials.website).hostname])];
    return { provider, capabilities: { catalog: true, cart: true, checkout: true }, catalog, cart, checkout: cart, checkoutHosts };
  }
  if (provider === 'wordpress') {
    const vault = loadCommerceCredentialVault(env);
    if (!vault) throw new Error('COMMERCE_VAULT_NOT_CONFIGURED');
    const credentials = await readWordPressCredentials(pool, vault, binding.storeId);
    if (!credentials) return null;
    const catalog = createWordPressCatalog(credentials, { country: binding.country, language: binding.language, currency: binding.currency });
    return { provider, capabilities: { catalog: true, cart: false, checkout: false }, catalog, cart: null, checkout: null };
  }
  const vault = loadCommerceCredentialVault(env);
  const storefront = await resolveShopifyStorefront(pool, {
    storeId: binding.storeId,
    shopifyDomain: binding.shopifyDomain!,
    ...(binding.tokenEnv ? { tokenEnv: binding.tokenEnv } : {}),
  }, env);
  const admin = vault ? await readShopifyAdminCredentials(pool, vault, binding.storeId) : null;
  if (!storefront && !admin) return null;
  // The tenant's configured request pacing shapes real provider traffic:
  // requests per minute become the minimum interval between start permits.
  const configured = await readStoreRateLimit(pool, binding.storeId, 'shopify');
  const requestsPerMinute = configured?.requestsPerMinute ?? operationalDefaults(env).requestsPerMinute;
  const pacingMs = Math.max(50, Math.min(60000, Math.floor(60000 / requestsPerMinute)));
  const limiter = createShopifyRateLimiter(rateClient, binding.storeId, pacingMs);
  // The Admin API is authoritative for catalog, variants, inventory and
  // pricing; the Storefront API stays the source of the native cart.
  const adminCatalog = admin
    ? createShopifyAdminCatalog({ domain: admin.domain, accessToken: admin.accessToken }, { expectedCurrency: binding.currency, rateLimiter: limiter })
    : null;
  const storefrontCatalog = storefront?.token
    ? createShopifyCommerce({ domain: storefront.domain, token: storefront.token, tokenType: storefront.storefrontTokenType, apiVersion: '2026-10' }, { expectedCurrency: binding.currency, rateLimiter: limiter, ...(binding.metafields ? { metafields: binding.metafields } : {}) })
    : null;
  const cart = storefront?.token && storefront.storefrontTokenType === 'public' ? createShopifyCart({ domain: storefront.domain, token: storefront.token, apiVersion: '2026-10' }, { expectedCurrency: binding.currency, rateLimiter: limiter }) : null;
  const catalogPort = adminCatalog?.status === 'READY' ? adminCatalog.port : storefrontCatalog?.status === 'READY' ? storefrontCatalog.port : null;
  const cartPort = cart?.status === 'READY' ? cart.port : null;
  return { provider, capabilities: { catalog: !!catalogPort, cart: !!cartPort, checkout: !!cartPort }, catalog: catalogPort, cart: cartPort, checkout: cartPort, checkoutHosts: binding.checkoutHosts ?? [] };
}