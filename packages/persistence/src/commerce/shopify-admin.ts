import { z } from 'zod';
import {
  collectionSchema as canonicalCollectionSchema,
  pageInfoSchema,
  productSchema as canonicalProductSchema,
  variantSchema as canonicalVariantSchema,
  type CommerceContext,
  type CommercePage,
  type CommercePort,
} from './contracts.js';
import { CommerceError } from './shopify.js';
import { SHOPIFY_API_VERSION, shopifyGraphqlEndpoint } from './shopify-api.js';
import type { ShopifyRateLimiter } from './rate-limit.js';

/**
 * Shopify Admin GraphQL adapter (2026-10).
 *
 * The Admin API is the authoritative source for catalog, variants, inventory
 * and pricing. This adapter maps the Admin responses onto the same canonical
 * commerce contracts the Storefront adapter produces, so the existing
 * projection, import and storefront code stays provider independent.
 *
 * Credentials arrive per store from the commerce credential vault; nothing in
 * this module reads the environment.
 */

export class ShopifyAdminError extends Error {
  constructor(
    readonly code:
      | 'NOT_CONFIGURED'
      | 'LIMITED_SCOPE'
      | 'THROTTLED'
      | 'UNAUTHORIZED'
      | 'UNAVAILABLE'
      | 'INVALID_RESPONSE'
      | 'NOT_FOUND',
    readonly retryable: boolean = code === 'THROTTLED' || code === 'UNAVAILABLE',
  ) {
    super(code);
    this.name = 'ShopifyAdminError';
  }
}

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface ShopifyAdminClientConfig {
  domain: string;
  accessToken: string;
  apiVersion?: string;
}

export interface ShopifyAdminClientOptions {
  fetcher?: Fetcher;
  rateLimiter?: ShopifyRateLimiter;
  timeoutMs?: number;
  maxAttempts?: number;
}

const envelopeSchema = z.object({
  data: z.unknown().optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        extensions: z.object({ code: z.string().optional() }).optional(),
      }),
    )
    .optional(),
});

/** GraphQL client with the shared timeout, retry and rate-limit behaviour. */
export function createShopifyAdminClient(
  configuration: unknown,
  options: ShopifyAdminClientOptions = {},
) {
  const config = z
    .strictObject({
      domain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/),
      accessToken: z.string().min(1).max(4096),
      apiVersion: z.string().regex(/^\d{4}-\d{2}$/).optional(),
    })
    .parse(configuration);
  const fetcher = options.fetcher ?? fetch;
  const attempts = z.number().int().min(1).max(5).parse(options.maxAttempts ?? 3);
  const timeout = z.number().int().min(100).max(30000).parse(options.timeoutMs ?? 10000);
  const endpoint = shopifyGraphqlEndpoint(config.domain, config.apiVersion ?? SHOPIFY_API_VERSION);

  async function call(
    query: string,
    variables: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    let lastError: ShopifyAdminError = new ShopifyAdminError('UNAVAILABLE');
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (signal?.aborted) throw new ShopifyAdminError('UNAVAILABLE', false);
      try {
        await options.rateLimiter?.acquire(signal);
      } catch {
        throw new ShopifyAdminError('UNAVAILABLE', false);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const response = await fetcher(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            'x-shopify-access-token': config.accessToken,
          },
          body: JSON.stringify({ query, variables }),
          signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        });
        if (response.status === 429) {
          const header = response.headers.get('retry-after');
          if (header && options.rateLimiter?.defer) {
            const seconds = Number(header);
            const wait = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
            if (Number.isFinite(wait) && wait > 0) {
              try {
                await options.rateLimiter.defer(Math.min(86400000, Math.ceil(wait)));
              } catch {
                throw new ShopifyAdminError('UNAVAILABLE', false);
              }
            }
          }
          throw new ShopifyAdminError('THROTTLED');
        }
        if (response.status === 401) throw new ShopifyAdminError('UNAUTHORIZED', false);
        if (response.status === 403) throw new ShopifyAdminError('LIMITED_SCOPE', false);
        if (response.status >= 500) throw new ShopifyAdminError('UNAVAILABLE');
        if (!response.ok) throw new ShopifyAdminError('UNAVAILABLE', false);
        const envelope = envelopeSchema.safeParse(await response.json());
        if (!envelope.success) throw new ShopifyAdminError('INVALID_RESPONSE', false);
        const codes = (envelope.data?.errors ?? []).map((error) => error.extensions?.code ?? '');
        if (codes.includes('THROTTLED')) throw new ShopifyAdminError('THROTTLED');
        if (codes.includes('ACCESS_DENIED')) throw new ShopifyAdminError('LIMITED_SCOPE', false);
        if (envelope.data?.errors?.length) {
          const transient = codes.every(
            (code) => code === 'THROTTLED' || code === 'INTERNAL_SERVER_ERROR',
          );
          throw new ShopifyAdminError(transient ? 'UNAVAILABLE' : 'INVALID_RESPONSE', transient);
        }
        return envelope.data?.data;
      } catch (error) {
        lastError =
          error instanceof ShopifyAdminError
            ? error
            : new ShopifyAdminError(controller.signal.aborted ? 'UNAVAILABLE' : 'UNAVAILABLE');
        if (!lastError.retryable || attempt + 1 === attempts) throw lastError;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(2000, 250 * 2 ** attempt)));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError;
  }

  return { call, endpoint, domain: config.domain, apiVersion: config.apiVersion ?? SHOPIFY_API_VERSION };
}

