'use client';
import { useOptionalCart } from './CartProvider';
import { t, formatMoney, DEFAULT_LOCALE, type MessageKey } from '../lib/i18n';
export function useCommerceI18n() {
  const locale = useOptionalCart()?.locale ?? DEFAULT_LOCALE;
  return {
    locale,
    statusText: (status: string) => {
      const keys: Record<string, MessageKey> = {
        READY: 'config.ready',
        EMPTY: 'cart.empty',
        UNKNOWN: 'cart.unknown',
        STALE: 'config.stale',
        PRICE_CHANGED: 'cart.price',
        STOCK_CHANGED: 'cart.stock',
        QUANTITY_INVALID: 'cart.stock',
        EXPIRED: 'config.stale',
      };
      return t(keys[status] ?? 'cart.unavailable', undefined, locale);
    },
    t: (key: MessageKey, params?: Record<string, string | number>) => t(key, params, locale),
    formatMoney: (money: { amount: string; currencyCode: string }) => formatMoney(money, locale),
  };
}
