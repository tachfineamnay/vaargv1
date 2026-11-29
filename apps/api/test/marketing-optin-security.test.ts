import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

const mocks = vi.hoisted(() => ({
  newsletterOptIn: vi.fn(async () => ({ status: 'PENDING_CONFIRMATION' as const, confirmationToken: 'secret-confirmation-token-123456', customerId: 'cust-1' })),
  confirmNewsletterOptIn: vi.fn(async () => ({ status: 'CONFIRMED' as const })),
  unsubscribeByToken: vi.fn(),
  send: vi.fn(async () => ({ status: 'SIMULATED' as const, providerMessageId: 'sim_1', simulated: true as const })),
  emailMode: 'DISABLED' as 'DISABLED' | 'SIMULATED',
}));

vi.mock('@vaarg/persistence', async (load) => ({
  ...(await load<typeof import('@vaarg/persistence')>()),
  newsletterOptIn: mocks.newsletterOptIn,
  confirmNewsletterOptIn: mocks.confirmNewsletterOptIn,
  unsubscribeByToken: mocks.unsubscribeByToken,
  resolveEmailPortConfig: () => ({
    mode: mocks.emailMode,
    provider: 'resend' as const,
    fromAddress: 'vaarg@localhost',
    testAllowlist: [],
    timeoutMs: 15000,
    idempotencyRetentionHours: 24,
    unitCostAmount: '0',
    unitCostCurrency: 'EUR',
  }),
  createEmailPortForConfig: () => ({ mode: mocks.emailMode, provider: 'simulated', send: mocks.send, lookupDelivery: vi.fn() }),
}));

import { MarketingPublicController } from '../src/marketing/unsubscribe.controller.js';

describe('MarketingPublicController newsletter opt-in security', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.emailMode = 'DISABLED';
  });

  it('fails closed with 503 when server-controlled email delivery is DISABLED', async () => {
    const database = { getPool: vi.fn(() => ({})) };
    const tenants = { resolve: vi.fn(async () => ({ storeId: 'synthetic-store', host: 'synthetic.test', language: 'en' })) };
    const controller = new MarketingPublicController(database as never, tenants as never);
    const request = {
      headers: { host: 'synthetic.test', 'content-type': 'application/json' },
      body: { email: 'victim@synthetic.test', explicitConsent: true, idempotencyKey: 'synthetic-key' },
    } as unknown as FastifyRequest;
    await expect(controller.optIn(request)).rejects.toMatchObject({ status: 503 });
    expect(database.getPool).not.toHaveBeenCalled();
    expect(mocks.newsletterOptIn).not.toHaveBeenCalled();
  });

  it('delivers confirmation via EmailPort and never exposes confirmationToken to the requester', async () => {
    mocks.emailMode = 'SIMULATED';
    const database = { getPool: vi.fn(() => ({})) };
    const tenants = { resolve: vi.fn(async () => ({ storeId: 'synthetic-store', host: 'synthetic.test', language: 'en' })) };
    const controller = new MarketingPublicController(database as never, tenants as never);
    const request = {
      headers: { host: 'synthetic.test', 'content-type': 'application/json' },
      body: { email: 'subscriber@synthetic.test', explicitConsent: true, idempotencyKey: 'synthetic-key-1' },
    } as unknown as FastifyRequest;

    const response = await controller.optIn(request);
    expect(response).toEqual({ status: 'PENDING_CONFIRMATION', confirmationIssued: true });
    expect(JSON.stringify(response)).not.toContain('secret-confirmation-token-123456');
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]![0]).toMatchObject({
      to: 'subscriber@synthetic.test',
      from: 'vaarg@localhost',
    });
    expect(mocks.send.mock.calls[0]![0].text).toContain('/api/marketing/optin/confirm?token=secret-confirmation-token-123456');
  });

  it('renders a confirmation form on GET /optin/confirm without confirming', async () => {
    const database = { getPool: vi.fn(() => ({})) };
    const tenants = { resolve: vi.fn(async () => ({ storeId: 'synthetic-store', host: 'synthetic.test', language: 'fr' })) };
    const controller = new MarketingPublicController(database as never, tenants as never);
    const reply = { type: vi.fn() } as unknown as FastifyReply;
    const html = await controller.optInConfirmForm('a'.repeat(32), { headers: { host: 'synthetic.test' } } as unknown as FastifyRequest, reply);
    expect(mocks.confirmNewsletterOptIn).not.toHaveBeenCalled();
    expect(html).toContain('action="/api/marketing/optin/confirm"');
  });

  it('confirms newsletter opt-in on POST /optin/confirm', async () => {
    const database = { getPool: vi.fn(() => ({})) };
    const tenants = { resolve: vi.fn(async () => ({ storeId: 'synthetic-store', host: 'synthetic.test', language: 'en' })) };
    const controller = new MarketingPublicController(database as never, tenants as never);
    const reply = { type: vi.fn() } as unknown as FastifyReply;
    const result = await controller.optInConfirm(
      { headers: { host: 'synthetic.test', 'content-type': 'application/json' }, body: { token: 'a'.repeat(32) } } as unknown as FastifyRequest,
      reply,
    );
    expect(mocks.confirmNewsletterOptIn).toHaveBeenCalledWith({}, { storeId: 'synthetic-store', token: 'a'.repeat(32) });
    expect(result).toEqual({ status: 'CONFIRMED' });
  });
});
