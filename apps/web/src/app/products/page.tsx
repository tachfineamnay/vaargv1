import type { ReactElement } from 'react';
import Link from 'next/link';
import { CatalogStatus } from '../../components/CatalogStatus';
import { CollectionGrid } from '../../components/CollectionCard';
import { CommerceText } from '../../components/CommerceText';
import { EmptyState, emptyKindForStatus } from '../../components/EmptyState';
import { ErrorState } from '../../components/ErrorState';
import { FilterPanel } from '../../components/FilterPanel';
import { PaginationControl } from '../../components/PaginationControl';
import { ProductGrid } from '../../components/ProductCard';
import { createCatalogClient } from '../../lib/catalog';
import { toStorefrontError } from '../../lib/errors';
import {
  currentListSearch,
  hasPreviousPage,
  nextPageListSearch,
  parseListParams,
  previousPageListSearch,
  type ListParams,
} from '../../lib/params';
import { requestPresentation, storefrontHost } from '../../lib/storefront';

export const dynamic = 'force-dynamic';

export default async function ProductsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const params: ListParams = parseListParams(await searchParams, 'products');
  const retryHref = `/products${currentListSearch(params)}`;
  let host: string;
  try {
    host = await storefrontHost();
  } catch (error) {
    return <ErrorState error={toStorefrontError(error)} retryHref={retryHref} />;
  }
  const client = createCatalogClient(host);
  const [listResult, filtersResult, collectionsResult, presentationResult] = await Promise.allSettled([
    client.listProducts(params.api),
    client.getFilters(params.api.collection ? { collection: params.api.collection } : undefined),
    client.listCollections({ limit: '6' }),
    requestPresentation(),
  ]);
  if (listResult.status === 'rejected') {
    return <ErrorState error={toStorefrontError(listResult.reason)} retryHref={retryHref} />;
  }
  const data = listResult.value;
  const filters = filtersResult.status === 'fulfilled' ? filtersResult.value : null;
  const nextHref = data.nextCursor ? `/products${nextPageListSearch(params, data.nextCursor)}` : null;
  const prevHref = hasPreviousPage(params) ? `/products${previousPageListSearch(params)}` : null;

  return (
    <>
      <section className="page-head studio-intro">
        <div><p className="studio-intro__eyebrow">{presentationResult.status === 'fulfilled' ? presentationResult.value.name : ''} · <CommerceText messageKey="home.eyebrow" /></p><h1><CommerceText messageKey="catalogue.editorialTitle" /></h1><p className="page-head__text"><CommerceText messageKey="catalog.intro" /></p></div>
        <div className="studio-intro__actions"><Link className="atelier-secondary" href="/collections"><CommerceText messageKey="nav.collections" /></Link><Link className="atelier-primary" href="/compare"><CommerceText messageKey="compare.title" /></Link></div>
      </section>
      {collectionsResult.status === 'fulfilled' && collectionsResult.value.items.length > 0 ? (
        <section className="catalogue-universes" aria-labelledby="catalogue-universes-title">
          <div className="section__head"><div><p className="studio-intro__eyebrow"><CommerceText messageKey="catalogue.craft" /></p><h2 id="catalogue-universes-title"><CommerceText messageKey="catalogue.universes" /></h2></div><Link className="section__link" href="/collections"><CommerceText messageKey="common.viewAll" /></Link></div>
          <CollectionGrid collections={collectionsResult.value.items} />
        </section>
      ) : null}
      <div className="page-layout">
        <aside className="page-layout__aside">
          <FilterPanel
            action="/products"
            params={params}
            filters={filters}
            filtersUnavailable={filtersResult.status === 'rejected'}
          />
        </aside>
        <div className="page-layout__main">
          {data.items.length === 0 ? (
            <EmptyState kind={emptyKindForStatus(data.status)} />
          ) : (
            <>
              <CatalogStatus status={data.status} completedAt={data.completedAt} />
              <ProductGrid products={data.items} />
              <PaginationControl previousHref={prevHref} nextHref={nextHref} />
            </>
          )}
        </div>
      </div>
    </>
  );
}
