import { expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
const send = vi.hoisted(() => vi.fn(async () => ({ status: 'ACCEPTED', providerMessageId: 'synthetic' })));
vi.mock('@vaarg/persistence', async (load) => ({
  ...(await load<typeof import('@vaarg/persistence')>()),
  resolveEmailPortConfig: () => ({ mode: 'LIVE', fromAddress: 'sender@synthetic.test' }),
  createEmailPortForConfig: () => ({ send }),
  readCampaign: async () => ({ language: 'en', revision: { revision: 1, content: { subject: 'Test', preheader: '', blocks: [] }, productClaims: [] } }),
  renderCampaignEmail: async () => ({ subject: 'Test', html: 'test', text: 'test' }),
}));
vi.mock('../src/merchant/merchant-http.js', () => ({
  assertMerchantMutation: () => undefined,
  principalOf: () => ({ principal: { storeId: 'synthetic', merchantUserId: 'synthetic', role: 'owner' } }),
  uuidParam: (id: string) => id,
  handle: (fn: () => unknown) => fn(),
}));
import { CampaignController } from '../src/marketing/campaign.controller.js';

it('does not use LIVE mode to send a test email to an arbitrary recipient', async () => {
  const controller = new CampaignController({ getPool: () => ({}) } as never, {} as never);
  const result = await controller.testSend('campaign', { revision: 1, recipientEmail: 'outside@synthetic.test' }, { headers: { host: 'shop.synthetic.test' } } as FastifyRequest);
  expect(result.status).toBe('EMAIL_MODE_DISABLED');
  expect(send).not.toHaveBeenCalled();
});
