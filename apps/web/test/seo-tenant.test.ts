import { describe, expect, it } from 'vitest';
import { tenantOrigin, storefrontMetadata, productJsonLd, organizationJsonLd } from '../src/lib/seo';

describe('tenant-specific SEO', () => {
  it('builds the canonical and hreflang alternates from the verified tenant origin', () => {
    const metadata = storefrontMetadata({
      title: 'Maison — Atelier',
      description: 'Pièces gravées',
      path: '/products/atelier',
      origin: tenantOrigin('maison.example.com'),
      locale: 'fr',
    });
    expect(metadata.alternates?.canonical).toBe('https://maison.example.com/products/atelier');
    const languages = metadata.alternates?.languages as Record<string, string>;
    expect(languages['x-default']).toBe('https://maison.example.com/products/atelier');
    expect(languages.fr).toBe('https://maison.example.com/products/atelier');
    expect(languages.de).toBe('https://maison.example.com/products/atelier');
  });

  it('never invents a canonical when the tenant host is unknown', () => {
    const metadata = storefrontMetadata({ title: 'Maison', path: '/products/atelier', origin: tenantOrigin(null) });
    expect(metadata.alternates).toBeUndefined();
  });

  it('keeps commercial structured data to the verified fields', () => {
    const jsonLd = JSON.parse(productJsonLd({
      title: 'Gravure',
      price: '120',
      currency: 'EUR',
      available: true,
      url: 'https://maison.example.com/products/gravure',
      sku: 'SKU-1',
      brand: 'Maison',
    }));
    expect(jsonLd['@type']).toBe('Product');
    expect(jsonLd.offers).toMatchObject({ price: '120', priceCurrency: 'EUR', availability: 'https://schema.org/InStock' });
    expect(jsonLd.offers.price).not.toContain('url(');
    const organization = JSON.parse(organizationJsonLd({ name: 'Maison', origin: 'https://maison.example.com' }));
    expect(organization[0]).toMatchObject({ '@type': 'Organization', url: 'https://maison.example.com' });
    expect(organization[1]).toMatchObject({ '@type': 'WebSite' });
  });
});
