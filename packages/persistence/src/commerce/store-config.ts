import { z } from 'zod';

const hostSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/);

const wordpressBindingSchema = z.strictObject({
  website: z.string().url().regex(/^https:\/\//).max(2048),
  usernameEnv: z.string().regex(/^WORDPRESS_[A-Z0-9_]+$/).max(128),
  passwordEnv: z.string().regex(/^WORDPRESS_[A-Z0-9_]+$/).max(128),
}).optional();

const wooCommerceBindingSchema = z.strictObject({
  website: z.string().url().regex(/^https:\/\//).max(2048),
  consumerKeyEnv: z.string().regex(/^WOOCOMMERCE_[A-Z0-9_]+$/).max(128),
  consumerSecretEnv: z.string().regex(/^WOOCOMMERCE_[A-Z0-9_]+$/).max(128),
  webhookSecretEnv: z.string().regex(/^WOOCOMMERCE_[A-Z0-9_]+$/).max(128).optional(),
}).optional();

const bindingSchema = z.strictObject({
  host: hostSchema,
  storeId: z.uuid(),
  country: z.string().regex(/^[A-Z]{2}$/),
  language: z.string().regex(/^[A-Z]{2,3}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  shopifyDomain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/).optional(),
  tokenEnv: z.string().regex(/^SHOPIFY_[A-Z0-9_]+$/).max(128).optional(),
  checkoutHosts: z.array(hostSchema).max(20).optional(),
  metafields: z
    .array(
      z.strictObject({ namespace: z.string().min(1).max(255), key: z.string().min(1).max(255) }),
    )
    .max(50)
    .optional(),
  wooCommerce: wooCommerceBindingSchema,
  wordpress: wordpressBindingSchema,
  customerAccount: z
    .strictObject({
      shopId: z.string().regex(/^\d{1,20}$/),
      clientIdEnv: z.string().regex(/^SHOPIFY_[A-Z0-9_]+$/).max(128),
      clientSecretEnv: z.string().regex(/^SHOPIFY_[A-Z0-9_]+$/).max(128).optional(),
      discoveryHost: hostSchema,
      trustedEndpointHosts: z.array(hostSchema).min(1).max(10),
    })
    .optional(),
  admin: z
    .strictObject({
      tokenEnv: z.string().regex(/^SHOPIFY_[A-Z0-9_]+$/).max(128),
      webhookSecretEnv: z.string().regex(/^SHOPIFY_[A-Z0-9_]+$/).max(128),
      readAllOrdersApproved: z.boolean().default(false),
    })
    .optional(),
});

export type StorefrontBinding = z.infer<typeof bindingSchema>;

export function parseStorefrontBindings(raw: unknown): StorefrontBinding[] {
  const entries = z.array(bindingSchema).max(1000).parse(raw);
  const hosts = new Set<string>();
  const stores = new Map<string, string>();
  const providers = new Map<string, string>();
  const markets = new Map<string, string>();
  for (const entry of entries) {
    if (hosts.has(entry.host)) throw new Error('DUPLICATE_STOREFRONT_HOST');
    hosts.add(entry.host);
    const provider = JSON.stringify({
      shopifyDomain: entry.shopifyDomain,
      tokenEnv: entry.tokenEnv,
      metafields: entry.metafields ?? [],
      customerAccount: entry.customerAccount ?? null,
      admin: entry.admin ?? null,
      wooCommerce: entry.wooCommerce ?? null,
    });
    if (stores.has(entry.storeId) && stores.get(entry.storeId) !== provider)
      throw new Error('CONFLICTING_STORE_PROVIDER');
    stores.set(entry.storeId, provider);
    // One provider installation serves one store: a shared shop or WooCommerce
    // site across two tenants would leak one tenant's catalogue into the other.
    const installation = entry.shopifyDomain ?? entry.wooCommerce?.website ?? null;
    if (installation) {
      if (providers.has(installation) && providers.get(installation) !== entry.storeId)
        throw new Error('PROVIDER_ASSIGNED_TO_MULTIPLE_STORES');
      providers.set(installation, entry.storeId);
    }
    const market = `${entry.storeId}:${entry.country}:${entry.language}`;
    if (markets.has(market) && markets.get(market) !== entry.currency)
      throw new Error('CONFLICTING_MARKET_CURRENCY');
    markets.set(market, entry.currency);
  }
  return entries;
}

export function loadStorefrontBindings(env: NodeJS.ProcessEnv = process.env): StorefrontBinding[] {
  const raw = env.STOREFRONT_BINDINGS_JSON;
  if (!raw) return [];
  try {
    return parseStorefrontBindings(JSON.parse(raw));
  } catch {
    throw new Error('INVALID_STOREFRONT_BINDINGS');
  }
}

export function resolveStorefront(
  bindings: readonly StorefrontBinding[],
  host: unknown,
): StorefrontBinding | null {
  if (typeof host !== 'string' || host.length > 260) return null;
  const match = /^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(host);
  if (!match || (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))) return null;
  const hostname = match[1]!.toLowerCase();
  if (!hostSchema.safeParse(hostname).success) return null;
  return bindings.find((entry) => entry.host === hostname) ?? null;
}