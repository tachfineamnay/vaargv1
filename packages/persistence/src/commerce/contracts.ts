import { z } from 'zod';

export const contextSchema = z.object({ country: z.string().regex(/^[A-Z]{2}$/), language: z.string().regex(/^[A-Z]{2,3}$/) });
export const pageInfoSchema = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }).refine((p) => !p.hasNextPage || !!p.endCursor);
export const imageSchema = z.object({ id: z.string().nullable(), url: z.url().refine((value) => new URL(value).protocol === 'https:'), altText: z.string().nullable() });
const moneySchema = z.object({ amount: z.string().regex(/^\d+(\.\d+)?$/), currencyCode: z.string().regex(/^[A-Z]{3}$/) });
export const variantSchema = z.object({ id: z.string().min(1).max(2048), title: z.string(), availableForSale: z.boolean(), price: moneySchema, selectedOptions: z.array(z.object({ name: z.string(), value: z.string() })), sku: z.string().max(255).nullable().optional(), position: z.number().int().min(0).optional(), compareAtPrice: moneySchema.nullable().optional(), image: imageSchema.nullable().optional(), quantityAvailable: z.number().int().min(0).nullable().optional(), currentlyNotInStock: z.boolean().optional() });
const mediaSourceSchema = z.object({ url: z.url().refine((value) => new URL(value).protocol === 'https:'), mimeType: z.string(), format: z.string() });
const mediaBase = { id: z.string(), mediaContentType: z.enum(['IMAGE', 'VIDEO', 'EXTERNAL_VIDEO', 'MODEL_3D']), alt: z.string().nullable(), previewImage: imageSchema.nullable() };
export const mediaSchema = z.discriminatedUnion('__typename', [
  z.object({ ...mediaBase, __typename: z.literal('MediaImage'), image: imageSchema.nullable() }),
  z.object({ ...mediaBase, __typename: z.literal('ExternalVideo'), originUrl: z.url().refine((value) => new URL(value).protocol === 'https:') }),
  z.object({ ...mediaBase, __typename: z.literal('Video'), sources: z.array(mediaSourceSchema) }),
  z.object({ ...mediaBase, __typename: z.literal('Model3d'), sources: z.array(mediaSourceSchema) }),
]);
const metafieldSchema = z.object({ namespace: z.string(), key: z.string(), type: z.string(), value: z.string() }).nullable();
export const productSchema = z.object({ metafields: z.array(metafieldSchema).optional(), id: z.string().min(1).max(2048), handle: z.string(), title: z.string(), description: z.string(), productType: z.string(), vendor: z.string(), tags: z.array(z.string()), options: z.array(z.object({ id: z.string(), name: z.string(), optionValues: z.array(z.object({ id: z.string(), name: z.string() })) })).optional(), updatedAt: z.iso.datetime(), publishedAt: z.iso.datetime().optional(), availableForSale: z.boolean(), variants: z.object({ nodes: z.array(variantSchema), pageInfo: pageInfoSchema }), images: z.object({ nodes: z.array(imageSchema), pageInfo: pageInfoSchema }), media: z.object({ nodes: z.array(mediaSchema), pageInfo: pageInfoSchema }) });
const productRefSchema = z.object({ id: z.string().min(1).max(2048) });
export const collectionSchema = z.object({ metafields: z.array(metafieldSchema).optional(), id: z.string().min(1).max(2048), handle: z.string(), title: z.string(), description: z.string(), updatedAt: z.iso.datetime(), image: imageSchema.nullable(), products: z.object({ nodes: z.array(productRefSchema), pageInfo: pageInfoSchema }) });

export type CommerceContext = z.infer<typeof contextSchema>;
export type Product = z.infer<typeof productSchema>;
export type Variant = z.infer<typeof variantSchema>;
export type Collection = z.infer<typeof collectionSchema>;
export interface CommercePage<T> { items: T[]; nextCursor: string | null }
export interface CatalogPort {
  products(context: CommerceContext, after: string | null, signal?: AbortSignal): Promise<CommercePage<Product>>;
  collections(context: CommerceContext, after: string | null, signal?: AbortSignal): Promise<CommercePage<Collection>>;
}
export type CommercePort = CatalogPort;

export type CommerceMoney = { amount: string; currencyCode: string };
export type CommerceCartLine = { id: string; quantity: number; attributes: { key: string; value: string }[]; cost: { totalAmount: CommerceMoney }; merchandise: { id: string; title: string; availableForSale: boolean; price: CommerceMoney; product: { id: string; title: string; handle: string } } };
export type CommerceCart = { id: string; checkoutUrl: string; updatedAt: string; totalQuantity: number; buyerIdentity: { countryCode: string | null }; discountCodes: { code: string; applicable: boolean }[]; cost: { subtotalAmount: CommerceMoney; totalAmount: CommerceMoney }; lines: { nodes: CommerceCartLine[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
export type CommerceVariant = { id: string; availableForSale: boolean; requiresComponents: boolean; quantityAvailable: number | null; quantityRule: { minimum: number; maximum: number | null; increment: number }; price: CommerceMoney; product: { id: string; requiresSellingPlan: boolean } };
export type CommerceMutation = { cart: { id: string } | null; userErrors: { field: string[] | null; message: string; code: string | null }[]; warnings: { code: string; message: string; target: string }[] };
export interface CartPort {
  read(context: CommerceContext, cartId: string, signal?: AbortSignal): Promise<CommerceCart | null>;
  readVariant(context: CommerceContext, variantId: string, signal?: AbortSignal): Promise<CommerceVariant | null>;
  create(context: CommerceContext, signal?: AbortSignal): Promise<CommerceMutation>;
  add(context: CommerceContext, cartId: string, lines: { merchandiseId: string; quantity: number; attributes: { key: string; value: string }[] }[], signal?: AbortSignal): Promise<CommerceMutation>;
  update(context: CommerceContext, cartId: string, lines: { id: string; quantity: number }[], signal?: AbortSignal): Promise<CommerceMutation>;
  remove(context: CommerceContext, cartId: string, lineIds: string[], signal?: AbortSignal): Promise<CommerceMutation>;
  updateBuyerIdentity(context: CommerceContext, cartId: string, signal?: AbortSignal): Promise<CommerceMutation>;
}
export interface CheckoutPort {
  read(context: CommerceContext, cartId: string, signal?: AbortSignal): Promise<CommerceCart | null>;
  /** Provider-native checkout URL for an existing cart, when the provider needs a handoff. */
  prepare?(context: CommerceContext, cartId: string, signal?: AbortSignal): Promise<string | null>;
}
