import { Fragment, type ReactElement } from 'react';
import { AdaptiveSectionBoundary } from '../components/AdaptiveSectionBoundary';
import { AtelierOpening, AtelierSearch } from '../components/AtelierHome';
import { SectionRenderer } from '../components/SectionRenderer';
import { createCatalogClient } from '../lib/catalog';
import { buildHomeSections } from '../lib/composition';
import { brandEditorialEntries, buildBrandSections } from '../lib/brand-composition';
import { toStorefrontError } from '../lib/errors';
import { requestPresentation, storefrontHost } from '../lib/storefront';

export const dynamic = 'force-dynamic';
export default async function HomePage(): Promise<ReactElement> {
  let host: string;
  try { host = await storefrontHost(); }
  catch (error) { return <SectionRenderer section={{ id: 'host', type: 'state-error', error: toStorefrontError(error) }} />; }
  const client = createCatalogClient(host);
  const [results, presentation] = await Promise.all([Promise.allSettled([client.listCollections({ limit: '6' }), client.listProducts({ limit: '8', sort: 'updated-desc' })]), requestPresentation()]);
  const products = results[1].status === 'fulfilled' ? results[1].value.items : [];
  const collections = results[0].status === 'fulfilled' ? results[0].value.items : [];
  // A merchant section plan replaces the default composition; every section
  // still resolves against the verified catalog and the merchant's own copy.
  // A configuration without a plan keeps the platform's default composition.
  const merchantSections = presentation.brand.sections?.length
    ? buildBrandSections(presentation.brand, {
      products,
      collections,
      editorial: brandEditorialEntries(presentation.brand),
    }, presentation.locale)
    : [];
  const sections = merchantSections.length
    ? merchantSections
    : buildHomeSections({ collections: results[0], products: results[1] }, presentation.locale);
  return <div className="atelier-reference flex-1 max-w-6xl w-full mx-auto pt-6 lg:pt-gutter-xl pb-28 lg:pb-40 flex flex-col gap-8 lg:gap-section">
    {merchantSections.length
      ? sections.map((section) => <Fragment key={section.id}>
        <div id={section.id === 'recent' ? 'pieces-exhibit' : undefined}><SectionRenderer section={section} locale={presentation.locale} featured={products[0]} /></div>
        {section.id === 'recent' ? <AdaptiveSectionBoundary /> : null}
      </Fragment>)
      : <>
        <AtelierOpening brandName={presentation.name} tagline={presentation.tagline} description={presentation.description} locale={presentation.locale} shopperEnabled={presentation.shopperEnabled !== false} products={products} collections={collections} />
        <AtelierSearch />
        {sections.filter((section) => section.type !== 'hero').map((section) => <Fragment key={section.id}>
          <div id={section.id === 'recent' ? 'pieces-exhibit' : undefined}><SectionRenderer section={section} locale={presentation.locale} /></div>
          {section.id === 'recent' ? <AdaptiveSectionBoundary /> : null}
        </Fragment>)}
      </>}
  </div>;
}
