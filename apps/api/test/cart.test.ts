import { expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';

// The controller is exercised with a stubbed cart service; the persistence
// barrel is stubbed because it is not part of this contract test.
vi.mock('@vaarg/persistence', () => ({
  loadMerchantConfiguration: vi.fn(() => undefined),
  resolveConfiguration: vi.fn(),
  normalizeCartAmount: vi.fn((amount: string) => amount),
  confirmCommercialProposal: vi.fn(),
  listCommercialProposals: vi.fn(async () => []),
  recordActionProposalRecord: vi.fn(),
  createCartApplication: vi.fn(),
  createCartReferenceCipher: vi.fn(),
  resolveCommerceGateway: vi.fn(),
  resolveStoreCommerceBinding: vi.fn(),
}));
vi.mock('../src/tenant/tenant-context.resolver.js', () => ({ TenantContextResolver: class {} }));

import { CartController } from '../src/cart/cart.controller.js';

it('requires the verified visitor and same-origin mutation with no caller-supplied tenant', async () => {
  const tenant = {
    storeId: '11111111-1111-4111-8111-111111111111',
    host: 'shop.example',
    country: 'FR',
    language: 'FR',
    currency: 'EUR',
  };
  const session = {
    sessionId: '22222222-2222-4222-8222-222222222222',
    storeId: tenant.storeId,
    status: 'active',
  };
  const tenants = {
    resolve: vi.fn(async () => tenant),
    identify: vi.fn(() => ({ storeId: tenant.storeId })),
  };
  const sessions = { current: vi.fn(async () => session) };
  const cart = { create: vi.fn(async () => ({ status: 'EMPTY' })) };
  const controller = new CartController(cart as never, tenants as never, sessions as never);
  const request = {
    headers: {
      host: tenant.host,
      cookie: `vaarg_visitor_session=${'x'.repeat(43)}`,
      origin: `https://${tenant.host}`,
      'idempotency-key': 'synthetic-key',
    },
  } as unknown as FastifyRequest;
  await expect(controller.create({ storeId: 'other' }, {}, request)).rejects.toThrow();
  await expect(
    controller.create({}, {}, {
      headers: { ...request.headers, origin: 'https://evil.example' },
    } as FastifyRequest),
  ).rejects.toThrow();
  expect((await controller.create({}, {}, request)).status).toBe('EMPTY');
  expect(cart.create).toHaveBeenCalledWith(tenant, session, 'synthetic-key');
});

it('accepts only a verified add request and enforces the cookie CSRF boundary', async () => {
  const tenant = {
    storeId: '11111111-1111-4111-8111-111111111111',
    host: 'shop.example',
    country: 'FR',
    language: 'FR',
    currency: 'EUR',
  };
  const session = {
    sessionId: '22222222-2222-4222-8222-222222222222',
    storeId: tenant.storeId,
    status: 'active',
  };
  const cart = { add: vi.fn(async () => ({ status: 'UNAVAILABLE' })) };
  const controller = new CartController(
    cart as never,
    { resolve: async () => tenant } as never,
    { current: async () => session } as never,
  );
  const request = {
    headers: {
      host: tenant.host,
      cookie: `vaarg_visitor_session=${'x'.repeat(43)}`,
      origin: `https://${tenant.host}`,
      'idempotency-key': 'add-key',
    },
  } as unknown as FastifyRequest;
  const input = {
    productId: 'gid://shopify/Product/1',
    variantId: 'gid://shopify/ProductVariant/1',
    quantity: 1,
    expectedPrice: { amount: '12.00', currencyCode: 'EUR' },
  };
  await expect(controller.add({ ...input, storeId: 'other' }, {}, request)).rejects.toThrow();
  await expect(
    controller.add(input, {}, {
      headers: { ...request.headers, origin: 'https://evil.example' },
    } as FastifyRequest),
  ).rejects.toThrow();
  expect((await controller.add(input, {}, request)).status).toBe('UNAVAILABLE');
  expect(cart.add).toHaveBeenCalledWith(tenant, session, 'add-key', input);
});

it('rejects unconfirmed agent commerce and validates changes before application dispatch', async () => {
  const tenant = {
    storeId: '11111111-1111-4111-8111-111111111111',
    host: 'shop.example',
    country: 'FR',
    language: 'FR',
    currency: 'EUR',
  };
  const session = { sessionId: '22222222-2222-4222-8222-222222222222', status: 'active' };
  const cart = {
    change: vi.fn(async () => ({ status: 'READY' })),
    confirmProposal: vi.fn(async () => ({ status: 'STALE' })),
  };
  const controller = new CartController(
    cart as never,
    { resolve: async () => tenant } as never,
    { current: async () => session } as never,
  );
  const request = {
    headers: {
      host: tenant.host,
      cookie: `vaarg_visitor_session=${'x'.repeat(43)}`,
      origin: `https://${tenant.host}`,
      'idempotency-key': 'change-key',
    },
  } as unknown as FastifyRequest;
  await expect(
    controller.change({ action: 'REMOVE', lineRef: 'a'.repeat(64) }, {}, request),
  ).rejects.toThrow();
  await expect(
    controller.confirmProposal(
      { proposalId: '33333333-3333-4333-8333-333333333333', confirmed: false },
      {},
      request,
    ),
  ).rejects.toThrow();
  expect(cart.change).not.toHaveBeenCalled();
  expect(cart.confirmProposal).not.toHaveBeenCalled();
});
