import type { Metadata } from 'next';
import { storefrontOrigin } from './host';

/**
 * SEO helpers.
 *
 * Canonical URLs, hreflang alternates and structured data are always built
 * from the VERIFIED tenant origin (the request host the API resolves to a
 * store). A global `APP_BASE_URL` is never used for tenant URLs: it would
 * publish another store's canonicals. The platform base URL is only used for
 * the platform's own surfaces (the merchant studio and the health routes).
 */

/** The verified tenant origin for a request host. */
export function tenantOrigin(host: string | null | undefined): string | null {
  if (!host) return null;
  try {
    return storefrontOrigin(host.trim().toLowerCase());
  } catch {
    return null;
  }
}

/** The platform origin (non-tenant surfaces only). */
export function absoluteBaseUrl(): string | null {
  const base = process.env.APP_BASE_URL;
  if (!base) return null;
  try {
    return new URL(base).origin;
  } catch {
    return null;
  }
}

export type SeoLocale = 'en' | 'fr' | 'de';

const LOCALES: readonly SeoLocale[] = ['en', 'fr', 'de'];

/** hreflang alternates for a path, including `x-default`. */
export function alternateLanguages(origin: string, path: string, locale: SeoLocale): Record<string, string> {
  const languages: Record<string, string> = { 'x-default': new URL(path, origin).toString() };
  for (const candidate of LOCALES) {
    languages[candidate] = new URL(path, origin).toString();
  }
  void locale;
  return languages;
}

/**
 * Page metadata for a storefront route: canonical URL, hreflang alternates and
 * social metadata, all tenant-specific.
 */
export function storefrontMetadata(options: {
  title?: string;
  description?: string;
  path?: string;
  origin: string | null;
  locale?: SeoLocale;
  noIndex?: boolean;
}): Metadata {
  const metadata: Metadata = {};
  if (options.title) metadata.title = options.title;
  if (options.description) metadata.description = options.description;
  const origin = options.origin;
  if (origin && options.path) {
    const canonical = new URL(options.path, origin).toString();
    metadata.alternates = {
      canonical,
      languages: alternateLanguages(origin, options.path, options.locale ?? 'en'),
    };
  }
  if (options.noIndex) metadata.robots = { index: false, follow: false };
  if (options.title) metadata.openGraph = { title: options.title, ...(options.description ? { description: options.description } : {}) };
  return metadata;
}

/**
 * Product structured data — commercial fields only when the verified catalog
 * actually provides them; no invented ratings or reviews.
 */
export function productJsonLd(input: {
  title: string;
  description?: string;
  image?: string | null;
  price?: string | null;
  currency?: string | null;
  available: boolean;
  url?: string | null;
  sku?: string | null;
  brand?: string | null;
}): string {
  const product: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: input.title,
  };
  if (input.description) product.description = input.description;
  if (input.image) product.image = [input.image];
  if (input.url) product.url = input.url;
  if (input.sku) product.sku = input.sku;
  if (input.brand) product.brand = { '@type': 'Brand', name: input.brand };
  if (input.price && input.currency) {
    product.offers = {
      '@type': 'Offer',
      price: input.price,
      priceCurrency: input.currency,
      availability: input.available ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      ...(input.url ? { url: input.url } : {}),
    };
  }
  return JSON.stringify(product).replace(/</g, '\\u003c');
}

/**
 * Organization and website structured data for the storefront root, built
 * from the tenant identity (no invented contact data).
 */
export function organizationJsonLd(input: { name: string; origin: string; description?: string; logo?: string | null }): string {
  const organization: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: input.name,
    url: input.origin,
  };
  if (input.description) organization.description = input.description;
  if (input.logo) organization.logo = input.logo;
  const website: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: input.name,
    url: input.origin,
  };
  return JSON.stringify([organization, website]).replace(/</g, '\\u003c');
}
