import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CartPort, CommerceContext, CommerceMutation } from './contracts.js';
import { createWooStoreCart, makeWooCartReference, parseWooCartReference } from './woo-store-cart.js';
import { readWooCommerceStoreSettings, wooMinorUnitsToDecimal, type WooCommerceCredentials } from './woocommerce.js';

const id = z.string().regex(/^woo:\/\/variant\/[1-9]\d{0,14}$/);
const product = z.object({
  id: z.number().int().positive().safe(), parent: z.number().int().nonnegative().safe(),
  type: z.string(), name: z.string().max(512), slug: z.string(), variation: z.string().default(''),
  is_purchasable: z.boolean(), is_in_stock: z.boolean(), is_password_protected: z.boolean(),
  prices: z.object({ currency_code: z.string().regex(/^[A-Z]{3}$/), currency_minor_unit: z.number().int().min(0).max(12), price: z.string().regex(/^\d{1,64}$/) }),
  add_to_cart: z.object({ minimum: z.number().int().positive(), maximum: z.number().int().nonnegative(), multiple_of: z.number().int().positive() }),
});
const ok = (reference: string): CommerceMutation => ({ cart: { id: reference }, userErrors: [], warnings: [] });

/** Store API cart adapter with native checkout continuity via WordPress bridge. */
export function createWooCartPort(credentials: WooCommerceCredentials, expected: { country: string; language: string; currency: string }, deps: { client?: ReturnType<typeof createWooStoreCart>; readSettings?: typeof readWooCommerceStoreSettings } = {}): CartPort {
  const client = deps.client ?? createWooStoreCart(credentials.website);
  async function market(context: CommerceContext) {
    if (context.country !== expected.country || context.language !== expected.language) throw new Error('WOOCOMMERCE_MARKET_MISMATCH');
    const settings = await (deps.readSettings ?? readWooCommerceStoreSettings)(credentials);
    if (settings.country !== expected.country || settings.currency !== expected.currency) throw new Error('WOOCOMMERCE_MARKET_MISMATCH');
  }
  async function lookup(rawId: string, signal?: AbortSignal) {
    const number = Number(id.parse(rawId).slice('woo://variant/'.length));
    const value = await client.product(number, signal);
    if (!value) return null;
    const variant = product.parse(value);
    if (variant.id !== number || variant.prices.currency_code !== expected.currency || !['simple', 'variation'].includes(variant.type)) return null;
    const parentValue = variant.parent ? await client.product(variant.parent, signal) : value;
    if (!parentValue) return null;
    const parent = product.parse(parentValue);
    if (parent.id !== (variant.parent || number) || !['simple', 'variable'].includes(parent.type) || parent.is_password_protected) return null;
    const price = { amount: wooMinorUnitsToDecimal(variant.prices.price, variant.prices.currency_minor_unit), currencyCode: expected.currency };
    return { variant, parent, price };
  }
  function buildCheckoutUrl(cartToken: string): string {
    const base = credentials.website.replace(/\/\/$/, '');
    return `${base}/checkout?wc-store-api-cart-token=${encodeURIComponent(cartToken)}`;
  }
  return {
    async create(context, signal) {
      await market(context);
      const result = await client.create(signal);
      if (result.cart.totals.currency_code !== expected.currency) throw new Error('WOOCOMMERCE_CURRENCY_MISMATCH');
      return ok(makeWooCartReference(credentials.website, result.token));
    },
    async readVariant(context, variantId, signal) {
      await market(context);
      const item = await lookup(variantId, signal);
      if (!item) return null;
      const { variant, parent, price } = item;
      return { id: variantId, availableForSale: variant.is_purchasable && variant.is_in_stock && !variant.is_password_protected,
        requiresComponents: false, quantityAvailable: null,
        quantityRule: { minimum: variant.add_to_cart.minimum, maximum: variant.add_to_cart.maximum || null, increment: variant.add_to_cart.multiple_of },
        price, product: { id: `woo://product/${parent.id}`, requiresSellingPlan: false } };
    },
    async read(context, reference, signal) {
      await market(context);
      const token = parseWooCartReference(credentials.website, reference);
      const cart = await client.read(token, signal);
      if (cart.totals.currency_code !== expected.currency) throw new Error('WOOCOMMERCE_CURRENCY_MISMATCH');
      const lines = [];
      for (const line of cart.items) {
        const variantId = `woo://variant/${line.id}`;
        const item = await lookup(variantId, signal);
        if (!item) throw new Error('WOOCOMMERCE_PRODUCT_UNAVAILABLE');
        lines.push({ id: line.key, quantity: line.quantity, attributes: [],
          cost: { totalAmount: { amount: wooMinorUnitsToDecimal(line.totals.line_total, line.totals.currency_minor_unit), currencyCode: expected.currency } },
          merchandise: { id: variantId, title: item.variant.variation || item.variant.name,
            availableForSale: item.variant.is_purchasable && item.variant.is_in_stock && !item.variant.is_password_protected,
            price: { amount: wooMinorUnitsToDecimal(line.prices.price, line.prices.currency_minor_unit), currencyCode: expected.currency },
            product: { id: `woo://product/${item.parent.id}`, title: item.parent.name, handle: item.parent.slug } } });
      }
      const totals = cart.totals;
      const updatedAt = createHash('sha256').update(JSON.stringify(cart)).digest('hex');
      return { id: reference, checkoutUrl: buildCheckoutUrl(token), updatedAt, totalQuantity: lines.reduce((n, line) => n + line.quantity, 0), buyerIdentity: { countryCode: expected.country },
        discountCodes: cart.coupons.map(coupon => ({ code: coupon.code, applicable: true })), cost: { subtotalAmount: { amount: wooMinorUnitsToDecimal(totals.total_items, totals.currency_minor_unit), currencyCode: expected.currency }, totalAmount: { amount: wooMinorUnitsToDecimal(totals.total_price, totals.currency_minor_unit), currencyCode: expected.currency } },
        lines: { nodes: lines, pageInfo: { hasNextPage: false, endCursor: null } } };
    },
    async add(context, reference, lines, signal) {
      await market(context);
      if (lines.length !== 1 || lines[0]!.attributes.length) throw new Error('WOOCOMMERCE_UNSUPPORTED_CART_OPERATION');
      const token = parseWooCartReference(credentials.website, reference);
      await client.add(token, Number(id.parse(lines[0]!.merchandiseId).slice('woo://variant/'.length)), lines[0]!.quantity, [], signal);
      return ok(reference);
    },
    async update(context, reference, lines, signal) {
      await market(context);
      if (lines.length !== 1) throw new Error('WOOCOMMERCE_UNSUPPORTED_CART_OPERATION');
      await client.update(parseWooCartReference(credentials.website, reference), lines[0]!.id, lines[0]!.quantity, signal);
      return ok(reference);
    },
    async remove(context, reference, lines, signal) {
      await market(context);
      if (lines.length !== 1) throw new Error('WOOCOMMERCE_UNSUPPORTED_CART_OPERATION');
      await client.remove(parseWooCartReference(credentials.website, reference), lines[0]!, signal);
      return ok(reference);
    },
    async updateBuyerIdentity(context, reference, signal) {
      await market(context);
      const token = parseWooCartReference(credentials.website, reference);
      const cart = await client.read(token, signal);
      if (cart.totals.currency_code !== expected.currency) throw new Error('WOOCOMMERCE_CURRENCY_MISMATCH');
      return ok(reference);
    },
  };
}