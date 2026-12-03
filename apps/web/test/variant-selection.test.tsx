import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { CatalogV1Variant } from '@vaarg/shared';
import { VariantSelector } from '../src/components/VariantSelector';

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));

const variant = (id: string, title: string, amount: string, availableForSale: boolean): CatalogV1Variant => ({
  id, title, sku: null, selectedOptions: [], availableForSale, quantityAvailable: null,
  currentlyNotInStock: !availableForSale, price: { amount, currencyCode: 'EUR' }, compareAtPrice: null, image: null, position: 0,
});

it('selects an available optionless variant and allows choosing the others', () => {
  const html = renderToString(<VariantSelector productId="woo://product/1" options={[]} variants={[
    variant('woo://variant/1', 'Small', '10', false), variant('woo://variant/2', 'Large', '20', true),
  ]} productPriceMin={null} productPriceMax={null} productAvailable pathname="/products/bag" baseSearch="" />);
  expect(html).toContain('Small');
  expect(html).toContain('Large');
  expect(html).toContain('€20.00');
});
