import { beforeEach, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  listStorefrontRevisions,
  publishStorefrontRevision,
  readPublishedStorefront,
  readStorefrontRevision,
  saveStorefrontDraft,
  storefrontBrandSchema,
} from '../src/merchant/storefront.js';

it('accepts only supported shopper and voice settings in a storefront draft', () => {
  expect(storefrontBrandSchema.parse({ name: 'Maison', locale: 'fr', voice: 'warm', shopperEnabled: false }))
    .toMatchObject({ voice: 'warm', shopperEnabled: false });
  expect(storefrontBrandSchema.safeParse({ name: 'Maison', locale: 'fr', voice: 'untrusted instructions' }).success).toBe(false);
});

const query = vi.hoisted(() => vi.fn());
vi.mock('../src/commerce/scope.js', () => ({ scopedStoreTransaction: async (_pool: unknown, _store: string, action: (client: unknown) => unknown) => action({ query }) }));
const storeId = '00000000-0000-4000-8000-000000000001';
const owner = { storeId, merchantUserId: '00000000-0000-4000-8000-000000000002', role: 'owner' as const };
const pool = {} as Pool;
const row = { config_id: '00000000-0000-4000-8000-000000000003', revision: 1, status: 'draft', config: { name: 'Maison', locale: 'fr' }, created_at: new Date('2026-01-01T00:00:00Z') };
beforeEach(() => { query.mockReset(); });

it('publishes a saved revision under the store lock and audits the new version', async () => {
  query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [row] }).mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ ...row, revision: 2, status: 'active' }] }).mockResolvedValueOnce({ rows: [] });
  expect(await publishStorefrontRevision(pool, owner, 1)).toMatchObject({ revision: 2, status: 'active', config: row.config });
  expect(query.mock.calls[0]![0]).toContain('FOR UPDATE');
  expect(query.mock.calls[2]![0]).toContain("market='brand'");
  expect(query.mock.calls[4]![1]).toContain('storefront.published');
});

it('rejects invalid drafts and returns only valid published presentation', async () => {
  await expect(saveStorefrontDraft(pool, owner, { name: '', locale: 'fr' })).rejects.toThrow();
  expect(storefrontBrandSchema.safeParse({ ...row.config, accent: 'blue' }).success).toBe(true);
  expect(storefrontBrandSchema.safeParse({ ...row.config, accent: 'url(https://example.com)' }).success).toBe(false);
  await expect(saveStorefrontDraft(pool, { ...owner, role: 'support' }, row.config)).rejects.toThrow();
  expect(query).not.toHaveBeenCalled();
  query.mockResolvedValueOnce({ rows: [row] });
  expect(await readPublishedStorefront(pool, storeId)).toEqual(row.config);
});

it('accepts the extended merchant configuration and rejects unsafe design tokens', async () => {
  const config = {
    name: 'Maison',
    locale: 'fr',
    palette: { surface: '#FAF7F2', accent: '#B8965A' },
    typography: { display: 'playfair-display', body: 'voltaire-body' },
    density: 'airy',
    messaging: { headline: 'Bonjour' },
    navigation: [{ label: 'Pièces', href: '/products' }],
    editorial: [{ slug: 'journal', title: 'Journal', body: 'Texte' }],
    sections: [{ id: 'hero', kind: 'hero', title: 'Bonjour' }],
  };
  query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ ...row, config }] }).mockResolvedValueOnce({ rows: [] });
  expect(await saveStorefrontDraft(pool, owner, config)).toMatchObject({ config });
  expect(storefrontBrandSchema.safeParse({ ...config, palette: { surface: 'url(https://evil.example)' } }).success).toBe(false);
  expect(storefrontBrandSchema.safeParse({ ...config, sections: [{ id: 'x', kind: 'hero', ctaHref: 'javascript:alert(1)' }] }).success).toBe(false);
});

it('keeps drafts out of the published presentation and lists them for the merchant', async () => {
  query.mockResolvedValueOnce({ rows: [] });
  expect(await readPublishedStorefront(pool, storeId)).toBeNull();
  query.mockResolvedValueOnce({ rows: [{ ...row, status: 'draft' }] });
  expect(await listStorefrontRevisions(pool, owner)).toMatchObject({ revisions: [{ status: 'draft' }] });
});

it('reads a single unpublished revision for the merchant preview only', async () => {
  query.mockResolvedValueOnce({ rows: [{ ...row, status: 'draft' }] });
  expect(await readStorefrontRevision(pool, owner, 1)).toMatchObject({ revision: 1, status: 'draft' });
  await expect(readStorefrontRevision(pool, { ...owner, role: 'support' }, 1)).rejects.toThrow();
});