export type ShopifyAdminClient = ReturnType<typeof createShopifyAdminClient>;

const moneySchema = z.object({
  amount: z.string(),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
});

const adminImageSchema = z.object({
  url: z.string(),
  altText: z.string().nullable().optional(),
});

const adminMediaSchema = z.object({
  __typename: z.enum(['MediaImage', 'Video', 'ExternalVideo', 'Model3d']),
  id: z.string(),
  mediaContentType: z.enum(['IMAGE', 'VIDEO', 'EXTERNAL_VIDEO', 'MODEL_3D']),
  alt: z.string().nullable().optional(),
  previewImage: adminImageSchema.nullable().optional(),
  image: adminImageSchema.nullable().optional(),
  originUrl: z.string().nullable().optional(),
  sources: z.array(z.object({ url: z.string(), mimeType: z.string(), format: z.string() })).optional(),
});

const adminVariantSchema = z.object({
  id: z.string(),
  title: z.string(),
  sku: z.string().nullable().optional(),
  availableForSale: z.boolean(),
  position: z.number().int().nonnegative().optional(),
  selectedOptions: z.array(z.object({ name: z.string(), value: z.string() })),
  inventoryQuantity: z.number().int().nullable().optional(),
  contextualPricing: z
    .object({ price: moneySchema, compareAtPrice: moneySchema.nullable().optional() })
    .nullable()
    .optional(),
  price: z.string().optional(),
  compareAtPrice: z.string().nullable().optional(),
  image: adminImageSchema.nullable().optional(),
});

const adminProductSchema = z.object({
  id: z.string(),
  handle: z.string(),
  title: z.string(),
  description: z.string(),
  productType: z.string(),
  vendor: z.string(),
  tags: z.array(z.string()),
  status: z.string(),
  updatedAt: z.string(),
  publishedAt: z.string().nullable().optional(),
  variants: z.object({
    nodes: z.array(adminVariantSchema),
    pageInfo: pageInfoSchema,
  }),
  media: z.object({
    nodes: z.array(adminMediaSchema),
    pageInfo: pageInfoSchema,
  }),
});

const adminCollectionSchema = z.object({
  id: z.string(),
  handle: z.string(),
  title: z.string(),
  description: z.string(),
  updatedAt: z.string(),
  image: adminImageSchema.nullable().optional(),
  products: z.object({
    nodes: z.array(z.object({ id: z.string() })),
    pageInfo: pageInfoSchema,
  }),
});

const MEDIA_FIELDS = `nodes {
  __typename id mediaContentType alt
  previewImage { url altText }
  ... on MediaImage { image { url altText } }
  ... on ExternalVideo { originUrl }
  ... on Video { sources { url mimeType format } }
  ... on Model3d { sources { url mimeType format } }
}`;

