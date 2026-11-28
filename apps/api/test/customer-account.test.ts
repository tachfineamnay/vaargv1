import { describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { CustomerAccountController } from '../src/customer/customer-account.controller.js';

const tenant = {
  storeId: '11111111-1111-4111-8111-111111111111',
  host: 'shop.example',
  country: 'FR',
  language: 'FR',
  currency: 'EUR',
  correlationId: 'req-fl09-test',
};
const session = { sessionId: '22222222-2222-4222-8222-222222222222', storeId: tenant.storeId, status: 'active' };
const token = 'x'.repeat(43);

function setup(verified: { state: string; customer: unknown } = { state: 'ANONYMOUS', customer: null }) {
  const account = {
    overview: vi.fn(async () => ({ state: 'ANONYMOUS' })),
    startLogin: vi.fn(async () => ({ authorizationUrl: 'https://shopify.com/authentication/1/oauth/authorize?x=1' })),
    completeLogin: vi.fn(async () => ({
      sessionToken: 'n'.repeat(43), sessionExpiresAt: new Date(Date.now() + 3_600_000), returnPath: '/account', linkedOrders: 2,
    })),
    logout: vi.fn(async () => ({ loggedOut: true, endSessionUrl: null })),
    listMemory: vi.fn(async () => ({ memoryVersion: 1, personalization: true, records: [] })),
    requestPrivacyAction: vi.fn(async () => ({ requestId: '33333333-3333-4333-8333-333333333333', type: 'erasure', status: 'pending' })),
  };
  const context = { verifiedCustomer: vi.fn(async () => verified) };
  const sessions = { current: vi.fn(async () => session), forget: vi.fn(async () => undefined) };
  const tenants = { resolve: vi.fn(async () => tenant) };
  const controller = new CustomerAccountController(account as never, context as never, sessions as never, tenants as never);
  return { controller, account, context, sessions };
}

function request(extra: Record<string, string> = {}) {
  return {
    headers: { host: tenant.host, cookie: `vaarg_visitor_session=${token}`, origin: `https://${tenant.host}`, ...extra },
  } as unknown as FastifyRequest;
}

function reply() {
  const headers: Record<string, string> = {};
  return { headers, header: vi.fn((k: string, v: string) => { headers[k] = v; }) } as unknown as FastifyReply & { headers: Record<string, string> };
}

describe('FL09 customer account HTTP boundary', () => {
  it('rejects cross-origin cookie mutations (login, callback, logout, privacy) before any side effect', async () => {
    const { controller, account } = setup();
    const evil = request({ origin: 'https://evil.example' });
    await expect(controller.login({}, evil)).rejects.toThrow();
    await expect(controller.callback({ code: 'c', state: 's'.repeat(43) }, evil, reply())).rejects.toThrow();
    await expect(controller.logout(evil, reply())).rejects.toThrow();
    await expect(controller.createPrivacyRequest({ type: 'erasure' }, evil)).rejects.toThrow();
    expect(account.startLogin).not.toHaveBeenCalled();
    expect(account.completeLogin).not.toHaveBeenCalled();
    expect(account.logout).not.toHaveBeenCalled();
  });

  it('rotates the visitor cookie on callback (fixation) and drops the old token cache entry', async () => {
    const { controller, account, sessions } = setup();
    const r = reply();
    const out = await controller.callback({ code: 'code-1', state: 's'.repeat(43) }, request(), r);
    expect(out).toEqual({ authenticated: true, returnPath: '/account', linkedOrders: 2 });
    expect(account.completeLogin).toHaveBeenCalledWith(tenant, session.sessionId, 'code-1', 's'.repeat(43));
    expect(sessions.forget).toHaveBeenCalledWith(tenant, token);
    expect(r.headers['set-cookie']).toMatch(new RegExp(`^vaarg_visitor_session=${'n'.repeat(43)};.*HttpOnly`));
    expect(r.headers['set-cookie']).not.toContain(token);
  });

  it('rejects malformed callback state and caller-supplied fields', async () => {
    const { controller, account } = setup();
    await expect(controller.callback({ code: 'c', state: 'short' }, request(), reply())).rejects.toThrow(/STATE_INVALID/);
    await expect(controller.callback({ code: 'c', state: 's'.repeat(43), customerId: 'x' }, request(), reply())).rejects.toThrow();
    await expect(controller.login({ returnPath: 'https://evil.example/' }, request())).rejects.toThrow();
    expect(account.completeLogin).not.toHaveBeenCalled();
  });

  it('clears the cookie on logout and never trusts the cached session customer for customer data', async () => {
    const { controller, sessions } = setup();
    const r = reply();
    expect(await controller.logout(request(), r)).toEqual({ loggedOut: true, endSessionUrl: null });
    expect(sessions.forget).toHaveBeenCalledWith(tenant, token);
    expect(r.headers['set-cookie']).toMatch(/^vaarg_visitor_session=;.*Max-Age=0/);
    // Session cached with a customerId, but PostgreSQL says ANONYMOUS → denied.
    sessions.current.mockResolvedValueOnce({ ...session, customerId: '44444444-4444-4444-8444-444444444444' } as never);
    await expect(controller.memory({}, request())).rejects.toThrow(/ANONYMOUS/);
  });

  it('requires a fully authenticated customer for privacy/memory operations (REAUTH is not enough)', async () => {
    const { controller, account } = setup({ state: 'REAUTH_REQUIRED', customer: { customerId: 'c', sessionId: session.sessionId } });
    await expect(controller.createPrivacyRequest({ type: 'erasure' }, request())).rejects.toThrow(/REAUTH_REQUIRED/);
    expect(account.requestPrivacyAction).not.toHaveBeenCalled();
  });

  it('routes a verified customer to their own data only', async () => {
    const verified = { customerId: '55555555-5555-4555-8555-555555555555', sessionId: session.sessionId };
    const { controller, account } = setup({ state: 'AUTHENTICATED', customer: verified });
    await controller.memory({}, request());
    expect(account.listMemory).toHaveBeenCalledWith(tenant, verified);
    await controller.createPrivacyRequest({ type: 'erasure' }, request());
    expect(account.requestPrivacyAction).toHaveBeenCalledWith(tenant, verified, { type: 'erasure' });
    await expect(controller.order('not-a-number', {}, request())).rejects.toThrow(/ORDER_NOT_FOUND/);
  });
});
