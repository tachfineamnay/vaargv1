import { cache } from 'react';
import { headers } from 'next/headers';
import { storefrontBrandConfigSchema, type StorefrontBrandConfig } from '@vaarg/shared';
import { parseStorefrontHost, storefrontOrigin } from './host';
import { DEFAULT_LOCALE, type Locale } from './i18n';
import { SITE_CONFIG } from './site';
import { forwardRequest } from './transport';

export { parseStorefrontHost, storefrontOrigin };

/** Resolve the storefront host for the current request (server components). */
export async function storefrontHost(): Promise<string> {
  const requestHeaders = await headers();
  return parseStorefrontHost(requestHeaders.get('host'), requestHeaders.get('x-forwarded-host'));
}

/** Presentation only. Commerce and identity continue to use the API binding. */
export function storefrontPresentation(host?: string): { name: string; locale: Locale } {
  const fallback = { name: SITE_CONFIG.name, locale: DEFAULT_LOCALE };
  const configured = process.env.STOREFRONT_PRESENTATION_JSON;
  if (!host || !configured) return fallback;
  try {
    const brands = JSON.parse(configured);
    const key = host.replace(/:\d+$/, '');
    if (!brands || !Object.hasOwn(brands, key)) return fallback;
    const brand = brands[key];
    if (typeof brand?.name !== 'string') return fallback;
    const name = brand.name.trim();
    if (!name || name.length > 60) return fallback;
    const locale = brand.locale === 'fr' || brand.locale === 'de' ? brand.locale : DEFAULT_LOCALE;
    return { name, locale };
  } catch {
    return fallback;
  }
}

export interface StorefrontPresentation {
  name: string;
  locale: Locale;
  accent?: 'gold' | 'burgundy' | 'blue';
  shopperEnabled?: boolean;
  archiveEnabled?: boolean;
  archiveGiftQuery?: string;
  archivePersonalizationQuery?: string;
  tagline?: string;
  description?: string;
  /** The complete merchant configuration (validated). */
  brand: StorefrontBrandConfig;
}

/**
 * The published brand configuration of this storefront. Drafts are never
 * served here: the API only exposes the active revision.
 */
export const requestPresentation = cache(async (): Promise<StorefrontPresentation> => {
  const host = await storefrontHost().catch(() => undefined);
  if (host) {
    try {
      const response = await forwardRequest({ method: 'GET', path: '/v1/storefront/presentation', host, timeoutMs: 1500 });
      if (response.status === 200) {
        const raw: unknown = JSON.parse(response.body);
        const candidate = (raw as { presentation?: unknown })?.presentation;
        const parsed = storefrontBrandConfigSchema.safeParse(candidate);
        if (parsed.success) {
          const brand = parsed.data;
          return {
            name: brand.name,
            locale: brand.locale,
            ...(brand.accent ? { accent: brand.accent } : {}),
            ...(brand.shopperEnabled !== undefined ? { shopperEnabled: brand.shopperEnabled } : {}),
            ...(brand.archiveEnabled !== undefined ? { archiveEnabled: brand.archiveEnabled } : {}),
            ...(brand.archiveGiftQuery ? { archiveGiftQuery: brand.archiveGiftQuery } : {}),
            ...(brand.archivePersonalizationQuery ? { archivePersonalizationQuery: brand.archivePersonalizationQuery } : {}),
            ...(brand.tagline ? { tagline: brand.tagline } : {}),
            ...(brand.description ? { description: brand.description } : {}),
            brand,
          };
        }
      }
    } catch { /* Fall back to the configured presentation if the API is unavailable. */ }
  }
  const fallback = storefrontPresentation(host);
  return {
    ...fallback,
    name: fallback.name,
    locale: fallback.locale,
    brand: { name: fallback.name, locale: fallback.locale },
  };
});