const PRODUCT_FIELDS = `nodes {
  id handle title description productType vendor tags status updatedAt publishedAt
  variants(first: 100) {
    nodes {
      id title sku availableForSale position selectedOptions { name value } inventoryQuantity
      contextualPricing(context: $pricing) { price { amount currencyCode } compareAtPrice { amount currencyCode } }
      image { url altText }
    }
    pageInfo { hasNextPage endCursor }
  }
  media(first: 100) { ${MEDIA_FIELDS} pageInfo { hasNextPage endCursor } }
}`;

const PRODUCTS_QUERY = `query VaargAdminProducts($first: Int!, $after: String, $pricing: ContextualPricingContext!) {
  products(first: $first, after: $after, sortKey: UPDATED_AT, query: "status:active") {
    ${PRODUCT_FIELDS}
    pageInfo { hasNextPage endCursor }
  }
}`;

const PRODUCTS_QUERY_FALLBACK = `query VaargAdminProducts($first: Int!, $after: String, $country: CountryCode!) {
  products(first: $first, after: $after, sortKey: UPDATED_AT, query: "status:active") {
    nodes {
      id handle title description productType vendor tags status updatedAt publishedAt
      variants(first: 100) {
        nodes {
          id title sku availableForSale position selectedOptions { name value } inventoryQuantity
          price compareAtPrice
          image { url altText }
        }
        pageInfo { hasNextPage endCursor }
      }
      media(first: 100) { ${MEDIA_FIELDS} pageInfo { hasNextPage endCursor } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

const COLLECTIONS_QUERY = `query VaargAdminCollections($first: Int!, $after: String) {
  collections(first: $first, after: $after, sortKey: UPDATED_AT) {
    nodes {
      id handle title description updatedAt
      image { url altText }
      products(first: 100) { nodes { id } pageInfo { hasNextPage endCursor } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

const SHOP_QUERY = `query VaargShop {
  shop { id name myshopifyDomain currencyCode }
}`;

const SCOPES_QUERY = `query VaargScopes {
  currentAppInstallation { accessScopes { handle } }
}`;

/** Admin errors map onto the shared commerce error contract. */
function toCommerceError(error: unknown): CommerceError {
  if (error instanceof CommerceError) return error;
  if (error instanceof ShopifyAdminError) {
    if (error.code === 'THROTTLED') return new CommerceError('THROTTLED', true);
    if (error.code === 'INVALID_RESPONSE') return new CommerceError('INVALID_RESPONSE');
    if (error.code === 'NOT_CONFIGURED') return new CommerceError('NOT_CONFIGURED');
    return new CommerceError('PROVIDER_ERROR', error.retryable);
  }
  return new CommerceError('PROVIDER_ERROR', true);
}

function iso(value: string): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new CommerceError('INVALID_RESPONSE');
  return new Date(time).toISOString();
}

function image(node: { url: string; altText?: string | null | undefined } | null | undefined) {
  if (!node) return null;
  try {
    const url = new URL(node.url);
    if (url.protocol !== 'https:') return null;
    return { id: null, url: url.toString(), altText: node.altText ?? null };
  } catch {
    return null;
  }
}

/** Map an Admin media node onto the canonical media contract. */
function media(node: z.infer<typeof adminMediaSchema>) {
  const preview = image(node.previewImage);
  const base = {
    id: node.id,
    alt: node.alt ?? null,
    previewImage: preview,
  };
  if (node.__typename === 'MediaImage') {
    return { ...base, __typename: 'MediaImage' as const, mediaContentType: 'IMAGE' as const, image: image(node.image) };
  }
  if (node.__typename === 'ExternalVideo') {
    return {
      ...base,
      __typename: 'ExternalVideo' as const,
      mediaContentType: 'EXTERNAL_VIDEO' as const,
      originUrl: node.originUrl ?? '',
    };
  }
  const sources = (node.sources ?? []).map((source) => ({
    url: source.url,
    mimeType: source.mimeType,
    format: source.format,
  }));
  if (node.__typename === 'Video') {
    return { ...base, __typename: 'Video' as const, mediaContentType: 'VIDEO' as const, sources };
  }
  return { ...base, __typename: 'Model3d' as const, mediaContentType: 'MODEL_3D' as const, sources };
}

export interface ShopifyAdminCatalogOptions extends ShopifyAdminClientOptions {
  expectedCurrency?: string;
}

/**
 * Admin-backed catalog port. Prices are contextual (market) prices when the
 * API supports them and shop prices otherwise; a currency that does not match
 * the store market is never silently accepted.
 */
export function createShopifyAdminCatalog(
  configuration: unknown,
  options: ShopifyAdminCatalogOptions = {},
): { status: 'NOT_CONFIGURED' } | { status: 'READY'; port: CommercePort; client: ShopifyAdminClient } {
  if (configuration == null) return { status: 'NOT_CONFIGURED' };
  const client = createShopifyAdminClient(configuration, options);
  const expectedCurrency = options.expectedCurrency
    ? z.string().regex(/^[A-Z]{3}$/).parse(options.expectedCurrency)
    : null;
  let contextualPricing = true;

  const mapVariant = (
    node: z.infer<typeof adminVariantSchema>,
    currency: string,
  ): z.infer<typeof canonicalVariantSchema> => {
    const contextual = node.contextualPricing;
    const price = contextual
      ? contextual.price
      : { amount: node.price ?? '0', currencyCode: currency };
    const compareAt = contextual
      ? contextual.compareAtPrice ?? null
      : node.compareAtPrice
        ? { amount: node.compareAtPrice, currencyCode: currency }
        : null;
    if (price.currencyCode !== currency) throw new CommerceError('INVALID_RESPONSE');
    if (compareAt && compareAt.currencyCode !== currency) throw new CommerceError('INVALID_RESPONSE');
    return {
      id: node.id,
      title: node.title,
      availableForSale: node.availableForSale,
      price: { amount: price.amount, currencyCode: price.currencyCode },
      compareAtPrice: compareAt ? { amount: compareAt.amount, currencyCode: compareAt.currencyCode } : null,
      selectedOptions: node.selectedOptions,
      sku: node.sku ?? null,
      position: node.position ?? 0,
      quantityAvailable: node.inventoryQuantity ?? null,
      currentlyNotInStock: !node.availableForSale && (node.inventoryQuantity ?? 0) === 0,
      image: image(node.image),
    };
  };

  const mapProduct = (
    node: z.infer<typeof adminProductSchema>,
    currency: string,
  ): z.infer<typeof canonicalProductSchema> => {
    const mediaNodes = node.media.nodes.map(media);
    const images = mediaNodes
      .filter((entry) => entry.mediaContentType === 'IMAGE')
      .map((entry) =>
        entry.__typename === 'MediaImage' && entry.image
          ? entry.image
          : entry.previewImage ?? { id: null, url: '', altText: null },
      )
      .filter((entry) => entry.url.length > 0);
    return {
      id: node.id,
      handle: node.handle,
      title: node.title,
      description: node.description,
      productType: node.productType,
      vendor: node.vendor,
      tags: node.tags,
      updatedAt: iso(node.updatedAt),
      publishedAt: node.publishedAt ? iso(node.publishedAt) : undefined,
      availableForSale: node.variants.nodes.some((variant) => variant.availableForSale),
      variants: {
        nodes: node.variants.nodes.map((variant) => mapVariant(variant, currency)),
        pageInfo: node.variants.pageInfo,
      },
      images: { nodes: images, pageInfo: node.media.pageInfo },
      media: { nodes: mediaNodes, pageInfo: node.media.pageInfo },
    };
  };

  const shopCurrency = async (signal?: AbortSignal): Promise<string> => {
    const data = z
      .object({ shop: z.object({ currencyCode: z.string().regex(/^[A-Z]{3}$/) }) })
      .safeParse(await client.call(SHOP_QUERY, {}, signal));
    if (!data.success) throw new CommerceError('INVALID_RESPONSE');
    return data.data.shop.currencyCode;
  };

  async function loadProducts(
    context: CommerceContext,
    after: string | null,
    signal?: AbortSignal,
  ): Promise<CommercePage<z.infer<typeof canonicalProductSchema>>> {
        const scope = z.object({ country: z.string().regex(/^[A-Z]{2}$/), language: z.string().regex(/^[A-Z]{2,3}$/) }).parse(context);
        const currency = expectedCurrency ?? (await shopCurrency(signal));
        const first = 20;
        let raw: unknown;
        if (contextualPricing) {
          try {
            raw = await client.call(
              PRODUCTS_QUERY,
              { first, after, pricing: { country: scope.country } },
              signal,
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (message !== 'INVALID_RESPONSE') throw error;
            // The API does not expose contextual pricing: fall back to shop prices.
            contextualPricing = false;
            raw = await client.call(PRODUCTS_QUERY_FALLBACK, { first, after, country: scope.country }, signal);
          }
        } else {
          raw = await client.call(PRODUCTS_QUERY_FALLBACK, { first, after, country: scope.country }, signal);
        }
        const page = z
          .object({ products: z.object({ nodes: z.array(adminProductSchema), pageInfo: pageInfoSchema }) })
          .safeParse(raw);
        if (!page.success) throw new CommerceError('INVALID_RESPONSE');
        const items = page.data.products.nodes.map((node) => {
          const product = mapProduct(node, currency);
          return canonicalProductSchema.parse(product);
        });
        return {
          items,
          nextCursor: page.data.products.pageInfo.hasNextPage
            ? page.data.products.pageInfo.endCursor
            : null,
        };
      }

  async function loadCollections(
    _context: CommerceContext,
    after: string | null,
    signal?: AbortSignal,
  ): Promise<CommercePage<z.infer<typeof canonicalCollectionSchema>>> {
    const raw = await client.call(COLLECTIONS_QUERY, { first: 20, after }, signal);
    const page = z
      .object({ collections: z.object({ nodes: z.array(adminCollectionSchema), pageInfo: pageInfoSchema }) })
      .safeParse(raw);
    if (!page.success) throw new CommerceError('INVALID_RESPONSE');
    const items = page.data.collections.nodes.map((node) =>
      canonicalCollectionSchema.parse({
        id: node.id,
        handle: node.handle,
        title: node.title,
        description: node.description,
        updatedAt: iso(node.updatedAt),
        image: image(node.image),
        products: { nodes: node.products.nodes, pageInfo: node.products.pageInfo },
      }),
    );
    return {
      items,
      nextCursor: page.data.collections.pageInfo.hasNextPage
        ? page.data.collections.pageInfo.endCursor
        : null,
    };
  }

  return {
    status: 'READY',
    client,
    port: {
      async products(context: CommerceContext, after: string | null, signal?: AbortSignal): Promise<CommercePage<z.infer<typeof canonicalProductSchema>>> {
        try {
          return await loadProducts(context, after, signal);
        } catch (error) {
          throw toCommerceError(error);
        }
      },
      async collections(context: CommerceContext, after: string | null, signal?: AbortSignal): Promise<CommercePage<z.infer<typeof canonicalCollectionSchema>>> {
        try {
          return await loadCollections(context, after, signal);
        } catch (error) {
          throw toCommerceError(error);
        }
      },
    },
  };
}

/** Shop identity for an installation (shop id is the Customer Account shop id). */
export async function readShopifyShopInfo(
  client: ShopifyAdminClient,
  signal?: AbortSignal,
): Promise<{ shopId: string; name: string; domain: string; currencyCode: string }> {
  const data = z
    .object({
      shop: z.object({
        id: z.string(),
        name: z.string(),
        myshopifyDomain: z.string(),
        currencyCode: z.string().regex(/^[A-Z]{3}$/),
      }),
    })
    .safeParse(await client.call(SHOP_QUERY, {}, signal));
  if (!data.success) throw new ShopifyAdminError('INVALID_RESPONSE', false);
  const shopId = data.data.shop.id.split('/').pop();
  if (!shopId || !/^\d{1,20}$/.test(shopId)) throw new ShopifyAdminError('INVALID_RESPONSE', false);
  return {
    shopId,
    name: data.data.shop.name,
    domain: data.data.shop.myshopifyDomain.toLowerCase(),
    currencyCode: data.data.shop.currencyCode,
  };
}

/** Scopes Shopify granted to this installation. */
export async function readShopifyGrantedScopes(
  client: ShopifyAdminClient,
  signal?: AbortSignal,
): Promise<string[]> {
  const data = z
    .object({
      currentAppInstallation: z.object({ accessScopes: z.array(z.object({ handle: z.string() })) }),
    })
    .safeParse(await client.call(SCOPES_QUERY, {}, signal));
  if (!data.success) throw new ShopifyAdminError('INVALID_RESPONSE', false);
  return data.data.currentAppInstallation.accessScopes.map((scope) => scope.handle).sort();
}
