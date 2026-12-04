import type { ReactElement } from 'react';
import Link from 'next/link';
import type { CatalogV1ProductSummary, CatalogV1Collection } from '@vaarg/shared';
import { BentoFeatureCard } from '../design-system/commerce/BentoFeatureCard';
import { PriceDisplay } from './PriceDisplay';
import { PersonalShopperTrigger } from './PersonalShopperDrawer';
import { SearchInput } from './SearchInput';
import { t, type Locale } from '../lib/i18n';
import { CommerceText } from './CommerceText';
import { AtelierIcon } from '../design-system/primitives/AtelierIcon';

function Piece({ product, flagship = false }: { product: CatalogV1ProductSummary; flagship?: boolean }): ReactElement {
  return <BentoFeatureCard variant={flagship ? 'flagship' : 'compact'} href={`/products/${product.handle}`}
    image={product.image?.url} alt={product.image?.altText ?? product.title} kicker={product.vendor} title={product.title}
    price={<PriceDisplay priceMin={product.priceMin} priceMax={product.priceMax} />} />;
}

/** Atelier opening: reference layout, populated only with catalog responses. */
export function AtelierOpening({ products, collections, brandName, tagline, description, locale = 'en', shopperEnabled = true }: { products: CatalogV1ProductSummary[]; collections: CatalogV1Collection[]; brandName: string; tagline?: string | undefined; description?: string | undefined; locale?: Locale; shopperEnabled?: boolean }): ReactElement {
  const [flagship, ...pieces] = products;
  return <section aria-label={t('home.eyebrow', undefined, locale)} data-section="hero" data-section-id="hero" className="grid grid-cols-12 gap-4 sm:gap-gutter-lg items-stretch">
    <div className={`col-span-12 ${flagship ? 'lg:col-span-6' : ''} py-2 sm:py-gutter-lg pr-0 lg:pr-gutter-xl flex flex-col justify-between gap-6 sm:gap-8 border-b border-light-outline-variant lg:border-b-0`}>
      <div className="flex flex-col gap-4 sm:gap-5">
        <div className="flex flex-wrap items-center gap-3"><span className="font-mono text-mono-sm text-light-on-surface-variant tracking-wider">{brandName}</span><span className="h-px w-12 bg-champagne" aria-hidden="true" /><span className="font-label text-label-md text-light-on-surface-variant uppercase tracking-widest">{t('home.eyebrow', undefined, locale)}</span></div>
        <h1 className="font-display text-[36px] leading-[42px] sm:text-display-lg font-bold text-espresso text-balance">{tagline ?? <><CommerceText messageKey="home.manifesto" /> <em className="italic text-burgundy font-semibold"><CommerceText messageKey="home.manifestoEmphasis" /></em></>}</h1>
        <p className="font-body text-body-lg text-light-on-surface-variant text-pretty max-w-lg">{description ?? <CommerceText messageKey={shopperEnabled ? 'home.intro' : 'home.introBrowse'} />}</p>
      </div>
      <div className="flex flex-col gap-4 sm:gap-5 pt-5 sm:pt-6 border-t border-light-outline-variant">
        <div className="flex flex-wrap items-center gap-4"><a href="#pieces-exhibit" className="inline-flex items-center gap-2.5 px-6 py-3 rounded-full bg-espresso text-ivory font-label text-label-lg hover:bg-light-secondary transition-colors"><CommerceText messageKey="home.explore" /> ↓</a><PersonalShopperTrigger editorial /></div>
        <nav className="atelier-editorial-index" aria-label={t('home.eyebrow', undefined, locale)}>
          {collections.map((collection) => <Link key={collection.id} href={`/collections/${collection.handle}`}>{collection.title}</Link>)}
          <Link href="/products"><CommerceText messageKey="nav.products" /></Link>
          <Link href="/compare"><CommerceText messageKey="nav.compare" /></Link>
          <Link href="/account"><CommerceText messageKey="account.title" /></Link>
          {shopperEnabled ? <Link href="/salon-prive">Salon Privé</Link> : null}
        </nav>
      </div>
    </div>
    {flagship ? <div className="col-span-12 lg:col-span-6 flex"><div className="w-full"><Piece product={flagship} flagship /></div></div> : null}
    {collections.length ? <div id="exploration-bento" className="col-span-12 lg:col-span-4 rounded-xl bg-light-surface-container-low p-gutter-lg flex flex-col justify-between gap-5 border border-light-outline-variant">
      <div className="atelier-gift-intro"><div className="atelier-gift-title"><span className="font-label text-label-md text-light-secondary uppercase tracking-widest"><CommerceText messageKey="home.giftEyebrow" /></span><AtelierIcon name="gift" /></div><h2 className="font-headline text-headline-lg font-semibold text-espresso mt-1"><CommerceText messageKey="home.categoriesTitle" /></h2><p><CommerceText messageKey={shopperEnabled ? 'home.giftIntro' : 'home.giftIntroBrowse'} /></p></div>
      <div className="flex flex-wrap gap-2">{collections.map((collection) => <Link key={collection.id} href={`/collections/${collection.handle}`} className="px-3.5 py-1.5 rounded-full border border-light-outline-variant bg-ivory text-espresso font-label text-label-md">{collection.title}</Link>)}</div><PersonalShopperTrigger editorial />
    </div> : null}
    {[pieces.slice(0, 2), pieces.slice(2, 4)].map((column, index) => column.length ? <div key={index} className={collections.length ? "col-span-6 lg:col-span-4 flex flex-col gap-3.5 sm:gap-gutter-lg" : "col-span-6 flex flex-col gap-3.5 sm:gap-gutter-lg"}>{column.map((piece) => <Piece key={piece.id} product={piece} />)}</div> : null)}
  </section>;
}

export function AtelierSearch(): ReactElement {
  return <section id="decouverte-guidee" className="rounded-xl bg-light-surface-container-low border border-light-outline-variant p-4 sm:p-gutter-lg flex flex-col gap-4">
    <div><span className="font-label text-label-md text-light-secondary uppercase tracking-widest"><CommerceText messageKey="search.title" /></span><h2 className="font-headline text-headline-md font-semibold text-espresso mt-0.5"><CommerceText messageKey="search.placeholder" /></h2></div>
    <SearchInput action="/search" />
  </section>;
}
