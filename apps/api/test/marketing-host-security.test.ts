import { expect, it, vi } from 'vitest';
import type { FastifyRequest, FastifyReply } from 'fastify';
vi.mock('@vaarg/persistence', () => ({
  confirmNewsletterOptIn: vi.fn(), unsubscribeByToken: vi.fn(),
  resolveEmailPortConfig: () => ({ webhookSecret: 'synthetic' }),
  verifyProviderWebhookSignature: async () => ({ valid: true }),
  ingestProviderEvent: async () => ({ status: 'RECORDED' }),
}));
import { MarketingPublicController } from '../src/marketing/unsubscribe.controller.js';
import { EmailEventsController } from '../src/marketing/email-events.controller.js';

it('resolves public and signed webhook requests by direct host, ignoring a forged forwarded host', async () => {
  const resolve = vi.fn(async (_host: unknown, _id: unknown) => ({ storeId: 'synthetic', language: 'en' }));
  const tenants = { resolve };
  const database = { getPool: () => ({}) };
  const request = { headers: { host: 'store-a.example', 'x-forwarded-host': 'store-b.example', 'svix-id': 'synthetic' }, rawBody: Buffer.from('{}') } as unknown as FastifyRequest;
  const reply = { type: vi.fn(), status: vi.fn() } as unknown as FastifyReply;
  await new MarketingPublicController(database as never, tenants as never).unsubscribeForm('a'.repeat(43), request, reply);
  await new EmailEventsController(database as never, tenants as never).receive(request as never, reply);
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(resolve.mock.calls.map((call) => call[0])).toEqual(['store-a.example', 'store-a.example']);
});
