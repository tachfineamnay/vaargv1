import { describe, expect, it } from 'vitest';
import {
  BRAND_TEMPLATES,
  DEFAULT_BRAND_CONFIG,
  brandColorSchema,
  brandFontIdSchema,
  brandImageSchema,
  brandNavigationSchema,
  brandSectionSchema,
  storefrontBrandConfigSchema,
} from '../src/brand';

describe('brand design tokens', () => {
  it('accepts hex colours only', () => {
    expect(brandColorSchema.safeParse('#1C1917').success).toBe(true);
    expect(brandColorSchema.safeParse('url(https://example.com)').success).toBe(false);
    expect(brandColorSchema.safeParse('red').success).toBe(false);
    expect(brandColorSchema.safeParse('var(--x)').success).toBe(false);
  });

  it('accepts only design-system font identifiers', () => {
    expect(brandFontIdSchema.safeParse('playfair-display').success).toBe(true);
    expect(brandFontIdSchema.safeParse('Comic Sans; url(x)').success).toBe(false);
  });

  it('accepts HTTPS imagery with alternative text', () => {
    expect(brandImageSchema.safeParse({ src: 'https://cdn.example.com/a.png', alt: 'A' }).success).toBe(true);
    expect(brandImageSchema.safeParse({ src: 'http://cdn.example.com/a.png', alt: 'A' }).success).toBe(false);
    expect(brandImageSchema.safeParse({ src: 'javascript:alert(1)', alt: 'A' }).success).toBe(false);
    expect(brandImageSchema.safeParse({ src: 'https://cdn.example.com/a.png' }).success).toBe(false);
  });

  it('keeps navigation inside the storefront', () => {
    expect(brandNavigationSchema.safeParse([{ label: 'Shop', href: '/products' }]).success).toBe(true);
    expect(brandNavigationSchema.safeParse([{ label: 'Bad', href: 'https://evil.example' }]).success).toBe(false);
    expect(brandNavigationSchema.safeParse([{ label: 'Bad', href: 'javascript:alert(1)' }]).success).toBe(false);
  });

  it('accepts only supported section kinds and bounded references', () => {
    expect(brandSectionSchema.safeParse({ id: 'featured', kind: 'featured-products' }).success).toBe(true);
    expect(brandSectionSchema.safeParse({ id: 'x', kind: 'script' }).success).toBe(false);
    expect(brandSectionSchema.safeParse({ id: 'X', kind: 'campaign' }).success).toBe(false);
    expect(brandSectionSchema.safeParse({ id: 'x', kind: 'campaign', ctaHref: 'javascript:alert(1)' }).success).toBe(false);
    expect(brandSectionSchema.safeParse({ id: 'x', kind: 'campaign', productHandles: Array.from({ length: 13 }, (_, index) => `h${index}`) }).success).toBe(false);
  });
});

describe('brand configuration', () => {
  it('keeps the legacy fields and accepts the new merchant configuration', () => {
    const parsed = storefrontBrandConfigSchema.parse({
      name: 'Maison',
      locale: 'fr',
      voice: 'warm',
      shopperEnabled: false,
      palette: { surface: '#FAF7F2', accent: '#B8965A' },
      typography: { display: 'playfair-display', body: 'voltaire-body' },
      density: 'airy',
      messaging: { headline: 'Bonjour' },
      navigation: [{ label: 'Pièces', href: '/products' }],
      editorial: [{ slug: 'journal', title: 'Journal', body: 'Texte' }],
      sections: [{ id: 'hero', kind: 'hero', title: 'Bonjour' }],
    });
    expect(parsed.shopperEnabled).toBe(false);
    expect(parsed.sections?.[0]?.kind).toBe('hero');
  });

  it('rejects executable or unbounded content', () => {
    expect(storefrontBrandConfigSchema.safeParse({ name: 'Maison', locale: 'fr', palette: { surface: 'expression(alert(1))' } }).success).toBe(false);
    expect(storefrontBrandConfigSchema.safeParse({ name: 'Maison', locale: 'fr', sections: [{ id: 'x', kind: 'hero', title: '<script>x</script>' }] }).success).toBe(false);
    expect(storefrontBrandConfigSchema.safeParse({ name: 'Maison', locale: 'fr', editorial: [{ slug: 'x', title: 'x', body: 'x'.repeat(2000) }] }).success).toBe(false);
  });

  it('ships the Roaring 20s identity as a merchant template, not as the default', () => {
    expect(DEFAULT_BRAND_CONFIG.name).toBe('VAARG');
    expect(DEFAULT_BRAND_CONFIG.palette).toBeUndefined();
    expect(BRAND_TEMPLATES['roaring-twenties-paris'].name).toBe('Roaring 20s Paris');
    expect(storefrontBrandConfigSchema.safeParse(BRAND_TEMPLATES['roaring-twenties-paris']).success).toBe(true);
  });
});
