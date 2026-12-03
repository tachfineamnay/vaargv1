import { afterEach, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { MerchantInvitationsController } from '../src/merchant/merchant-invitations.controller.js';

const savedEnv = process.env.NODE_ENV;
afterEach(() => { if (savedEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv; });

it('allows local HTTP only outside production and limits acceptance by the observed IP', async () => {
  const enforce = vi.fn().mockRejectedValue(new Error('LIMIT_CHECKED'));
  const controller = new MerchantInvitationsController({} as never, { enforce } as never, {
    resolve: async () => ({ storeId: '00000000-0000-4000-8000-000000000001', host: 'shop.example' }),
  } as never);
  const request = { headers: { host: 'shop.example', origin: 'http://shop.example' }, ip: '192.0.2.5' } as FastifyRequest;
  process.env.NODE_ENV = 'development';
  await expect(controller.accept(request, {})).rejects.toThrow('LIMIT_CHECKED');
  expect(enforce).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000001', 'merchant_login', 'invite-ip:192.0.2.5');
  enforce.mockClear();
  process.env.NODE_ENV = 'production';
  await expect(controller.accept(request, {})).rejects.toThrow('Cross-origin request rejected');
  expect(enforce).not.toHaveBeenCalled();
});
