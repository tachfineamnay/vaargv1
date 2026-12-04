import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

// The cart service is exercised against a stubbed persistence layer: the
// persistence barrel currently fails to load because of the unrelated dynamic
// tenant schema merge, and this test only covers the API wiring.
const persistence = vi.hoisted(() => ({
  createCartApplication: vi.fn(),
  createCartReferenceCipher: vi.fn(() => ({ encrypt: vi.fn(), decrypt: vi.fn() })),
  resolveCommerceGateway: vi.fn(),
  resolveStoreCommerceBinding: vi.fn(),
  loadMerchantConfiguration: vi.fn(() => undefined),
  loadStorefrontBindings: vi.fn(() => []),
  resolveStorefront: vi.fn(() => null),
  resolveConfiguration: vi.fn(),
  normalizeCartAmount: vi.fn((amount: string) => amount),
  confirmCommercialProposal: vi.fn(),
  listCommercialProposals: vi.fn(async () => []),
  recordActionProposalRecord: vi.fn(),
}));

vi.mock('@vaarg/persistence', () => persistence);
// The tenant resolver is injected into the cart service; it is not exercised here.
vi.mock('../src/tenant/tenant-context.resolver.js', () => ({ TenantContextResolver: class {} }));

import { CartService } from '../src/cart/cart.service.js';

const tenant = {
  storeId: '11111111-1111-4111-8111-111111111111',
  host: 'shop.example',
  country: 'FR',
  language: 'FR',
  currency: 'EUR',
  storeStatus: 'active' as const,
  correlationId: 'req-1',
};
const session = { sessionId: '22222222-2222-4222-8222-222222222222' };
const binding = {
  host: tenant.host,
  storeId: tenant.storeId,
  country: tenant.country,
  language: tenant.language,
  currency: tenant.currency,
};

const cartPort = { read: vi.fn() } as never;
const checkoutPort = { read: vi.fn(), prepare: vi.fn() } as never;
const gateway = {
  provider: 'woocommerce' as const,
  capabilities: { catalog: true, cart: true, checkout: true },
  catalog: null,
  cart: cartPort,
  checkout: checkoutPort,
  checkoutHosts: ['woo.example'],
};

function buildService(options: { staticBinding?: typeof binding | null; bindingFor?: (tenant: unknown) => Promise<typeof binding | null> } = {}) {
  const pool = {} as Pool;
  const application = {
    getCart: vi.fn(async () => ({ status: 'READY' as const, version: 1, currency: 'EUR', lines: [], subtotal: { amount: '0', currencyCode: 'EUR' }, total: { amount: '0', currencyCode: 'EUR' }, discounts: [], warnings: [] })),
    prepareCheckout: vi.fn(async () => ({ status: 'PREPARED' as const, attemptId: '33333333-3333-4333-8333-333333333333', checkoutUrl: 'https://woo.example/checkout?session=link.token.value', version: 1, warnings: [] })),
  };
  persistence.createCartApplication.mockReturnValue(application);
  const service = new CartService(
    { getPool: () => pool } as never,
    { getRateClient: () => ({ acquire: async () => undefined }) } as never,
    {
      identify: () => options.staticBinding ?? null,
      bindingFor: options.bindingFor ?? (async () => options.staticBinding ?? null),
    } as never,
  );
  return { service, application };
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CART_REFERENCE_KEY = Buffer.alloc(32, 7).toString('base64');
  process.env.CART_REFERENCE_KEY_VERSION = 'v1';
  persistence.resolveCommerceGateway.mockResolvedValue(gateway);
  persistence.resolveStoreCommerceBinding.mockResolvedValue(binding);
});

describe('Cart service gateway wiring', () => {
  it('passes the provider checkout port and checkout hosts to the cart application', async () => {
    const { service } = buildService({ staticBinding: binding });
    const result = await service.checkout(tenant, session, { expectedVersion: 1, expectedTotal: { amount: '12.00', currencyCode: 'EUR' } });
    expect(result).toMatchObject({ status: 'PREPARED', checkoutUrl: 'https://woo.example/checkout?session=link.token.value' });
    const dependencies = persistence.createCartApplication.mock.calls[0]![0] as Record<string, unknown>;
    expect(dependencies.provider).toBe('woocommerce');
    expect(dependencies.checkout).toBe(checkoutPort);
    expect(dependencies.checkoutHosts).toEqual(['woo.example']);
    expect(dependencies.port).toBe(cartPort);
  });

  it('resolves the commerce binding of a database tenant when no static binding exists', async () => {
    const bindingFor = vi.fn(async () => binding);
    const { service } = buildService({ staticBinding: null, bindingFor });
    await service.get(tenant, session);
    expect(bindingFor).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: tenant.storeId,
        host: tenant.host,
        country: tenant.country,
        language: tenant.language,
        currency: tenant.currency,
      }),
    );
    expect(persistence.resolveCommerceGateway).toHaveBeenCalledTimes(1);
  });

  it('reports NOT_CONFIGURED when the provider has no cart', async () => {
    persistence.resolveCommerceGateway.mockResolvedValue({ ...gateway, cart: null, checkout: null });
    const { service } = buildService({ staticBinding: binding });
    expect((await service.get(tenant, session)).status).toBe('NOT_CONFIGURED');
    expect(persistence.createCartApplication).not.toHaveBeenCalled();
  });
});
