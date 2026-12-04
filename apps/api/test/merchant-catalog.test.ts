import { Reflector } from '@nestjs/core';
import type { ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { expect, it, vi } from 'vitest';
import { MerchantCatalogController } from '../src/merchant/merchant-catalog.controller.js';
import { PermissionsGuard } from '../src/identity/permissions.guard.js';

it('requires catalog sync permission and rejects cross-origin cookie mutations', async () => {
  const storeId = '00000000-0000-4000-8000-000000000001';
  const token = 'T'.repeat(43);
  const sync = vi.fn(async () => ({ status: 'products', completedAt: null }));
  const controller = new MerchantCatalogController({ sync } as never);
  const request = {
    headers: { host: 'shop.example', origin: 'https://other.example', cookie: `vaarg_merchant_session=${token}` },
    vaarg: { tenant: { storeId, host: 'shop.example' }, merchant: { storeId, merchantUserId: storeId, role: 'support', permissions: ['catalog:read'] } },
  } as unknown as FastifyRequest;
  const context = { getHandler: () => controller.syncStep, getClass: () => MerchantCatalogController, switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
  const guard = new PermissionsGuard(new Reflector());
  expect(() => guard.canActivate(context)).toThrow('Insufficient permissions');
  request.vaarg!.merchant!.permissions = ['catalog:read', 'catalog:sync'];
  expect(guard.canActivate(context)).toBe(true);
  expect(() => controller.syncStep(request)).toThrow('Cross-origin request rejected');
  expect(sync).not.toHaveBeenCalled();
  request.headers.origin = 'https://shop.example';
  await expect(controller.syncStep(request)).resolves.toEqual({ status: 'products', completedAt: null });
  expect(sync).toHaveBeenCalledWith('shop.example', `Bearer ${token}`, 'step');
});
