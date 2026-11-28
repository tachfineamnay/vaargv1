// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CartProvider, useOptionalCart } from '../src/components/CartProvider';
import { AddToCart, CartContents } from '../src/components/Cart';

const viewer = vi.hoisted(() => ({
  id: '11111111-1111-4111-8111-111111111111',
  storeId: '22222222-2222-4222-8222-222222222222',
}));
vi.mock('../src/components/SessionProvider', () => ({
  useSession: () => ({
    view: 'active',
    session: { sessionId: viewer.id },
    tenant: { storeId: viewer.storeId },
  }),
}));
vi.mock('../src/lib/experience-client', () => ({ cancelExperience: vi.fn() }));
const money = { amount: '12.00', currencyCode: 'EUR' };
const input = {
  productId: 'gid://shopify/Product/1',
  variantId: 'gid://shopify/ProductVariant/1',
  quantity: 1,
  expectedPrice: money,
};
const cart = (quantity = 1, version = 1) => ({
  status: 'READY',
  version,
  currency: 'EUR',
  lines: quantity
    ? [
        {
          lineRef: 'a'.repeat(64),
          productId: input.productId,
          variantId: input.variantId,
          title: 'Synthetic product',
          variantTitle: 'Small',
          handle: 'synthetic',
          quantity,
          available: true,
          unitPrice: money,
          total: money,
        },
      ]
    : [],
  subtotal: money,
  total: money,
  discounts: [],
  warnings: [],
});
afterEach(() => vi.unstubAllGlobals());

it('supports a classical shopper flow without Hermes: add, edit, remove, clear, checkout preparation and explicit navigation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let quantity = 0;
  let version = 1;
  const requests: { path: string; input?: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined;
      requests.push({ path, ...(body ? { input: body } : {}) });
      if (path === '/api/cart/checkout')
        return Response.json({
          status: 'PREPARED',
          attemptId: '33333333-3333-4333-8333-333333333333',
          checkoutUrl: 'https://authorized.example/checkouts/synthetic',
          version,
          warnings: [],
        });
      if (path === '/api/cart/lines') {
        quantity++;
        version++;
      }
      if (path === '/api/cart/change') {
        expect(body?.expectedVersion).toBe(version);
        quantity = body?.action === 'UPDATE' ? Number(body.quantity) : 0;
        version++;
      }
      return Response.json(cart(quantity, version));
    }),
  );
  const host = document.createElement('div');
  const root = createRoot(host);
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find((b) => b.textContent === label);
    expect(button).toBeTruthy();
    await act(async () => button!.click());
  };
  try {
    await act(async () =>
      root.render(
        <CartProvider>
          <AddToCart input={input} />
          <CartContents />
        </CartProvider>,
      ),
    );
    await click('Add to cart');
    expect(host.textContent).toContain('Synthetic product');
    const select = host.querySelector('select')!;
    await act(async () => {
      select.value = '2';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(quantity).toBe(2);
    await click('Remove');
    expect(quantity).toBe(0);
    await click('Add to cart');
    await click('Clear cart');
    expect(quantity).toBe(0);
    await click('Add to cart');
    expect(host.querySelector('a[href^="https://authorized.example"]')).toBeNull();
    await click('Prepare official Shopify checkout');
    expect(
      host.querySelector('a[href="https://authorized.example/checkouts/synthetic"]')?.textContent,
    ).toBe('Continue to Shopify checkout');
    expect(requests.every((r) => r.path.startsWith('/api/cart'))).toBe(true);
    expect(requests.filter((r) => r.path === '/api/cart/checkout')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
  }
});

it('aborts stale session requests, masks prior private state, and keeps a stable key on a recoverable network retry', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  viewer.id = '11111111-1111-4111-8111-111111111111';
  let context!: NonNullable<ReturnType<typeof useOptionalCart>>;
  const keys: string[] = [];
  let mutationCount = 0;
  let pendingSignal: AbortSignal | null | undefined;
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/cart/lines') {
        keys.push(new Headers(init?.headers).get('idempotency-key')!);
        mutationCount++;
        if (mutationCount === 1) throw new Error('lost response');
        return Response.json(cart(2, 2));
      }
      if (url === '/api/cart/refresh') {
        pendingSignal = init?.signal;
        return pending;
      }
      return Response.json(viewer.id.startsWith('111') ? cart() : { status: 'EMPTY' });
    }),
  );
  function Probe() {
    context = useOptionalCart()!;
    return (
      <output>
        {context.cart.status === 'READY' ? context.cart.lines[0]?.title : context.cart.status}
      </output>
    );
  }
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = () =>
    root.render(
      <CartProvider>
        <Probe />
      </CartProvider>,
    );
  try {
    await act(async () => render());
    expect(host.textContent).toBe('Synthetic product');
    await act(async () => {
      await Promise.all([context.add(input), context.add(input)]);
    });
    expect(mutationCount).toBe(1);
    expect(context.canRetry).toBe(true);
    await act(async () => {
      await context.retry();
    });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    let refreshing!: Promise<void>;
    await act(async () => {
      refreshing = context.refresh();
    });
    viewer.id = '44444444-4444-4444-8444-444444444444';
    await act(async () => render());
    expect(pendingSignal?.aborted).toBe(true);
    expect(host.textContent).toBe('EMPTY');
    await act(async () => {
      finish(Response.json(cart(3, 3)));
      await refreshing;
    });
    expect(host.textContent).toBe('EMPTY');
  } finally {
    await act(async () => root.unmount());
  }
});
