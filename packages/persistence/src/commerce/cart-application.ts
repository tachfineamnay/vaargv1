import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { cartAddRequestSchema, cartViewSchema, type CartAddRequest } from '@vaarg/shared';
import { claimCartOperation, finishCartOperation, readCartReference, startCartOperation } from './cart-operations.js';
import type { createCartReferenceCipher } from './cart-reference.js';
import type { createShopifyCart } from './shopify-cart.js';

const scopeSchema = z.strictObject({ storeId: z.uuid(), sessionId: z.uuid(), country: z.string().regex(/^[A-Z]{2}$/), language: z.string().regex(/^[A-Z]{2,3}$/), currency: z.string().regex(/^[A-Z]{3}$/) });
const keySchema = z.string().regex(/^[A-Za-z0-9:._-]{1,200}$/);
type Scope = z.infer<typeof scopeSchema>;
type Port = Extract<ReturnType<typeof createShopifyCart>, { status: 'READY' }>['port'];
type Cipher = ReturnType<typeof createCartReferenceCipher>;

/** Server-side orchestration; provider references and checkout URLs never enter its shopper DTO. */
export function createCartApplication(dependencies: { pool: Pool; port: Port; cipher: Cipher; lineKey: Buffer }) {
  if (!Buffer.isBuffer(dependencies.lineKey) || dependencies.lineKey.length !== 32) throw new Error('INVALID_CART_KEY');
  const lineKey = createHmac('sha256', dependencies.lineKey).update('vaarg-cart-line-reference-v1').digest();
  async function getCart(rawScope: Scope, signal?: AbortSignal) {
    const scope = scopeSchema.parse(rawScope);
    const current = await readCartReference(dependencies.pool, scope, dependencies.cipher);
    if (!current) return { status: 'EMPTY' as const };
    if (current.pending) return { status: 'UNKNOWN' as const };
    if (!current.reference) return { status: 'EMPTY' as const };
    const cart = await dependencies.port.read({ country: scope.country, language: scope.language }, current.reference, signal);
    if (!cart) return { status: 'EXPIRED' as const };
    const latest = await readCartReference(dependencies.pool, scope, dependencies.cipher);
    if (!latest || latest.pending || latest.version !== current.version || latest.reference !== current.reference) return { status: 'STALE' as const };
    return cartViewSchema.parse({
      status: 'READY' as const,
      version: current.version,
      currency: scope.currency,
      lines: cart.lines.nodes.map(line => ({
        lineRef: createHmac('sha256', lineKey).update(`${scope.storeId}:${current.cartLinkId}:${line.id}`).digest('hex'),
        productId: line.merchandise.product.id,
        variantId: line.merchandise.id,
        title: line.merchandise.product.title,
        variantTitle: line.merchandise.title,
        handle: line.merchandise.product.handle,
        quantity: line.quantity,
        available: line.merchandise.availableForSale,
        unitPrice: line.merchandise.price,
        total: line.cost.totalAmount,
      })),
      subtotal: cart.cost.subtotalAmount,
      total: cart.cost.totalAmount,
      discounts: cart.discountCodes,
      warnings: [],
    });
  }
  async function ensureCart(rawScope: Scope, rawKey: string, signal?: AbortSignal) {
    const scope = scopeSchema.parse(rawScope);
    const key = keySchema.parse(rawKey);
    const claimed = await claimCartOperation(dependencies.pool, scope, { idempotencyKey: key, kind: 'CREATE', payload: {} });
    if (claimed.status === 'CONFLICT') return { status: 'CONFLICT' as const };
    if (claimed.status === 'ALREADY_EXISTS' || claimed.status === 'APPLIED') return getCart(scope, signal);
    if (claimed.status !== 'CLAIMED' || !claimed.operationId) return { status: 'UNKNOWN' as const };
    const owner = randomUUID();
    const execution = await startCartOperation(dependencies.pool, scope, claimed.operationId, owner);
    if (execution.status !== 'EXECUTING' || execution.fence === undefined) return { status: 'UNKNOWN' as const };
    let providerReference: string | undefined;
    try {
      const result = await dependencies.port.create({ country: scope.country, language: scope.language }, signal);
      if (result.cart && result.userErrors.length === 0) providerReference = result.cart.id;
    } catch { /* Once dispatch may have begun, failure is ambiguous. */ }
    const finished = await finishCartOperation(dependencies.pool, scope, claimed.operationId, owner, execution.fence,
      providerReference ? { status: 'APPLIED', providerReference } : { status: 'UNKNOWN' }, dependencies.cipher);
    if (!finished || !providerReference) return { status: 'UNKNOWN' as const };
    return getCart(scope, signal);
  }
  async function add(rawScope: Scope, rawKey: string, rawInput: CartAddRequest, signal?: AbortSignal) {
    const scope = scopeSchema.parse(rawScope);
    const key = keySchema.parse(rawKey);
    const input = cartAddRequestSchema.parse(rawInput);
    const createKey = `init:${createHash('sha256').update(key).digest('hex')}`;
    const initialized = await ensureCart(scope, createKey, signal);
    if (initialized.status !== 'READY') return initialized;
    const claimed = await claimCartOperation(dependencies.pool, scope, { idempotencyKey: key, kind: 'ADD', payload: input });
    if (claimed.status === 'CONFLICT') return cartViewSchema.parse({ status: 'CONFLICT' });
    if (claimed.status === 'APPLIED') {
      const view = await getCart(scope, signal);
      return view.status === 'READY' ? cartViewSchema.parse({ ...view, warnings: claimed.warnings ?? [] }) : view;
    }
    if (claimed.status === 'REJECTED') return cartViewSchema.parse({ status: 'REJECTED' });
    if (claimed.status !== 'CLAIMED' || !claimed.operationId) return cartViewSchema.parse({ status: 'UNKNOWN' });
    const owner = randomUUID();
    const execution = await startCartOperation(dependencies.pool, scope, claimed.operationId, owner);
    if (execution.status !== 'EXECUTING' || execution.fence === undefined) return cartViewSchema.parse({ status: 'UNKNOWN' });
    const operationId = claimed.operationId; const fence = execution.fence;
    const operationSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000);
    const reject = async (status: 'UNAVAILABLE' | 'QUANTITY_INVALID' | 'EXPIRED' | 'REJECTED', currentPrice?: { amount: string; currencyCode: string }) => {
      const completed = await finishCartOperation(dependencies.pool, scope, operationId, owner, fence, { status: 'REJECTED' }, dependencies.cipher);
      if (!completed) return cartViewSchema.parse({ status: 'UNKNOWN' });
      return currentPrice ? cartViewSchema.parse({ status: 'PRICE_CHANGED', currentPrice }) : cartViewSchema.parse({ status });
    };
    let reference: string; let beforeQuantity: number;
    try {
      if (input.expectedPrice.currencyCode !== scope.currency) return reject('UNAVAILABLE');
      const current = await readCartReference(dependencies.pool, scope, dependencies.cipher);
      if (!current?.reference || current.version !== initialized.version) return reject('REJECTED');
      reference = current.reference;
      const context = { country: scope.country, language: scope.language };
      const variant = await dependencies.port.readVariant(context, input.variantId, operationSignal);
      if (!variant || variant.product.id !== input.productId || !variant.availableForSale || variant.requiresComponents || variant.product.requiresSellingPlan) return reject('UNAVAILABLE');
      const normalize = (amount: string) => { const [whole, fraction = ''] = amount.split('.'); return `${whole!.replace(/^0+(?=\d)/, '')}.${fraction.replace(/0+$/, '')}`; };
      if (normalize(variant.price.amount) !== normalize(input.expectedPrice.amount)) return reject('REJECTED', variant.price);
      const baseline = await dependencies.port.read(context, reference, operationSignal);
      if (!baseline) return reject('EXPIRED');
      const matching = baseline.lines.nodes.filter(line => line.merchandise.id === input.variantId);
      if (matching.some(line => line.attributes.length > 0) || matching.length > 1) return reject('UNAVAILABLE');
      beforeQuantity = matching.reduce((sum, line) => sum + line.quantity, 0);
      const target = beforeQuantity + input.quantity;
      const rule = variant.quantityRule;
      if (target < rule.minimum || (rule.maximum !== null && target > rule.maximum) || target % rule.increment !== 0) return reject('QUANTITY_INVALID');
      if (operationSignal.aborted) return reject('REJECTED');
    } catch { return reject('REJECTED'); }
    try {
      const context = { country: scope.country, language: scope.language };
      const result = await dependencies.port.add(context, reference, [{ merchandiseId: input.variantId, quantity: input.quantity, attributes: [] }], operationSignal);
      if (!result.cart || result.cart.id !== reference || result.userErrors.length) throw new Error('AMBIGUOUS_MUTATION');
      const after = await dependencies.port.read(context, reference, operationSignal);
      const matches = after?.lines.nodes.filter(line => line.merchandise.id === input.variantId && line.attributes.length === 0) ?? [];
      const stockWarning = result.warnings.some(warning => ['MERCHANDISE_NOT_ENOUGH_STOCK', 'MERCHANDISE_OUT_OF_STOCK', 'PRODUCT_UNAVAILABLE_IN_BUYER_LOCATION'].includes(warning.code));
      if (!after || matches.length > 1 || (!stockWarning && (matches.length !== 1 || matches[0]!.quantity !== beforeQuantity + input.quantity))) throw new Error('AMBIGUOUS_MUTATION');
      const warnings: Array<'STOCK_CHANGED' | 'PRICE_CHANGED' | 'PROVIDER_WARNING'> = [];
      if (stockWarning) warnings.push('STOCK_CHANGED');
      if (result.warnings.some(warning => !['MERCHANDISE_NOT_ENOUGH_STOCK', 'MERCHANDISE_OUT_OF_STOCK', 'PRODUCT_UNAVAILABLE_IN_BUYER_LOCATION'].includes(warning.code))) warnings.push('PROVIDER_WARNING');
      const normalize = (amount: string) => { const [whole, fraction = ''] = amount.split('.'); return `${whole!.replace(/^0+(?=\d)/, '')}.${fraction.replace(/0+$/, '')}`; };
      if (matches[0] && normalize(matches[0].merchandise.price.amount) !== normalize(input.expectedPrice.amount)) warnings.push('PRICE_CHANGED');
      const finished = await finishCartOperation(dependencies.pool, scope, operationId, owner, fence, { status: 'APPLIED', warnings }, dependencies.cipher);
      if (!finished) return cartViewSchema.parse({ status: 'UNKNOWN' });
      const view = await getCart(scope, signal);
      if (view.status !== 'READY') return view;
      return cartViewSchema.parse({ ...view, warnings });
    } catch {
      await finishCartOperation(dependencies.pool, scope, operationId, owner, fence, { status: 'UNKNOWN' }, dependencies.cipher);
      return cartViewSchema.parse({ status: 'UNKNOWN' });
    }
  }
  return { getCart, ensureCart, add };
}
