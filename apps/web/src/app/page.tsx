import { Fragment, type ReactElement } from 'react';
import { AdaptiveSectionBoundary } from '../components/AdaptiveSectionBoundary';
import { AtelierOpening, AtelierSearch } from '../components/AtelierHome';
import { SectionRenderer } from '../components/SectionRenderer';
import { ShopperDock } from '../components/ShopperDock';
import { createCatalogClient } from '../lib/catalog';
import { buildHomeSections } from '../lib/composition';
import { toStorefrontError } from '../lib/errors';
import { storefrontHost } from '../lib/storefront';

export const dynamic = 'force-dynamic';
export default async function HomePage(): Promise<ReactElement> {
  let host: string;
  try { host = await storefrontHost(); }
  catch (error) { return <SectionRenderer section={{ id: 'host', type: 'state-error', error: toStorefrontError(error) }} />; }
  const client = createCatalogClient(host);
  const results = await Promise.allSettled([client.listCollections({ limit: '6' }), client.listProducts({ limit: '8', sort: 'updated-desc' })]);
  const sections = buildHomeSections({ collections: results[0], products: results[1] });
  const products = results[1].status === 'fulfilled' ? results[1].value.items : [];
  return <div className="atelier-reference flex-1 max-w-6xl w-full mx-auto pt-6 lg:pt-gutter-xl pb-28 lg:pb-40 flex flex-col gap-8 lg:gap-section">
    <AtelierOpening products={products} collections={results[0].status === 'fulfilled' ? results[0].value.items : []} />
    <AtelierSearch />
    {sections.filter((section) => section.type !== 'hero').map((section) => <Fragment key={section.id}>
      <div id={section.id === 'recent' ? 'pieces-exhibit' : undefined}><SectionRenderer section={section} /></div>
      {section.id === 'recent' ? <AdaptiveSectionBoundary /> : null}
    </Fragment>)}
    <ShopperDock />
  </div>;
}
