import { expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';

vi.mock('@vaarg/persistence', () => ({
  newsletterOptIn: vi.fn(async () => ({ status: 'PENDING_CONFIRMATION', confirmationToken: 'secret-confirmation-token' })),
  confirmNewsletterOptIn: vi.fn(),
  unsubscribeByToken: vi.fn(),
}));

import { MarketingPublicController } from '../src/marketing/unsubscribe.controller.js';

it('does not issue a confirmation token to the unauthenticated opt-in requester', async () => {
  const database = { getPool: vi.fn(() => ({})) };
  const tenants = { resolve: vi.fn(async () => ({ storeId: 'synthetic-store' })) };
  const controller = new MarketingPublicController(database as never, tenants as never);
  const request = {
    headers: { host: 'synthetic.test', 'content-type': 'application/json' },
    body: { email: 'victim@synthetic.test', explicitConsent: true, idempotencyKey: 'synthetic-key' },
  } as unknown as FastifyRequest;
  await expect(controller.optIn(request)).rejects.toMatchObject({ status: 503 });
  expect(database.getPool).not.toHaveBeenCalled();
});
