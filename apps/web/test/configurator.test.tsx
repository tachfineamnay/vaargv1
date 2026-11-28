// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CartProvider } from '../src/components/CartProvider';
import { CommerceConfigurator } from '../src/components/CommerceConfigurator';
import { formatMoney, t } from '../src/lib/i18n';
const viewer = vi.hoisted(() => ({ language: 'FR' }));
vi.mock('../src/components/SessionProvider', () => ({
  useSession: () => ({
    view: 'active',
    session: { sessionId: '22222222-2222-4222-8222-222222222222' },
    tenant: {
      storeId: '11111111-1111-4111-8111-111111111111',
      country: 'FR',
      language: viewer.language,
      currency: 'EUR',
    },
  }),
}));
vi.mock('../src/lib/experience-client', () => ({ cancelExperience: vi.fn() }));
const money = { amount: '12.00', currencyCode: 'EUR' };
const base = {
  productId: 'gid://shopify/Product/1',
  variantId: 'gid://shopify/ProductVariant/1',
  price: money,
};
const options = {
  base,
  rules: [
    {
      id: 'synthetic',
      revision: 'r1',
      definition: 'a'.repeat(64),
      title: 'Synthetic accessory',
      kind: 'ACCESSORY',
      mechanism: 'INDEPENDENT_LINES_V1',
      eligible: [{ productId: base.productId, variantIds: [base.variantId] }],
      markets: [{ country: 'FR', language: 'FR', currency: 'EUR' }],
      slots: [
        {
          id: 'accessory',
          label: 'Synthetic compatible accessory',
          required: true,
          choices: [
            {
              productId: 'gid://shopify/Product/2',
              variantId: 'gid://shopify/ProductVariant/2',
              label: 'Synthetic part',
              price: money,
              units: 1,
            },
          ],
        },
      ],
      processingDays: { minimum: 2, maximum: 4 },
      verification: { state: 'VERIFIED', expiresAt: '2999-01-01T00:00:00Z' },
    },
  ],
};
const cart = {
  status: 'READY',
  version: 1,
  currency: 'EUR',
  lines: [],
  subtotal: money,
  total: money,
  discounts: [],
  warnings: [],
};
afterEach(() => vi.unstubAllGlobals());
it.each([false, true])(
  'requires loaded verified options, selection, review and explicit confirmation; A2UI=%s',
  async (adaptive) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    viewer.language = 'FR';
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        requests.push({ url, body });
        if (url.includes('configuration-options')) return Response.json(options);
        if (url === '/api/agent/actions')
          return Response.json({
            status: 'APPLIED',
            actionName: 'configure_merchandise',
            cartResult: { ...cart, version: 2 },
            navigationHref: null,
            contextVersion: 1,
            experienceRevision: 1,
          });
        return Response.json({ ...cart, version: url.includes('configure') ? 2 : 1 });
      }),
    );
    const host = document.createElement('div');
    const root = createRoot(host);
    const click = async (label: string) => {
      const button = [...host.querySelectorAll('button')].find((b) => b.textContent === label);
      expect(button).toBeTruthy();
      expect(button!.disabled).toBe(false);
      await act(async () => button!.click());
    };
    try {
      await act(async () =>
        root.render(
          <CartProvider>
            <CommerceConfigurator
              productId={base.productId}
              variantId={base.variantId}
              {...(adaptive
                ? {
                    surface: {
                      surfaceId: 'vaarg:session:22222222-2222-4222-8222-222222222222:adaptive',
                      componentId: 'commerce-bundle',
                    },
                  }
                : {})}
            />
          </CartProvider>,
        ),
      );
      expect(host.textContent).toContain('Configuration vérifiée');
      await click('Charger les options vérifiées');
      const review = [...host.querySelectorAll('button')].find(
        (b) => b.textContent === 'Vérifier la configuration',
      )!;
      expect(review.disabled).toBe(true);
      const select = host.querySelector('select')!;
      await act(async () => {
        select.value = 'gid://shopify/ProductVariant/2';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await click('Vérifier la configuration');
      expect(
        requests.filter((r) => r.url === '/api/cart/configure' || r.url === '/api/agent/actions'),
      ).toHaveLength(0);
      expect(host.textContent).toContain('12,00');
      expect(host.textContent).toContain('2–4');
      await click('Je confirme cette configuration et ces prix');
      const request = requests.at(-1)!;
      expect(request.url).toBe(adaptive ? '/api/agent/actions' : '/api/cart/configure');
      const context = adaptive
        ? (request.body.action as { context: unknown }).context
        : request.body;
      expect(context).toMatchObject({
        confirmed: true,
        configuration: {
          definition: 'a'.repeat(64),
          expectedVersion: 1,
          selections: [{ slotId: 'accessory', variantId: 'gid://shopify/ProductVariant/2' }],
        },
      });
    } finally {
      await act(async () => root.unmount());
    }
  },
);
it('selects commercial EN/FR/DE dictionaries and formats authoritative currency, not locale currency', () => {
  expect(t('cart.add', undefined, 'en')).toBe('Add to cart');
  expect(t('cart.add', undefined, 'fr')).toBe('Ajouter au panier');
  expect(t('cart.add', undefined, 'de')).toBe('In den Warenkorb');
  expect(formatMoney({ amount: '12.00', currencyCode: 'USD' }, 'de')).toContain('$');
});
