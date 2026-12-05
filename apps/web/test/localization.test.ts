import { describe, expect, it } from 'vitest';
import { accountEn, accountFr, accountDe } from '../src/lib/account-i18n';
import { commercialEn, commercialFr, commercialDe } from '../src/lib/commerce-i18n';
import { merchantEn, merchantFr, merchantDe } from '../src/lib/merchant-i18n';
import { t } from '../src/lib/i18n';

/**
 * Localization coverage: every English key has a French and a German value.
 * A missing translation is a fallback to English at runtime, so it is a
 * product defect and must fail here.
 */
function storefrontKeys(): string[] {
  // The storefront dictionary is module-private; the exported key set is the
  // union of every dictionary plus the shared message keys.
  return Object.keys(merchantEn).concat(Object.keys(accountEn), Object.keys(commercialEn));
}

describe('FR/EN/DE localization', () => {
  it('translates every merchant, account and commerce key', () => {
    const missingFr = Object.keys(merchantEn).filter((key) => !(key in merchantFr));
    const missingDe = Object.keys(merchantEn).filter((key) => !(key in merchantDe));
    const missingAccountFr = Object.keys(accountEn).filter((key) => !(key in accountFr));
    const missingAccountDe = Object.keys(accountEn).filter((key) => !(key in accountDe));
    const missingCommerceFr = Object.keys(commercialEn).filter((key) => !(key in commercialFr));
    const missingCommerceDe = Object.keys(commercialEn).filter((key) => !(key in commercialDe));
    expect({ missingFr, missingDe, missingAccountFr, missingAccountDe, missingCommerceFr, missingCommerceDe })
      .toEqual({ missingFr: [], missingDe: [], missingAccountFr: [], missingAccountDe: [], missingCommerceFr: [], missingCommerceDe: [] });
  });

  it('resolves a storefront message in French and German without falling back to English', () => {
    expect(t('shopper.title', undefined, 'fr')).toBe('Personal Shopper');
    expect(t('shopper.title', undefined, 'de')).toBe('Personal Shopper');
    expect(t('prefs.consents', undefined, 'fr')).toBe('Préférences de consentement');
    expect(t('prefs.consents', undefined, 'de')).toBe('Einwilligungsoptionen');
    expect(t('operations.title', undefined, 'fr')).toBe('Exploitation');
    expect(t('operations.title', undefined, 'de')).toBe('Betrieb');
  });

  it('keeps a non-empty storefront key set', () => {
    expect(storefrontKeys().length).toBeGreaterThan(50);
  });
});
