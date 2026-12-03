import { z } from 'zod';
import { collectionSchema, productSchema, type CatalogPort, type CommerceContext, type Product } from './contracts.js';
import { readWooCommercePage, readWooCommerceStoreSettings, type WooCommerceCredentials, type WooCommerceReadResource } from './woocommerce.js';

const id = z.number().int().positive().safe();
const money = z.string().regex(/^\d{1,14}(?:\.\d{1,64})?$/);
const image = z.object({ id: id.optional(), src: z.string(), alt: z.string().default('') });
const item = z.object({
  id, name: z.string(), slug: z.string().min(1), type: z.string(), status: z.string(),
  catalog_visibility: z.string(), description: z.string(), date_modified_gmt: z.string(),
  date_created_gmt: z.string().nullable().optional(), price: z.string(), regular_price: z.string().default(''),
  on_sale: z.boolean().default(false), purchasable: z.boolean(), stock_status: z.string(),
  stock_quantity: z.number().int().nullable().default(null), sku: z.string().default(''),
  images: z.array(image).default([]), tags: z.array(z.object({ name: z.string() })).default([]),
  attributes: z.array(z.object({ id: z.number().int(), name: z.string(), options: z.array(z.string()).default([]) })).default([]),
});
const variation = z.object({
  id, status: z.string().default('publish'), price: z.string(), regular_price: z.string().default(''),
  on_sale: z.boolean().default(false), purchasable: z.boolean(), stock_status: z.string(),
  stock_quantity: z.number().int().nullable().default(null), sku: z.string().default(''),
  image: image.nullable().default(null), attributes: z.array(z.object({ name: z.string(), option: z.string() })).default([]),
});
const category = z.object({ id, name: z.string(), slug: z.string().min(1), description: z.string(), image: image.nullable().default(null) });
const completePage = { hasNextPage: false, endCursor: null };
const productId = (n: number) => `woo://product/${n}`;
const variantId = (n: number) => `woo://variant/${n}`;
const asText = (value: string) => value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
function asDate(value: string): string {
  const date = new Date(value.endsWith('Z') ? value : `${value}Z`);
  if (!Number.isFinite(date.getTime())) throw new Error('WOOCOMMERCE_INVALID_DATE');
  return date.toISOString();
}
function asImage(raw: z.infer<typeof image> | null) {
  if (!raw) return null;
  try {
    const url = new URL(raw.src);
    if (url.protocol !== 'https:') return null;
    return { id: raw.id ? `woo://image/${raw.id}` : null, url: url.href, altText: raw.alt || null };
  } catch { return null; }
}
function pageNumber(cursor: string | null): number {
  if (cursor === null) return 1;
  if (!/^[1-9]\d{0,5}$/.test(cursor)) throw new Error('INVALID_CURSOR');
  return Number(cursor);
}
type Reader = (credentials: WooCommerceCredentials, resource: WooCommerceReadResource, page?: number, perPage?: number, options?: { category?: number; status?: 'publish'; signal?: AbortSignal }) => Promise<{ items: unknown[]; totalPages: number }>;

