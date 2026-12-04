import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  configurationRequestSchema,
  confirmedConfigurationSchema,
  configurationOptionsRequestSchema,
  configurationOptionsSchema,
  type ConfigurationRequest,
  type MerchantConfiguration,
  cartAddRequestSchema,
  cartChangeRequestSchema,
  checkoutRequestSchema,
  cartViewSchema,
  type CartAddRequest,
  type CartChangeRequest,
  type CheckoutRequest,
} from '@vaarg/shared';
import {
  claimCartOperation,
  finishCartOperation,
  readCartReference as loadCartReference,
  startCartOperation,
  recordCartEffect,
  reconcileCartOperation,
  cartRecoveryOperation,
  abandonUnknownCartCreation,
} from './cart-operations.js';
import type { createCartReferenceCipher } from './cart-reference.js';
import { scopedStoreTransaction } from './scope.js';
import { cartEffectDigest, normalizeCartAmount, validateCheckoutUrl } from './cart-effect.js';
import { configurationEngine, ruleDefinition } from './merchant-configuration.js';
import type { CartPort, CheckoutPort } from './contracts.js';

const scopeSchema = z.strictObject({
  storeId: z.uuid(),
  sessionId: z.uuid(),
  country: z.string().regex(/^[A-Z]{2}$/),
  language: z.string().regex(/^[A-Z]{2,3}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const keySchema = z.string().regex(/^[A-Za-z0-9:._-]{1,200}$/);
type Scope = z.infer<typeof scopeSchema>;
type Port = CartPort;
type Cipher = ReturnType<typeof createCartReferenceCipher>;

/** Server-side orchestration; provider references and checkout URLs never enter its shopper DTO. */
export function createCartApplication(dependencies: {
  pool: Pool;
  port: Port;
  /** Provider-native checkout handoff (WooCommerce); Shopify uses the cart checkout URL. */
  checkout?: CheckoutPort | undefined;
  provider?: 'shopify' | 'woocommerce' | 'wordpress';
  cipher: Cipher;
  lineKey: Buffer;
  checkoutHosts?: readonly string[];
  merchantConfiguration?: MerchantConfiguration | undefined;
}) {
  if (!Buffer.isBuffer(dependencies.lineKey) || dependencies.lineKey.length !== 32)
    throw new Error('INVALID_CART_KEY');
  const lineKey = createHmac('sha256', dependencies.lineKey)
    .update('vaarg-cart-line-reference-v1')
    .digest();
  const configuration = configurationEngine(
    dependencies.merchantConfiguration,
    dependencies.lineKey,
  );
  function belongsToProvider(reference: string) {
    return dependencies.provider === 'woocommerce' ? reference.startsWith('woo://cart/') : reference.startsWith('gid://shopify/Cart/');
  }
  async function readCartReference(pool: Pool, scope: Scope, cipher: Cipher) {
    const current = await loadCartReference(pool, scope, cipher);
    // Preserve an existing provider's cart and block operations after a switch.
    return current?.reference && !belongsToProvider(current.reference)
      ? { ...current, reference: null, pending: true }
      : current;
  }
  async function getCart(rawScope: Scope, signal?: AbortSignal) {
    const scope = scopeSchema.parse(rawScope);
    const current = await readCartReference(dependencies.pool, scope, dependencies.cipher);
    if (!current) return { status: 'EMPTY' as const };
    if (current.pending) return { status: 'UNKNOWN' as const };
    if (!current.reference) return { status: 'EMPTY' as const };
    const cart = await dependencies.port.read(
      { country: scope.country, language: scope.language },
      current.reference,
      signal,
    );
    if (!cart) return { status: 'EXPIRED' as const };
    const latest = await readCartReference(dependencies.pool, scope, dependencies.cipher);
    if (
      !latest ||
      latest.pending ||
      latest.version !== current.version ||
      latest.reference !== current.reference
    )
      return { status: 'STALE' as const };
    const configurations = configuration.inspect(
      { ...scope, cartLinkId: current.cartLinkId },
      cart.lines.nodes,
    );
    return cartViewSchema.parse({
      status: 'READY' as const,
      version: current.version,
      currency: scope.currency,
      lines: cart.lines.nodes.map((line) => ({
        lineRef: createHmac('sha256', lineKey)
          .update(`${scope.storeId}:${current.cartLinkId}:${line.id}`)
          .digest('hex'),
        productId: line.merchandise.product.id,
        variantId: line.merchandise.id,
        title: line.merchandise.product.title,
        variantTitle: line.merchandise.title,
        handle: line.merchandise.product.handle,
        quantity: line.quantity,
        available: line.merchandise.availableForSale,
        unitPrice: line.merchandise.price,
        total: line.cost.totalAmount,
        ...(configurations.has(line.id) ? { configuration: configurations.get(line.id) } : {}),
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
    const claimed = await claimCartOperation(dependencies.pool, scope, {
      idempotencyKey: key,
      kind: 'CREATE',
      payload: {},
    });
    if (claimed.status === 'CONFLICT' || claimed.status === 'REJECTED')
      return { status: claimed.status };
    if (claimed.status === 'ALREADY_EXISTS' || claimed.status === 'APPLIED')
      return getCart(scope, signal);
    if ((claimed.status !== 'CLAIMED' && claimed.status !== 'PENDING') || !claimed.operationId)
      return { status: 'UNKNOWN' as const };
    const owner = randomUUID();
    const execution = await startCartOperation(
      dependencies.pool,
      scope,
      claimed.operationId,
      owner,
    );
    if (execution.status !== 'EXECUTING' || execution.fence === undefined)
      return { status: 'UNKNOWN' as const };
    let providerReference: string | undefined;
    try {
      const result = await dependencies.port.create(
        { country: scope.country, language: scope.language },
        signal,
      );
      if (result.cart && result.userErrors.length === 0 && belongsToProvider(result.cart.id)) providerReference = result.cart.id;
    } catch {
      /* Once dispatch may have begun, failure is ambiguous. */
    }
    const finished = await finishCartOperation(
      dependencies.pool,
      scope,
      claimed.operationId,
      owner,
      execution.fence,
      providerReference ? { status: 'APPLIED', providerReference } : { status: 'UNKNOWN' },
      dependencies.cipher,
    );
    if (!finished || !providerReference) return { status: 'UNKNOWN' as const };
    return getCart(scope, signal);
  }
  async function refresh(rawScope: Scope, signal?: AbortSignal) {
    const scope = scopeSchema.parse(rawScope);
    const operationId = await cartRecoveryOperation(dependencies.pool, scope);
    const current = await readCartReference(dependencies.pool, scope, dependencies.cipher);
    if (operationId && current?.reference) {
      const observed = await dependencies.port.read(
        { country: scope.country, language: scope.language },
        current.reference,
        signal,
      );
      if (observed)
        await reconcileCartOperation(
          dependencies.pool,
          scope,
          operationId,
          cartEffectDigest(
            lineKey,
            { ...scope, cartLinkId: current.cartLinkId, version: current.version },
            observed.lines.nodes,
          ),
        );
    }
    return getCart(scope, signal);
  }
  async function add(scope: Scope, key: string, input: CartAddRequest, signal?: AbortSignal) {
    return mutate(scope, key, { action: 'ADD', ...cartAddRequestSchema.parse(input) }, signal);
  }
  async function change(scope: Scope, key: string, input: CartChangeRequest, signal?: AbortSignal) {
    return mutate(scope, key, cartChangeRequestSchema.parse(input), signal);
  }
  async function configure(scope: Scope, key: string, raw: unknown, signal?: AbortSignal) {
    const input = confirmedConfigurationSchema.parse(raw);
    return mutate(scope, key, { action: 'CONFIGURE', ...input.configuration }, signal);
  }
  async function configurationOptions(rawScope: Scope, raw: unknown, signal?: AbortSignal) {
    const scope = scopeSchema.parse(rawScope);
    const input = configurationOptionsRequestSchema.parse(raw);
    await readCartReference(dependencies.pool, scope, dependencies.cipher); // active, market-bound session even before cart creation
    const context = { country: scope.country, language: scope.language };
    const base = await dependencies.port.readVariant(context, input.variantId, signal);
    if (
      !base ||
      base.price.currencyCode !== scope.currency ||
      base.product.id !== input.productId ||
      !base.availableForSale ||
      base.requiresComponents ||
      base.product.requiresSellingPlan
    )
      return configurationOptionsSchema.parse({ rules: [] });
    const rules = [];
    for (const rule of configuration
      .rules(scope)
      .filter((r) =>
        r.eligible.some(
          (e) => e.productId === input.productId && e.variantIds.includes(input.variantId),
        ),
      )) {
      const slots = [];
      for (const slot of rule.slots) {
        const choices = [];
        for (const choice of slot.choices) {
          const variant = await dependencies.port.readVariant(context, choice.variantId, signal);
          if (
            variant &&
            variant.product.id === choice.productId &&
            variant.availableForSale &&
            !variant.requiresComponents &&
            !variant.product.requiresSellingPlan &&
            variant.price.currencyCode === scope.currency &&
            normalizeCartAmount(variant.price.amount) ===
              normalizeCartAmount(choice.price.amount) &&
            (variant.quantityAvailable === null || variant.quantityAvailable >= choice.units)
          )
            choices.push(choice);
        }
        slots.push({ ...slot, choices });
      }
      if (slots.some((s) => s.required && !s.choices.length)) continue;
      const { verification, ...publicRule } = rule;
      if (verification.state === 'VERIFIED')
        rules.push({
          ...publicRule,
          definition: ruleDefinition(rule),
          slots: slots.filter((s) => s.choices.length),
          verification: { state: 'VERIFIED' as const, expiresAt: verification.expiresAt },
        });
    }
    return configurationOptionsSchema.parse({
      base: { productId: input.productId, variantId: input.variantId, price: base.price },
      rules,
    });
  }
  async function mutate(
    rawScope: Scope,
    rawKey: string,
    input:
      | ({ action: 'ADD' } & CartAddRequest)
      | ({ action: 'CONFIGURE' } & ConfigurationRequest)
      | CartChangeRequest,
    signal?: AbortSignal,
  ) {
    const scope = scopeSchema.parse(rawScope);
    const key = keySchema.parse(rawKey);
    let current = await readCartReference(dependencies.pool, scope, dependencies.cipher);
    if (!current?.reference && input.action === 'ADD') {
      const initialized = await ensureCart(
        scope,
        `init:${createHash('sha256').update(key).digest('hex')}`,
        signal,
      );
      if (initialized.status !== 'READY') return initialized;
      current = await readCartReference(dependencies.pool, scope, dependencies.cipher);
    }
    if (!current?.reference)
      return cartViewSchema.parse({ status: current?.pending ? 'UNKNOWN' : 'EMPTY' });
    const claimed = await claimCartOperation(dependencies.pool, scope, {
      idempotencyKey: key,
      kind: input.action === 'CONFIGURE' ? 'ADD' : input.action,
      payload: input,
    });
    if (claimed.status === 'APPLIED') {
      const view = await getCart(scope, signal);
      return view.status === 'READY'
        ? cartViewSchema.parse({ ...view, warnings: claimed.warnings ?? [] })
        : view;
    }
    if (claimed.status === 'CONFLICT' || claimed.status === 'REJECTED')
      return cartViewSchema.parse({ status: claimed.status });
    if ((claimed.status !== 'CLAIMED' && claimed.status !== 'PENDING') || !claimed.operationId)
      return cartViewSchema.parse({ status: 'UNKNOWN' });
    const owner = randomUUID();
    const operationId = claimed.operationId;
    const execution = await startCartOperation(dependencies.pool, scope, operationId, owner);
    if (execution.status !== 'EXECUTING' || execution.fence === undefined)
      return cartViewSchema.parse({ status: 'UNKNOWN' });
    const fence = execution.fence;
    const reject = async (
      status: 'UNAVAILABLE' | 'QUANTITY_INVALID' | 'EXPIRED' | 'REJECTED' | 'STALE',
      currentPrice?: { amount: string; currencyCode: string },
    ) => {
      const finished = await finishCartOperation(
        dependencies.pool,
        scope,
        operationId,
        owner,
        fence,
        { status: 'REJECTED' },
        dependencies.cipher,
      );
      return !finished
        ? cartViewSchema.parse({ status: 'UNKNOWN' })
        : currentPrice
          ? cartViewSchema.parse({ status: 'PRICE_CHANGED', currentPrice })
          : cartViewSchema.parse({ status });
    };
    const operationSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(20000)])
      : AbortSignal.timeout(20000);
    const context = { country: scope.country, language: scope.language };
    const reference = current.reference;
    let dispatch: () => ReturnType<Port['add']>;
    let expected: string;
    let strictEffect = input.action === 'CONFIGURE';
    try {
      // Re-read after owning the lease: a version observed before claim is not authority.
      const owned = await readCartReference(dependencies.pool, scope, dependencies.cipher);
      if (
        !owned?.reference ||
        owned.version !== current.version ||
        owned.reference !== reference ||
        ('expectedVersion' in input && input.expectedVersion !== owned.version)
      )
        return reject('STALE');
      const before = await dependencies.port.read(context, reference, operationSignal);
      if (!before) return reject('EXPIRED');
      const target = structuredClone(before.lines.nodes);
      const line =
        'lineRef' in input
          ? before.lines.nodes.find(
              (item) =>
                createHmac('sha256', lineKey)
                  .update(`${scope.storeId}:${current!.cartLinkId}:${item.id}`)
                  .digest('hex') === input.lineRef,
            )
          : undefined;
      if ('lineRef' in input && !line) return reject('STALE');
      const configBinding = { ...scope, cartLinkId: owned.cartLinkId };
      const inspected = configuration.inspect(configBinding, before.lines.nodes);
      if (
        (input.action === 'ADD' || input.action === 'UPDATE' || input.action === 'CONFIGURE') &&
        [...inspected.values()].some((c) => !c.valid)
      )
        return reject('UNAVAILABLE');
      if (input.action === 'CONFIGURE') {
        const { action: _action, ...rawConfiguration } = input;
        const plan = configuration.plan(
          configBinding,
          configurationRequestSchema.parse(rawConfiguration),
          key,
        );
        // Validate aggregate quantities across existing and selected lines; no
        // external atomicity is inferred for this single multi-line request.
        for (const part of plan) {
          const variant = await dependencies.port.readVariant(
            context,
            part.merchandiseId,
            operationSignal,
          );
          const quantity =
            before.lines.nodes
              .filter((l) => l.merchandise.id === part.merchandiseId)
              .reduce((sum, l) => sum + l.quantity, 0) +
            plan
              .filter((p) => p.merchandiseId === part.merchandiseId)
              .reduce((sum, p) => sum + p.quantity, 0);
          if (
            !variant ||
            variant.product.id !== part.productId ||
            !variant.availableForSale ||
            variant.requiresComponents ||
            variant.product.requiresSellingPlan ||
            variant.price.currencyCode !== scope.currency ||
            part.price.currencyCode !== scope.currency
          )
            return reject('UNAVAILABLE');
          if (normalizeCartAmount(variant.price.amount) !== normalizeCartAmount(part.price.amount))
            return reject('REJECTED', variant.price);
          const r = variant.quantityRule;
          if (
            part.quantity > 999 ||
            part.quantity < r.minimum ||
            part.quantity % r.increment ||
            (r.maximum !== null && quantity > r.maximum) ||
            (variant.quantityAvailable !== null && quantity > variant.quantityAvailable)
          )
            return reject('QUANTITY_INVALID');
          target.push({
            id: '',
            quantity: part.quantity,
            attributes: part.attributes,
            cost: { totalAmount: variant.price },
            merchandise: {
              id: part.merchandiseId,
              title: '',
              availableForSale: true,
              price: variant.price,
              product: { id: part.productId, title: '', handle: 'configuration' },
            },
          });
        }
        dispatch = () =>
          dependencies.port.add(
            context,
            reference,
            plan.map((p) => ({
              merchandiseId: p.merchandiseId,
              quantity: p.quantity,
              attributes: p.attributes,
            })),
            operationSignal,
          );
      } else if (input.action === 'UPDATE' && line!.attributes.length) {
        strictEffect = true;
        const info = inspected.get(line!.id);
        if (!info?.valid || info.role !== 'base') return reject('UNAVAILABLE');
        if (input.quantity > 99) return reject('QUANTITY_INVALID');
        const members = configuration.group(configBinding, before.lines.nodes, line!);
        const updates: Array<{ id: string; quantity: number }> = [];
        for (const member of members) {
          const variant = await dependencies.port.readVariant(
            context,
            member.merchandise.id,
            operationSignal,
          );
          const quantity = (input.quantity * member.quantity) / line!.quantity;
          const aggregate =
            before.lines.nodes
              .filter(
                (l) =>
                  l.merchandise.id === member.merchandise.id && !members.some((m) => m.id === l.id),
              )
              .reduce((n, l) => n + l.quantity, 0) +
            members
              .filter((m) => m.merchandise.id === member.merchandise.id)
              .reduce((n, m) => n + (input.quantity * m.quantity) / line!.quantity, 0);
          if (
            !variant ||
            !variant.availableForSale ||
            variant.requiresComponents ||
            variant.product.requiresSellingPlan ||
            variant.price.currencyCode !== scope.currency ||
            variant.product.id !== member.merchandise.product.id
          )
            return reject('UNAVAILABLE');
          if (
            normalizeCartAmount(variant.price.amount) !==
              normalizeCartAmount(member.merchandise.price.amount) ||
            (member.id === line!.id &&
              (input.expectedPrice.currencyCode !== scope.currency ||
                normalizeCartAmount(input.expectedPrice.amount) !==
                  normalizeCartAmount(variant.price.amount)))
          )
            return reject('REJECTED', variant.price);
          const r = variant.quantityRule;
          if (
            !Number.isInteger(quantity) ||
            quantity > 999 ||
            quantity < r.minimum ||
            quantity % r.increment ||
            (r.maximum !== null && aggregate > r.maximum) ||
            (variant.quantityAvailable !== null && aggregate > variant.quantityAvailable)
          )
            return reject('QUANTITY_INVALID');
          target.find((l) => l.id === member.id)!.quantity = quantity;
          updates.push({ id: member.id, quantity });
        }
        dispatch = () => dependencies.port.update(context, reference, updates, operationSignal);
      } else if (input.action === 'ADD' || input.action === 'UPDATE') {
        const variantId = input.action === 'ADD' ? input.variantId : line!.merchandise.id;
        const productId = input.action === 'ADD' ? input.productId : line!.merchandise.product.id;
        const variant = await dependencies.port.readVariant(context, variantId, operationSignal);
        if (
          !variant ||
          variant.product.id !== productId ||
          !variant.availableForSale ||
          variant.requiresComponents ||
          variant.product.requiresSellingPlan ||
          variant.price.currencyCode !== scope.currency ||
          input.expectedPrice.currencyCode !== scope.currency
        )
          return reject('UNAVAILABLE');
        if (
          normalizeCartAmount(variant.price.amount) !==
          normalizeCartAmount(input.expectedPrice.amount)
        )
          return reject('REJECTED', variant.price);
        const matches = target.filter((item) => item.merchandise.id === variantId);
        if (matches.length > 1 || matches.some((item) => item.attributes.length))
          return reject('UNAVAILABLE');
        const quantity =
          input.action === 'ADD' ? (matches[0]?.quantity ?? 0) + input.quantity : input.quantity;
        const rule = variant.quantityRule;
        if (
          quantity < rule.minimum ||
          (rule.maximum !== null && quantity > rule.maximum) ||
          quantity % rule.increment !== 0 ||
          (variant.quantityAvailable !== null && quantity > variant.quantityAvailable)
        )
          return reject('QUANTITY_INVALID');
        if (matches[0]) {
          matches[0].quantity = quantity;
          matches[0].merchandise.price = variant.price;
        } else
          target.push({
            id: '',
            quantity,
            attributes: [],
            cost: { totalAmount: variant.price },
            merchandise: {
              id: variantId,
              title: '',
              availableForSale: true,
              price: variant.price,
              product: { id: productId, title: '', handle: 'placeholder' },
            },
          });
        dispatch =
          input.action === 'ADD'
            ? () =>
                dependencies.port.add(
                  context,
                  reference,
                  [{ merchandiseId: variantId, quantity: input.quantity, attributes: [] }],
                  operationSignal,
                )
            : () =>
                dependencies.port.update(
                  context,
                  reference,
                  [{ id: line!.id, quantity: input.quantity }],
                  operationSignal,
                );
      } else {
        const ids =
          input.action === 'CLEAR'
            ? before.lines.nodes.map((item) => item.id)
            : configuration.group(configBinding, before.lines.nodes, line!).map((l) => l.id);
        if (ids.length > 250 || (dependencies.provider === 'woocommerce' && ids.length > 1)) return reject('UNAVAILABLE'); // no false multi-request atomicity
        for (let i = target.length - 1; i >= 0; i--)
          if (ids.includes(target[i]!.id)) target.splice(i, 1);
        dispatch = () => dependencies.port.remove(context, reference, ids, operationSignal);
      }
      const binding = { ...scope, cartLinkId: owned.cartLinkId, version: owned.version };
      const baseline = cartEffectDigest(lineKey, binding, before.lines.nodes);
      expected = cartEffectDigest(lineKey, binding, target);
      if (expected === baseline) {
        await reject('REJECTED');
        return getCart(scope, signal);
      }
      if (
        !(await recordCartEffect(
          dependencies.pool,
          scope,
          operationId,
          owner,
          fence,
          baseline,
          expected,
        ))
      )
        return cartViewSchema.parse({ status: 'UNKNOWN' });
      if (operationSignal.aborted) return reject('REJECTED');
      // Network verification may have crossed a rule's expiry. Fail before dispatch.
      if (input.action === 'CONFIGURE') {
        const { action: _action, ...request } = input;
        configuration.plan(configBinding, request, key);
      }
      if (
        (input.action === 'ADD' || input.action === 'UPDATE' || input.action === 'CONFIGURE') &&
        [...configuration.inspect(configBinding, before.lines.nodes).values()].some((c) => !c.valid)
      )
        return reject('UNAVAILABLE');
    } catch {
      return reject('REJECTED');
    }
    try {
      const result = await dispatch();
      if (!result.cart || result.cart.id !== reference || result.userErrors.length)
        throw new Error('AMBIGUOUS_MUTATION');
      const after = await dependencies.port.read(context, reference, operationSignal);
      if (!after) throw new Error('AMBIGUOUS_MUTATION');
      const stock = result.warnings.some((w) =>
        [
          'MERCHANDISE_NOT_ENOUGH_STOCK',
          'MERCHANDISE_OUT_OF_STOCK',
          'PRODUCT_UNAVAILABLE_IN_BUYER_LOCATION',
        ].includes(w.code),
      );
      // A provider-confirmed stock adjustment is visible with a warning; ambiguous read-back
      // never uses this exception and must match the exact pre-dispatch vector.
      if (
        (!stock || strictEffect || input.action === 'REMOVE' || input.action === 'CLEAR') &&
        cartEffectDigest(
          lineKey,
          { ...scope, cartLinkId: current.cartLinkId, version: current.version },
          after.lines.nodes,
        ) !== expected
      )
        throw new Error('AMBIGUOUS_MUTATION');
      const warnings: Array<'STOCK_CHANGED' | 'PROVIDER_WARNING'> = stock
        ? ['STOCK_CHANGED']
        : result.warnings.length
          ? ['PROVIDER_WARNING']
          : [];
      if (
        !(await finishCartOperation(
          dependencies.pool,
          scope,
          operationId,
          owner,
          fence,
          { status: 'APPLIED', warnings },
          dependencies.cipher,
        ))
      )
        return cartViewSchema.parse({ status: 'UNKNOWN' });
      const view = await getCart(scope, signal);
      return view.status === 'READY' ? cartViewSchema.parse({ ...view, warnings }) : view;
    } catch {
      await finishCartOperation(
        dependencies.pool,
        scope,
        operationId,
        owner,
        fence,
        { status: 'UNKNOWN' },
        dependencies.cipher,
      );
      return cartViewSchema.parse({ status: 'UNKNOWN' });
    }
  }
  async function prepareCheckout(rawScope: Scope, rawInput: CheckoutRequest, signal?: AbortSignal) {
    const scope = scopeSchema.parse(rawScope);
    const input = checkoutRequestSchema.parse(rawInput);
    if (!dependencies.checkoutHosts?.length) return { status: 'NOT_CONFIGURED' as const };
    const current = await readCartReference(dependencies.pool, scope, dependencies.cipher);
    if (current?.pending) return { status: 'UNKNOWN' as const };
    if (!current?.reference) return { status: 'EMPTY' as const };
    if (current.version !== input.expectedVersion) return { status: 'STALE' as const };
    const cart = await dependencies.port.read(
      { country: scope.country, language: scope.language },
      current.reference,
      signal,
    );
    if (!cart?.lines.nodes.length) return { status: 'EMPTY' as const };
    if (cart.lines.nodes.length > 250) return { status: 'CHECKOUT_UNAVAILABLE' as const };
    const inspected = configuration.inspect(
      { ...scope, cartLinkId: current.cartLinkId },
      cart.lines.nodes,
    );
    if ([...inspected.values()].some((c) => !c.valid))
      return { status: 'CHECKOUT_UNAVAILABLE' as const };
    for (const line of cart.lines.nodes) {
      const variant = await dependencies.port.readVariant(
        { country: scope.country, language: scope.language },
        line.merchandise.id,
        signal,
      );
      if (
        !variant ||
        variant.product.id !== line.merchandise.product.id ||
        !variant.availableForSale ||
        variant.requiresComponents ||
        variant.product.requiresSellingPlan ||
        (line.attributes.length > 0 && !inspected.get(line.id)?.valid)
      )
        return { status: 'STOCK_CHANGED' as const };
      const rule = variant.quantityRule;
      if (
        line.quantity < rule.minimum ||
        (rule.maximum !== null &&
          cart.lines.nodes
            .filter((l) => l.merchandise.id === line.merchandise.id)
            .reduce((sum, l) => sum + l.quantity, 0) > rule.maximum) ||
        line.quantity % rule.increment ||
        (variant.quantityAvailable !== null &&
          cart.lines.nodes
            .filter((l) => l.merchandise.id === line.merchandise.id)
            .reduce((sum, l) => sum + l.quantity, 0) > variant.quantityAvailable)
      )
        return { status: 'STOCK_CHANGED' as const };
      if (
        variant.price.currencyCode !== scope.currency ||
        normalizeCartAmount(variant.price.amount) !==
          normalizeCartAmount(line.merchandise.price.amount)
      )
        return { status: 'PRICE_CHANGED' as const };
    }
    if (
      input.expectedTotal.currencyCode !== scope.currency ||
      normalizeCartAmount(input.expectedTotal.amount) !==
        normalizeCartAmount(cart.cost.totalAmount.amount)
    )
      return { status: 'PRICE_CHANGED' as const };
    // A second fresh read detects provider-side changes during variant verification.
    const latest = await dependencies.port.read(
      { country: scope.country, language: scope.language },
      current.reference,
      signal,
    );
    if (
      !latest ||
      latest.updatedAt !== cart.updatedAt ||
      JSON.stringify(latest) !== JSON.stringify(cart)
    )
      return { status: 'STALE' as const };
    if (
      [
        ...configuration
          .inspect({ ...scope, cartLinkId: current.cartLinkId }, latest.lines.nodes)
          .values(),
      ].some((c) => !c.valid)
    )
      return { status: 'CHECKOUT_UNAVAILABLE' as const };
    // The provider handoff is minted last: it must describe the confirmed cart.
    let providerCheckoutUrl: string | null = null;
    try {
      providerCheckoutUrl = dependencies.checkout?.prepare
        ? await dependencies.checkout.prepare(
            { country: scope.country, language: scope.language },
            current.reference,
            signal,
          )
        : latest.checkoutUrl;
    } catch {
      // A provider handoff failure (missing bridge, expired session) is not a
      // shopper error: the cart stays intact and checkout is simply unavailable.
      return { status: 'CHECKOUT_UNAVAILABLE' as const };
    }
    const checkoutUrl = providerCheckoutUrl
      ? validateCheckoutUrl(providerCheckoutUrl, dependencies.checkoutHosts ?? [])
      : null;
    if (!checkoutUrl) return { status: 'CHECKOUT_UNAVAILABLE' as const };
    const attemptId = randomUUID();
    const prepared = await scopedStoreTransaction(
      dependencies.pool,
      scope.storeId,
      async (client) => {
        const session = await client.query(
          "SELECT 1 FROM visitor_sessions WHERE store_id=$1 AND session_id=$2 AND status='active' AND expires_at>now() FOR UPDATE",
          [scope.storeId, scope.sessionId],
        );
        if (!session.rowCount) return false;
        const inserted = await client.query(
          `INSERT INTO checkout_attempts(store_id,checkout_attempt_id,session_id,cart_link_id,cart_version,status,expires_at)
        SELECT l.store_id,$3,l.session_id,l.cart_link_id,l.cart_version,'PREPARED',LEAST(l.expires_at,now()+interval '5 minutes') FROM cart_links l
        WHERE l.store_id=$1 AND l.session_id=$2 AND l.cart_version=$4 AND l.country=$5 AND l.language=$6 AND l.currency=$7
        AND NOT EXISTS (SELECT 1 FROM cart_operations o WHERE o.store_id=l.store_id AND o.cart_link_id=l.cart_link_id AND o.status IN ('PENDING','EXECUTING','UNKNOWN','RECONCILIATION_REQUIRED'))`,
          [
            scope.storeId,
            scope.sessionId,
            attemptId,
            current.version,
            scope.country,
            scope.language,
            scope.currency,
          ],
        );
        return inserted.rowCount === 1;
      },
    );
    return prepared
      ? {
          status: 'PREPARED' as const,
          attemptId,
          checkoutUrl,
          version: current.version,
          warnings: [],
        }
      : { status: 'STALE' as const };
  }
  async function recoverCreation(rawScope: Scope) {
    const scope = scopeSchema.parse(rawScope);
    return {
      status: (await abandonUnknownCartCreation(dependencies.pool, scope))
        ? ('EMPTY' as const)
        : ('UNKNOWN' as const),
    };
  }
  return {
    getCart,
    ensureCart,
    add,
    configure,
    configurationOptions,
    change,
    refresh,
    prepareCheckout,
    recoverCreation,
  };
}
