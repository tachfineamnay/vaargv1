import { beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_BRAND_CONFIG } from '@vaarg/shared';

const persistence = vi.hoisted(() => ({
  listStorefrontRevisions: vi.fn(),
  saveStorefrontDraft: vi.fn(),
  publishStorefrontRevision: vi.fn(),
  readStorefrontRevision: vi.fn(),
  readPublishedStorefront: vi.fn(),
}));

vi.mock('@vaarg/persistence', () => persistence);

import { MerchantStorefrontController, PublicStorefrontController } from '../src/merchant/storefront.controller.js';

const storeId = '00000000-0000-4000-8000-000000000001';
const merchantUserId = '00000000-0000-4000-8000-000000000002';
const config = { name: 'Maison', locale: 'fr', shopperEnabled: true };

function request(overrides: Record<string, unknown> = {}) {
  return {
    headers: { host: 'maison.example.com' },
    vaarg: {
      tenant: { storeId, host: 'maison.example.com', country: 'FR', language: 'fr', currency: 'EUR', storeStatus: 'active', correlationId: 'c1' },
      merchant: { storeId, merchantUserId, role: 'owner', permissions: ['settings:read', 'settings:write'] },
    },
    ...overrides,
  } as never;
}

const tenants = { resolve: vi.fn(async () => ({ storeId, host: 'maison.example.com', country: 'FR', language: 'fr', currency: 'EUR', storeStatus: 'active', correlationId: 'c1' })), bindingFor: vi.fn(async () => null) };
const database = { getPool: () => ({}) } as never;

beforeEach(() => {
  persistence.listStorefrontRevisions.mockReset();
  persistence.saveStorefrontDraft.mockReset();
  persistence.publishStorefrontRevision.mockReset();
  persistence.readStorefrontRevision.mockReset();
  persistence.readPublishedStorefront.mockReset();
});

it('serves the published configuration to the storefront, never a draft', async () => {
  persistence.readPublishedStorefront.mockResolvedValue(config);
  const controller = new PublicStorefrontController(tenants as never, database);
  const result = await controller.presentation(request());
  expect(result).toEqual({ presentation: config });
  expect(persistence.readPublishedStorefront).toHaveBeenCalledWith(expect.anything(), storeId);
});

it('falls back to the neutral default when nothing is published', async () => {
  persistence.readPublishedStorefront.mockResolvedValue(null);
  const controller = new PublicStorefrontController(tenants as never, database);
  const result = await controller.presentation(request());
  expect(result).toEqual({ presentation: DEFAULT_BRAND_CONFIG });
});

it('keeps drafts and publication inside the merchant boundary', async () => {
  persistence.listStorefrontRevisions.mockResolvedValue({ revisions: [{ id: 'r1', revision: 1, status: 'draft', config, createdAt: '2026-01-01T00:00:00.000Z' }] });
  persistence.saveStorefrontDraft.mockResolvedValue({ id: 'r2', revision: 2, status: 'draft', config, createdAt: '2026-01-01T00:00:00.000Z' });
  persistence.publishStorefrontRevision.mockResolvedValue({ id: 'r3', revision: 3, status: 'active', config, createdAt: '2026-01-01T00:00:00.000Z' });
  persistence.readStorefrontRevision.mockResolvedValue({ id: 'r1', revision: 1, status: 'draft', config, createdAt: '2026-01-01T00:00:00.000Z' });
  const controller = new MerchantStorefrontController(tenants as never, database);

  expect(await controller.revisions(request())).toMatchObject({ revisions: [{ status: 'draft' }] });
  expect(persistence.listStorefrontRevisions).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ storeId, merchantUserId }));

  expect(await controller.saveDraft(request(), config)).toMatchObject({ revision: 2, status: 'draft' });
  expect(persistence.saveStorefrontDraft).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ storeId }), config);

  expect(await controller.publish(request(), '2')).toMatchObject({ revision: 3, status: 'active' });
  expect(persistence.publishStorefrontRevision).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ storeId }), 2);

  expect(await controller.revision(request(), '1')).toMatchObject({ revision: 1, status: 'draft' });
  expect(persistence.readStorefrontRevision).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ storeId }), 1);
});
