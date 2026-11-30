import type { ReactElement, ReactNode } from 'react';
import type { CatalogV1ProductSummary } from '@vaarg/shared';
import { ProductTileCard } from '../design-system/commerce/ProductTileCard';
import { AvailabilityIndicator } from './AvailabilityIndicator';
import { CompareToggle } from './CompareToggle';
import { PriceDisplay } from './PriceDisplay';

export function ProductCard({ product, note }: { product: CatalogV1ProductSummary; note?: ReactNode }): ReactElement {
  return <ProductTileCard href={`/products/${product.handle}`} image={product.image?.url} alt={product.image?.altText ?? product.title}
    kicker={product.vendor} name={product.title} subtitle={product.productType ?? undefined} note={note}
    price={<PriceDisplay priceMin={product.priceMin} priceMax={product.priceMax} />}
    availability={<AvailabilityIndicator available={product.availableForSale} />} actions={<CompareToggle id={product.id} />} />;
}
export function ProductGrid({ products }: { products: CatalogV1ProductSummary[] }): ReactElement {
  return <div className="grid grid--products">{products.map((product) => <ProductCard key={product.id} product={product} />)}</div>;
}
