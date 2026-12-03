import { describe, expect, it } from 'vitest';
import { parseWooCommerceStoreSettings } from '../src/commerce/woocommerce.js';

describe('WooCommerce store settings', () => {
  it('reads the provider currency and base country without inventing a market', () => {
    expect(parseWooCommerceStoreSettings([
      { id: 'woocommerce_currency', value: 'EUR' },
      { id: 'woocommerce_default_country', value: 'FR:75' },
    ])).toEqual({ currency: 'EUR', country: 'FR' });
  });

  it('rejects missing, ambiguous or malformed settings', () => {
    const currency = { id: 'woocommerce_currency', value: 'EUR' };
    const country = { id: 'woocommerce_default_country', value: 'FR' };
    expect(() => parseWooCommerceStoreSettings([currency])).toThrow();
    expect(() => parseWooCommerceStoreSettings([currency, currency, country])).toThrow();
    expect(() => parseWooCommerceStoreSettings([currency, { ...country, value: 'invalid' }])).toThrow();
  });
});
