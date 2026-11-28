import { z } from 'zod';
import type { ShopifyRateLimiter } from './rate-limit.js';

const configSchema = z.strictObject({ domain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/), token: z.string().min(1), apiVersion: z.literal('2026-10') });
const contextSchema = z.strictObject({ country: z.string().regex(/^[A-Z]{2}$/), language: z.string().regex(/^[A-Z]{2,3}$/) });
const cartIdSchema = z.string().regex(/^gid:\/\/shopify\/Cart\/[^\s?#]+\?key=[^\s&#]+$/).max(2048);
const lineIdSchema = z.string().startsWith('gid://shopify/CartLine/').max(2048);
const updateLinesSchema = z.array(z.strictObject({ id: lineIdSchema, quantity: z.number().int().min(1).max(999) })).min(1).max(250);
const addLinesSchema = z.array(z.strictObject({ merchandiseId: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/), quantity: z.number().int().min(1).max(999), attributes: z.array(z.strictObject({ key: z.string().min(1).max(255), value: z.string().max(1024) })).max(20) })).min(1).max(250);
const payloadSchema = z.object({ cart: z.object({ id: cartIdSchema }).nullable(), userErrors: z.array(z.object({ field: z.array(z.string()).nullable(), message: z.string(), code: z.string().nullable() })), warnings: z.array(z.object({ code: z.string(), message: z.string(), target: z.string() })) });
const envelopeSchema = z.object({ errors: z.array(z.unknown()).max(0).optional(), data: z.record(z.string(), payloadSchema), extensions: z.object({ context: contextSchema }) });
const moneySchema = z.object({ amount: z.string().regex(/^\d+(\.\d+)?$/), currencyCode: z.string().regex(/^[A-Z]{3}$/) });
const lineSchema = z.object({ id: lineIdSchema, quantity: z.number().int().positive(), attributes: z.array(z.object({ key: z.string(), value: z.string() })), cost: z.object({ totalAmount: moneySchema }), merchandise: z.object({ id: z.string().startsWith('gid://shopify/ProductVariant/'), title: z.string(), availableForSale: z.boolean(), price: moneySchema, product: z.object({ id: z.string().startsWith('gid://shopify/Product/'), title: z.string(), handle: z.string() }) }) });
const cartSchema = z.object({ id: cartIdSchema, checkoutUrl: z.url(), updatedAt: z.iso.datetime(), totalQuantity: z.number().int().nonnegative(), buyerIdentity: z.object({ countryCode: z.string().nullable() }), discountCodes: z.array(z.object({ code: z.string(), applicable: z.boolean() })), cost: z.object({ subtotalAmount: moneySchema, totalAmount: moneySchema }), lines: z.object({ nodes: z.array(lineSchema).max(100), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }) });
const readSchema = z.object({ errors: z.array(z.unknown()).max(0).optional(), data: z.object({ localization: z.object({ country: z.object({ currency: z.object({ isoCode: z.string() }) }) }), cart: cartSchema.nullable() }), extensions: z.object({ context: contextSchema }) });
const variantReadSchema = z.object({ errors: z.array(z.unknown()).max(0).optional(), data: z.object({ localization: z.object({ country: z.object({ currency: z.object({ isoCode: z.string() }) }) }), node: z.object({ __typename: z.literal('ProductVariant'), id: z.string(), availableForSale: z.boolean(), requiresComponents: z.boolean(), quantityAvailable: z.number().int().nonnegative().nullable(), quantityRule: z.object({ minimum: z.number().int().positive(), maximum: z.number().int().positive().nullable(), increment: z.number().int().positive() }), price: moneySchema, product: z.object({ id: z.string().startsWith('gid://shopify/Product/'), requiresSellingPlan: z.boolean() }) }).nullable() }), extensions: z.object({ context: contextSchema }) });
type Context = z.infer<typeof contextSchema>;
type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Mutation failures after dispatch are ambiguous; the caller must reconcile, never replay. */
export class ShopifyCartError extends Error {
  constructor(readonly code: 'UNKNOWN' | 'CANCELLED' | 'RATE_LIMIT_UNAVAILABLE' | 'INVALID_RESPONSE' | 'PROVIDER_ERROR') { super(code); }
}

export function createShopifyCart(configuration: unknown, options: { expectedCurrency: string; rateLimiter: ShopifyRateLimiter; fetcher?: Fetcher; timeoutMs?: number }) {
  if (configuration == null) return { status: 'NOT_CONFIGURED' as const };
  const config = configSchema.parse(configuration);
  z.string().regex(/^[A-Z]{3}$/).parse(options.expectedCurrency);
  const timeoutMs = z.number().int().min(100).max(30000).parse(options.timeoutMs ?? 10000);
  const fetcher = options.fetcher ?? fetch;
  async function mutate(input: Context, operation: 'cartCreate' | 'cartLinesAdd' | 'cartLinesUpdate' | 'cartLinesRemove' | 'cartBuyerIdentityUpdate', query: string, variables: Record<string, unknown>, signal?: AbortSignal) {
    const context = contextSchema.parse(input);
    if (signal?.aborted) throw new ShopifyCartError('CANCELLED');
    try { await options.rateLimiter.acquire(signal); } catch { throw new ShopifyCartError(signal?.aborted ? 'CANCELLED' : 'RATE_LIMIT_UNAVAILABLE'); }
    if (signal?.aborted) throw new ShopifyCartError('CANCELLED');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetcher(`https://${config.domain}/api/${config.apiVersion}/graphql.json`, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', 'X-Shopify-Storefront-Access-Token': config.token },
        body: JSON.stringify({ query, variables: { ...context, ...variables } }),
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      });
      if (!response.ok || response.headers.get('x-shopify-api-version') !== config.apiVersion) throw new ShopifyCartError('UNKNOWN');
      const parsed = envelopeSchema.safeParse(await response.json());
      if (!parsed.success || parsed.data.extensions.context.country !== context.country || parsed.data.extensions.context.language !== context.language) throw new ShopifyCartError('UNKNOWN');
      const result = parsed.data.data[operation];
      if (!result) throw new ShopifyCartError('UNKNOWN');
      return result;
    } catch { throw new ShopifyCartError('UNKNOWN'); }
    finally { clearTimeout(timer); }
  }
  return { status: 'READY' as const, port: {
    async readVariant(input: Context, rawVariantId: string, signal?: AbortSignal) {
      const context = contextSchema.parse(input);
      const variantId = z.string().regex(/^gid:\/\/shopify\/ProductVariant\/\d+$/).parse(rawVariantId);
      if (signal?.aborted) throw new ShopifyCartError('CANCELLED');
      try { await options.rateLimiter.acquire(signal); } catch { throw new ShopifyCartError(signal?.aborted ? 'CANCELLED' : 'RATE_LIMIT_UNAVAILABLE'); }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetcher(`https://${config.domain}/api/${config.apiVersion}/graphql.json`, {
          method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', 'X-Shopify-Storefront-Access-Token': config.token },
          body: JSON.stringify({ query: `query CartVariant($country: CountryCode!, $language: LanguageCode!, $id: ID!) @inContext(country: $country, language: $language) { localization { country { currency { isoCode } } } node(id: $id) { __typename ... on ProductVariant { id availableForSale requiresComponents quantityAvailable quantityRule { minimum maximum increment } price { amount currencyCode } product { id requiresSellingPlan } } } }`, variables: { ...context, id: variantId } }),
          signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        });
        if (!response.ok || response.headers.get('x-shopify-api-version') !== config.apiVersion) throw new ShopifyCartError('PROVIDER_ERROR');
        const parsed = variantReadSchema.safeParse(await response.json());
        if (!parsed.success || parsed.data.extensions.context.country !== context.country || parsed.data.extensions.context.language !== context.language || parsed.data.data.localization.country.currency.isoCode !== options.expectedCurrency || (parsed.data.data.node && (parsed.data.data.node.id !== variantId || parsed.data.data.node.price.currencyCode !== options.expectedCurrency))) throw new ShopifyCartError('INVALID_RESPONSE');
        return parsed.data.data.node;
      } catch (error) { throw error instanceof ShopifyCartError ? error : new ShopifyCartError(signal?.aborted ? 'CANCELLED' : 'PROVIDER_ERROR'); }
      finally { clearTimeout(timer); }
    },
    async read(input: Context, rawCartId: string, signal?: AbortSignal) {
      const context = contextSchema.parse(input);
      const cartId = cartIdSchema.parse(rawCartId);
      let after: string | null = null;
      let result: z.infer<typeof cartSchema> | null = null;
      const seen = new Set<string>();
      do {
        if (signal?.aborted) throw new ShopifyCartError('CANCELLED');
        try { await options.rateLimiter.acquire(signal); } catch { throw new ShopifyCartError(signal?.aborted ? 'CANCELLED' : 'RATE_LIMIT_UNAVAILABLE'); }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let parsed: z.infer<typeof readSchema>;
        try {
          const response = await fetcher(`https://${config.domain}/api/${config.apiVersion}/graphql.json`, {
            method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', 'X-Shopify-Storefront-Access-Token': config.token },
            body: JSON.stringify({ query: `query Cart($country: CountryCode!, $language: LanguageCode!, $cartId: ID!, $after: String) @inContext(country: $country, language: $language) { localization { country { currency { isoCode } } } cart(id: $cartId) { id checkoutUrl updatedAt totalQuantity buyerIdentity { countryCode } discountCodes { code applicable } cost { subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } } lines(first: 100, after: $after) { nodes { id quantity attributes { key value } cost { totalAmount { amount currencyCode } } merchandise { ... on ProductVariant { id title availableForSale price { amount currencyCode } product { id title handle } } } } pageInfo { hasNextPage endCursor } } } }`, variables: { ...context, cartId, after } }),
            signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
          });
          if (!response.ok || response.headers.get('x-shopify-api-version') !== config.apiVersion) throw new ShopifyCartError('PROVIDER_ERROR');
          const value = readSchema.safeParse(await response.json());
          if (!value.success) throw new ShopifyCartError('INVALID_RESPONSE');
          parsed = value.data;
        } catch (error) { throw error instanceof ShopifyCartError ? error : new ShopifyCartError(signal?.aborted ? 'CANCELLED' : 'PROVIDER_ERROR'); }
        finally { clearTimeout(timer); }
        if (parsed.extensions.context.country !== context.country || parsed.extensions.context.language !== context.language || parsed.data.localization.country.currency.isoCode !== options.expectedCurrency) throw new ShopifyCartError('INVALID_RESPONSE');
        const page = parsed.data.cart;
        if (!page) { if (result) throw new ShopifyCartError('INVALID_RESPONSE'); return null; }
        if (page.id !== cartId || page.buyerIdentity.countryCode !== context.country || page.cost.subtotalAmount.currencyCode !== options.expectedCurrency || page.cost.totalAmount.currencyCode !== options.expectedCurrency || page.lines.nodes.some(line => line.cost.totalAmount.currencyCode !== options.expectedCurrency || line.merchandise.price.currencyCode !== options.expectedCurrency)) throw new ShopifyCartError('INVALID_RESPONSE');
        if (result) {
          if (result.updatedAt !== page.updatedAt) throw new ShopifyCartError('INVALID_RESPONSE');
          result.lines.nodes.push(...page.lines.nodes);
          result.lines.pageInfo = page.lines.pageInfo;
        } else result = page;
        after = page.lines.pageInfo.hasNextPage ? page.lines.pageInfo.endCursor : null;
        if (page.lines.pageInfo.hasNextPage && (!after || seen.has(after) || seen.size >= 99)) throw new ShopifyCartError('INVALID_RESPONSE');
        if (after) seen.add(after);
      } while (after);
      return result;
    },
    create(input: Context, signal?: AbortSignal) {
      const context = contextSchema.parse(input);
      return mutate(context, 'cartCreate', `mutation CartCreate($country: CountryCode!, $language: LanguageCode!, $input: CartInput) @inContext(country: $country, language: $language) { cartCreate(input: $input) { cart { id } userErrors { field message code } warnings { code message target } } }`, { input: { buyerIdentity: { countryCode: context.country } } }, signal);
    },
    add(context: Context, cartId: string, lines: z.infer<typeof addLinesSchema>, signal?: AbortSignal) {
      return mutate(context, 'cartLinesAdd', `mutation CartLinesAdd($country: CountryCode!, $language: LanguageCode!, $cartId: ID!, $lines: [CartLineInput!]!) @inContext(country: $country, language: $language) { cartLinesAdd(cartId: $cartId, lines: $lines) { cart { id } userErrors { field message code } warnings { code message target } } }`, { cartId: cartIdSchema.parse(cartId), lines: addLinesSchema.parse(lines) }, signal);
    },
    update(context: Context, cartId: string, lines: z.infer<typeof updateLinesSchema>, signal?: AbortSignal) {
      return mutate(context, 'cartLinesUpdate', `mutation CartLinesUpdate($country: CountryCode!, $language: LanguageCode!, $cartId: ID!, $lines: [CartLineUpdateInput!]!) @inContext(country: $country, language: $language) { cartLinesUpdate(cartId: $cartId, lines: $lines) { cart { id } userErrors { field message code } warnings { code message target } } }`, { cartId: cartIdSchema.parse(cartId), lines: updateLinesSchema.parse(lines) }, signal);
    },
    remove(context: Context, cartId: string, lineIds: string[], signal?: AbortSignal) {
      return mutate(context, 'cartLinesRemove', `mutation CartLinesRemove($country: CountryCode!, $language: LanguageCode!, $cartId: ID!, $lineIds: [ID!]) @inContext(country: $country, language: $language) { cartLinesRemove(cartId: $cartId, lineIds: $lineIds) { cart { id } userErrors { field message code } warnings { code message target } } }`, { cartId: cartIdSchema.parse(cartId), lineIds: z.array(lineIdSchema).min(1).max(250).parse(lineIds) }, signal);
    },
    updateBuyerIdentity(input: Context, cartId: string, signal?: AbortSignal) {
      const context = contextSchema.parse(input);
      return mutate(context, 'cartBuyerIdentityUpdate', `mutation CartBuyerIdentityUpdate($country: CountryCode!, $language: LanguageCode!, $cartId: ID!, $buyerIdentity: CartBuyerIdentityInput!) @inContext(country: $country, language: $language) { cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: $buyerIdentity) { cart { id } userErrors { field message code } warnings { code message target } } }`, { cartId: cartIdSchema.parse(cartId), buyerIdentity: { countryCode: context.country } }, signal);
    },
  } };
}
