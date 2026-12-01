import type { ReactElement } from 'react';
import Link from 'next/link';
import type { CatalogV1Comparison } from '@vaarg/shared';
import { CatalogStatus } from '../../components/CatalogStatus';
import { CompareSync } from '../../components/CompareSync';
import { CommerceText } from '../../components/CommerceText';
import { ComparatorStudio } from '../../components/ComparatorStudio';
import { EmptyState } from '../../components/EmptyState';
import { ErrorState } from '../../components/ErrorState';
import { ProductComparator } from '../../components/ProductComparator';
import { createCatalogClient } from '../../lib/catalog';
import { toStorefrontError } from '../../lib/errors';
import { t } from '../../lib/i18n';
import { storefrontHost } from '../../lib/storefront';

export const dynamic = 'force-dynamic';

function parseCompareIds(raw: string): string[] {
  return [...new Set(raw.split(',').map((entry) => entry.trim()).filter(Boolean))].slice(0, 4);
}

export default async function ComparePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const raw = await searchParams;
  const ids = parseCompareIds(typeof raw.ids === 'string' ? raw.ids : '');
  const retryHref = ids.length >= 2 ? `/compare?ids=${encodeURIComponent(ids.join(','))}` : '/compare';

  const head = (
    <section className="page-head studio-intro">
      <div><p className="studio-intro__eyebrow">VAARG · <CommerceText messageKey="home.eyebrow" /></p><h1><CommerceText messageKey="compare.title" /></h1><p className="page-head__text"><CommerceText messageKey="compare.intro" /></p></div>
      <div className="studio-intro__actions"><Link className="atelier-secondary" href="/products"><CommerceText messageKey="nav.products" /></Link><Link className="atelier-primary" href="/salon-prive">Salon Privé</Link></div>
    </section>
  );

  if (ids.length < 2) {
    return (
      <>
        {head}
        <EmptyState kind="compareFew" actionHref="/products" actionLabel={t('common.viewAll')} />
      </>
    );
  }

  let host: string;
  try {
    host = await storefrontHost();
  } catch (error) {
    return (
      <>
        {head}
        <ErrorState error={toStorefrontError(error)} retryHref={retryHref} />
      </>
    );
  }
  let comparison: CatalogV1Comparison;
  const client = createCatalogClient(host);
  try {
    comparison = await client.compareProducts(ids);
  } catch (error) {
    return (
      <>
        {head}
        <ErrorState error={toStorefrontError(error)} retryHref={retryHref} />
      </>
    );
  }
  const summaries = comparison.products.flatMap((entry) => entry.summary ? [entry.summary] : []);
  const details = await Promise.allSettled(summaries.map((summary) => client.getProduct(summary.handle)));
  const products = details.flatMap((result, index) => result.status === 'fulfilled' && result.value.summary.id === summaries[index]?.id
    ? [{ productId: result.value.summary.id, title: result.value.summary.title, variants: result.value.variants.map(({ id, title, availableForSale }) => ({ id, title, availableForSale })) }]
    : []);
  const lookupUnavailable = details.some((result, index) => result.status === 'rejected' || result.value.summary.id !== summaries[index]?.id);
  return (
    <>
      {head}
      <CompareSync ids={ids} />
      <section className="studio-comparison" aria-labelledby="comparison-heading">
        <div className="section__head"><h2 id="comparison-heading"><CommerceText messageKey="compare.title" /></h2><CatalogStatus status={comparison.status} completedAt={comparison.completedAt} /></div>
        <ProductComparator comparison={comparison} ids={ids} />
      </section>
      <ComparatorStudio products={products} lookupUnavailable={lookupUnavailable} />
    </>
  );
}
