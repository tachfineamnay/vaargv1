import type { ReactElement } from 'react';
import Link from 'next/link';
import { EmptyState, emptyKindForStatus } from '../../components/EmptyState';
import { ErrorState } from '../../components/ErrorState';
import { ProductGrid } from '../../components/ProductCard';
import { PriceDisplay } from '../../components/PriceDisplay';
import { BentoFeatureCard } from '../../design-system/commerce/BentoFeatureCard';
import { createCatalogClient } from '../../lib/catalog';
import { toStorefrontError } from '../../lib/errors';
import { requestPresentation, storefrontHost } from '../../lib/storefront';
import { t } from '../../lib/i18n';

export const dynamic = 'force-dynamic';
/** Reference archive composition with bounded, verified catalog search results. */
export default async function CoffreArchivesPage(): Promise<ReactElement> {
  let host: string;
  try { host = await storefrontHost(); }
  catch (error) { return <ErrorState error={toStorefrontError(error)} />; }
  const client = createCatalogClient(host);
  const { locale, archiveGiftQuery, archivePersonalizationQuery } = await requestPresentation();
  const searches = await Promise.allSettled([
    client.experienceSearch({ q: archiveGiftQuery ?? 'coffret cadeau', mode: 'lexical', limit: '8' }),
    client.experienceSearch({ q: archivePersonalizationQuery ?? 'personnalisation', mode: 'lexical', limit: '8' }),
  ]);
  const labels = [t('archive.gifts', undefined, locale), t('archive.personalization', undefined, locale)];
  const featured = searches[0].status === 'fulfilled' ? searches[0].value.items[0] : undefined;
  return <div className="flex-1 max-w-6xl w-full mx-auto pt-gutter-xl pb-20 flex flex-col gap-section">
    <section className="flex flex-col gap-6 border-b border-light-outline-variant pb-6">
      <div className="flex flex-wrap items-end justify-between gap-4"><div className="flex flex-col gap-2">
        <span className="font-mono text-mono-sm text-light-on-surface-variant uppercase tracking-wider">Coffre d’Archives</span>
        <h1 className="font-display text-[36px] leading-[42px] sm:text-display-lg font-bold text-espresso text-balance">{t('archive.title', undefined, locale)}</h1>
      </div><p className="font-body text-body-md text-light-on-surface-variant max-w-md">{t('archive.description', undefined, locale)}</p></div>
      <Link href="/collections" className="atelier-primary self-start">{t('home.viewCollections', undefined, locale)} →</Link>
    </section>
    {featured ? <section aria-label={t('archive.gifts', undefined, locale)} className="grid grid-cols-12 gap-gutter-lg items-stretch">
      <div className="col-span-12 lg:col-span-7"><BentoFeatureCard variant="flagship" href={`/products/${featured.handle}`} image={featured.image?.url} alt={featured.image?.altText ?? featured.title} kicker={featured.vendor} title={featured.title} price={<PriceDisplay priceMin={featured.priceMin} priceMax={featured.priceMax} />} /></div>
      <div className="col-span-12 lg:col-span-5 rounded-xl bg-light-surface-container-low border border-light-outline-variant p-gutter-xl flex flex-col justify-between gap-6"><div className="flex flex-col gap-3"><span className="font-label text-label-md text-light-on-surface-variant uppercase tracking-widest">{featured.vendor}</span><h2 className="font-headline text-headline-lg font-semibold text-espresso">{featured.title}</h2>{featured.productType ? <p>{featured.productType}</p> : null}<PriceDisplay priceMin={featured.priceMin} priceMax={featured.priceMax} /></div><Link href={`/products/${featured.handle}`} className="atelier-primary self-start">{t('product.viewDetails', undefined, locale)} →</Link></div>
    </section> : null}
    {searches.map((result, index) => <section key={index} className="flex flex-col gap-gutter-lg">
      <h2 className="font-display text-headline-lg text-espresso">{labels[index]}</h2>
      {result.status === 'rejected' ? <ErrorState error={toStorefrontError(result.reason)} /> : result.value.items.length ? <ProductGrid products={result.value.items} /> : <EmptyState kind={emptyKindForStatus(result.value.catalogStatus === 'OK' ? 'FRESH' : result.value.catalogStatus ?? 'NOT_SYNCED')} />}
    </section>)}
  </div>;
}