/** WooCommerce exposes a single base currency; market-specific pricing requires a provider extension. */
export function createWooCommerceCatalog(credentials: WooCommerceCredentials, expected: { country: string; language: string; currency: string }, deps: { readPage?: Reader; readSettings?: typeof readWooCommerceStoreSettings } = {}): CatalogPort {
  const readPage = deps.readPage ?? readWooCommercePage;
  const readSettings = deps.readSettings ?? readWooCommerceStoreSettings;
  const validateContext = async (context: CommerceContext) => {
    if (context.country !== expected.country || context.language !== expected.language) throw new Error('WOOCOMMERCE_MARKET_MISMATCH');
    const settings = await readSettings(credentials);
    if (settings.currency !== expected.currency) throw new Error('WOOCOMMERCE_CURRENCY_MISMATCH');
    if (settings.country !== expected.country) throw new Error('WOOCOMMERCE_COUNTRY_MISMATCH');
  };
  const allPages = async (resource: WooCommerceReadResource, signal?: AbortSignal, options: { category?: number; status?: 'publish' } = {}) => {
    const result: unknown[] = [];
    for (let page = 1; page <= 100; page++) {
      const response = await readPage(credentials, resource, page, 100, { ...options, ...(signal ? { signal } : {}) });
      result.push(...response.items);
      if (response.totalPages <= page) return result;
    }
    throw new Error('WOOCOMMERCE_PAGE_LIMIT_EXCEEDED');
  };
  return {
    async products(context, after, signal) {
      await validateContext(context);
      const page = pageNumber(after);
      const response = await readPage(credentials, 'products', page, 50, { status: 'publish', ...(signal ? { signal } : {}) });
      const items: Product[] = [];
      for (const raw of response.items) {
        const p = item.parse(raw);
        if (p.status !== 'publish' || p.catalog_visibility === 'hidden' || !['simple', 'variable'].includes(p.type)) continue;
        const values = p.type === 'variable' ? (await allPages(`products/${p.id}/variations`, signal)).map(v => variation.parse(v)) : [];
        const variants = (p.type === 'variable' ? values : [{
          id: p.id, status: p.status, price: p.price, regular_price: p.regular_price, on_sale: p.on_sale,
          purchasable: p.purchasable, stock_status: p.stock_status, stock_quantity: p.stock_quantity,
          sku: p.sku, image: p.images[0] ?? null, attributes: [],
        }]).filter(v => v.status === 'publish' && money.safeParse(v.price).success).map((v, position) => ({
          id: variantId(v.id), title: v.attributes.map(a => a.option).filter(Boolean).join(' / ') || p.name,
          availableForSale: p.purchasable && v.purchasable && v.stock_status !== 'outofstock',
          price: { amount: v.price, currencyCode: expected.currency },
          selectedOptions: v.attributes.filter(a => a.option).map(a => ({ name: a.name, value: a.option })),
          sku: v.sku || null, position, quantityAvailable: v.stock_quantity === null ? null : Math.max(0, v.stock_quantity),
          currentlyNotInStock: v.stock_status !== 'instock',
          compareAtPrice: v.on_sale && money.safeParse(v.regular_price).success ? { amount: v.regular_price, currencyCode: expected.currency } : null,
          image: asImage(v.image),
        }));
        const images = p.images.map(asImage).filter((v): v is NonNullable<typeof v> => v !== null);
        items.push(productSchema.parse({
          id: productId(p.id), handle: p.slug, title: p.name, description: asText(p.description),
          productType: p.type, vendor: '', tags: p.tags.map(t => t.name),
          options: p.attributes.map((a, index) => ({ id: `woo://attribute/${p.id}/${a.id || index}`, name: a.name, optionValues: a.options.map((name, i) => ({ id: `woo://option/${p.id}/${index}/${i}`, name })) })),
          updatedAt: asDate(p.date_modified_gmt), ...(p.date_created_gmt ? { publishedAt: asDate(p.date_created_gmt) } : {}),
          availableForSale: variants.some(v => v.availableForSale), variants: { nodes: variants, pageInfo: completePage },
          images: { nodes: images, pageInfo: completePage },
          media: { nodes: images.map((img, i) => ({ id: img.id ?? `woo://image/${p.id}/${i}`, __typename: 'MediaImage', mediaContentType: 'IMAGE', alt: img.altText, previewImage: img, image: img })), pageInfo: completePage },
        }));
      }
      return { items, nextCursor: page < response.totalPages ? String(page + 1) : null };
    },
    async collections(context, after, signal) {
      await validateContext(context);
      const page = pageNumber(after);
      const response = await readPage(credentials, 'products/categories', page, 50, signal ? { signal } : {});
      const items = [];
      for (const raw of response.items) {
        const c = category.parse(raw);
        const products = await allPages('products', signal, { category: c.id, status: 'publish' });
        const members = products.map(p => item.parse(p)).filter(p => p.status === 'publish' && p.catalog_visibility !== 'hidden');
        items.push(collectionSchema.parse({
          id: `woo://collection/${c.id}`, handle: c.slug, title: c.name, description: asText(c.description),
          updatedAt: '1970-01-01T00:00:00.000Z', image: asImage(c.image),
          products: { nodes: members.map(p => ({ id: productId(p.id) })), pageInfo: completePage },
        }));
      }
      return { items, nextCursor: page < response.totalPages ? String(page + 1) : null };
    },
  };
}
