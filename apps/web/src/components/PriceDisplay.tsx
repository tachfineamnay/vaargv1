'use client';

import type { ReactElement } from 'react';
import type { CatalogV1Price } from '@vaarg/shared';
import { useCommerceI18n } from './useCommerceI18n';

export function PriceDisplay({
  priceMin,
  priceMax,
  compareAtPrice,
}: {
  priceMin?: CatalogV1Price | null | undefined;
  priceMax?: CatalogV1Price | null | undefined;
  compareAtPrice?: CatalogV1Price | null | undefined;
}): ReactElement | null {
  const { t, formatMoney } = useCommerceI18n();
  if (!priceMin && !priceMax) return null;
  let text: string;
  if (priceMin && priceMax) {
    text =
      priceMin.amount === priceMax.amount && priceMin.currencyCode === priceMax.currencyCode
        ? formatMoney(priceMin)
        : `${formatMoney(priceMin)} – ${formatMoney(priceMax)}`;
  } else {
    const single = priceMin ?? priceMax;
    if (!single) return null;
    text = formatMoney(single);
  }
  return (
    <p className="price" data-testid="price">
      <span className="price__current">{text}</span>
      {compareAtPrice ? (
        <span className="price__was">
          {t('product.compareAt')} {formatMoney(compareAtPrice)}
        </span>
      ) : null}
    </p>
  );
}
