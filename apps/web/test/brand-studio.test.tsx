import { describe, expect, it } from 'vitest';
import { BRAND_TEMPLATES, DEFAULT_BRAND_CONFIG, type StorefrontBrandConfig } from '@vaarg/shared';
import { brandCssVariables, brandNavigation } from '../src/lib/brand';
import { brandEditorialEntries, buildBrandSections } from '../src/lib/brand-composition';
import type { CatalogV1Collection, CatalogV1ProductSummary } from '@vaarg/shared';

const products = [
  { id: 'gid://shopify/Product/1', handle: 'linen-shirt', title: 'Linen shirt', productType: 'Shirt', vendor: 'Maison', tags: [], availableForSale: true, priceMin: { amount: '80', currencyCode: 'EUR' }, priceMax: null, image: null, updatedAt: '2026-01-01T00:00:00.000Z', provenance: { source: 'shopify', generation: 'g', observedAt: '2026-01-01T00:00:00.000Z' } },
  { id: 'gid://shopify/Product/2', handle: 'cashmere-coat', title: 'Cashmere coat', productType: 'Coat', vendor: 'Maison', tags: [], availableForSale: true, priceMin: { amount: '420', currencyCode: 'EUR' }, priceMax: null, image: null, updatedAt: '2026-01-01T00:00:00.000Z', provenance: { source: 'shopify', generation: 'g', observedAt: '2026-01-01T00:00:00.000Z' } },
] as unknown as CatalogV1ProductSummary[];

const collections = [
  { id: 'gid://shopify/Collection/1', handle: 'autumn', title: 'Autumn', description: '', image: null, updatedAt: '2026-01-01T00:00:00.000Z', productCount: 2, provenance: { source: 'shopify', generation: 'g', observedAt: '2026-01-01T00:00:00.000Z' } },
] as unknown as CatalogV1Collection[];

const config: StorefrontBrandConfig = {
  name: 'Maison',
  locale: 'fr',
  messaging: { headline: 'Bonjour' },
  editorial: [{ slug: 'journal', title: 'Journal', body: 'Texte du journal' }],
  sections: [
    { id: 'hero', kind: 'hero', title: 'Bonjour', ctaLabel: 'Découvrir', ctaHref: '/collections' },
    { id: 'featured', kind: 'featured-products', title: 'Sélection', productHandles: ['cashmere-coat'] },
    { id: 'collections', kind: 'collections', title: 'Collections', collectionHandles: ['autumn'] },
    { id: 'editorial', kind: 'editorial', title: 'Journal', editorialSlugs: ['journal'] },
  ],
};

describe('merchant section composition', () => {
  it('builds the merchant plan in order with real catalog data', () => {
    const sections = buildBrandSections(config, { products, collections, editorial: brandEditorialEntries(config) }, 'fr');
    expect(sections.map((section) => section.id)).toEqual(['hero', 'featured', 'collections', 'editorial']);
    const [hero, featured, collectionSection, editorial] = sections;
    expect(hero).toMatchObject({ type: 'hero', title: 'Bonjour', ctaLabel: 'Découvrir', ctaHref: '/collections' });
    expect(featured?.type).toBe('product-grid');
    if (featured?.type === 'product-grid') {
      expect(featured.products.map((product) => product.handle)).toEqual(['cashmere-coat']);
    }
    if (collectionSection?.type === 'collection-grid') {
      expect(collectionSection.collections.map((collection) => collection.handle)).toEqual(['autumn']);
    }
    if (editorial?.type === 'editorial') {
      expect(editorial.entries.map((entry) => entry.slug)).toEqual(['journal']);
    }
  });

  it('skips unknown catalog references instead of inventing content', () => {
    const sections = buildBrandSections(
      { ...config, sections: [{ id: 'featured', kind: 'featured-products', productHandles: ['not-a-handle'] }] },
      { products, collections },
      'fr',
    );
    const featured = sections[0];
    if (featured?.type === 'product-grid') expect(featured.products).toEqual([]);
  });

  it('falls back to a default plan when the merchant declares none', () => {
    const sections = buildBrandSections({ name: 'Maison', locale: 'fr' }, { products, collections }, 'fr');
    expect(sections.map((section) => section.type)).toEqual(['hero', 'product-grid', 'collection-grid', 'editorial']);
  });
});

describe('brand tokens', () => {
  it('writes only validated values into CSS variables', () => {
    const style = brandCssVariables(BRAND_TEMPLATES['roaring-twenties-paris']) as Record<string, string>;
    expect(style['--brand-surface']).toBe('#FAF7F2');
    expect(style['--brand-font-display']).toContain('Playfair');
    expect(style['--brand-section-gap']).toBeTruthy();
    expect(Object.values(style).every((value) => !value.includes('url('))).toBe(true);
  });

  it('keeps navigation entries internal', () => {
    expect(brandNavigation({ ...DEFAULT_BRAND_CONFIG, navigation: [{ label: 'Shop', href: '/products' }] })).toEqual([{ label: 'Shop', href: '/products' }]);
    expect(brandNavigation(null)).toEqual([]);
  });
});
