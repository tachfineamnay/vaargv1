import { headers } from 'next/headers';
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

export async function requestPresentation(): Promise<{ name: string; locale: Locale; accent?: 'gold' | 'burgundy' | 'blue'; shopperEnabled?: boolean }> {
  const host = await storefrontHost().catch(() => undefined);
  if (host) {
    try {
      const response = await forwardRequest({ method: 'GET', path: '/v1/storefront/presentation', host, timeoutMs: 1500 });
      if (response.status === 200) {
        const data: unknown = JSON.parse(response.body);
        const presentation = (data as { presentation?: { name?: unknown; locale?: unknown; accent?: unknown; shopperEnabled?: unknown } })?.presentation;
        if (typeof presentation?.name === 'string' && presentation.name.length > 0 && presentation.name.length <= 60 && (presentation.locale === 'en' || presentation.locale === 'fr' || presentation.locale === 'de')) {
          const accent = presentation.accent === 'gold' || presentation.accent === 'burgundy' || presentation.accent === 'blue' ? presentation.accent : undefined;
          return { name: presentation.name, locale: presentation.locale, ...(accent ? { accent } : {}), ...(typeof presentation.shopperEnabled === 'boolean' ? { shopperEnabled: presentation.shopperEnabled } : {}) };
        }
      }
    } catch { /* Fall back to the configured presentation if the API is unavailable. */ }
  }
  return storefrontPresentation(host);
}
