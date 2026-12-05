import type { ReactElement } from 'react';
import Link from 'next/link';
import type { Section } from '../lib/composition';
import type { CatalogV1ProductSummary } from '@vaarg/shared';
import { BentoFeatureCard } from '../design-system/commerce/BentoFeatureCard';
import { PriceDisplay } from './PriceDisplay';
import { t, type Locale } from '../lib/i18n';
import { CategoryTileGrid } from './CategoryTile';
import { CollectionGrid } from './CollectionCard';
import { EmptyState } from './EmptyState';
import { ErrorState } from './ErrorState';
import { ProductComparator } from './ProductComparator';
import { ProductGrid } from './ProductCard';

function CommerceGrid({
  title,
  products,
  footerHref,
  footerLabel,
}: {
  title: string;
  products: Parameters<typeof ProductGrid>[0]['products'];
  footerHref?: string | undefined;
  footerLabel?: string | undefined;
}): ReactElement {
  return (
    <>
      <div className="section__head">
        <h2>{title}</h2>
        {footerHref ? (
          <Link className="section__link" href={footerHref}>
            {footerLabel ?? t('common.viewAll')} →
          </Link>
        ) : null}
      </div>
      <ProductGrid products={products} />
    </>
  );
}

function renderSection(section: Section, featured?: CatalogV1ProductSummary, locale: Locale = 'en'): ReactElement {
  switch (section.type) {
    case 'hero':
      return (
        <div className={featured ? "atelier-opening" : "atelier-opening atelier-opening--empty"}>
          <div className="atelier-opening__intro">
            <div><p className="eyebrow">{t('home.eyebrow')}</p><h1>{section.title}</h1><p className="hero__subtitle">{section.subtitle}</p></div>
            <div className="atelier-opening__actions">
              {section.ctaHref ? <Link className="atelier-primary" href={section.ctaHref}>{section.ctaLabel ?? t('home.viewCollections')} →</Link> : <Link className="atelier-primary" href="/collections">{t('home.viewCollections')} →</Link>}
              <Link className="atelier-secondary" href="/search">{t('search.title')}</Link>
            </div>
          </div>
          {featured ? <BentoFeatureCard variant="flagship" href={`/products/${featured.handle}`} image={featured.image?.url} alt={featured.image?.altText ?? featured.title} kicker={featured.vendor} title={featured.title} price={<PriceDisplay priceMin={featured.priceMin} priceMax={featured.priceMax} />} /> : null}
        </div>
      );
    case 'category-tiles':
      return (
        <>
          <div className="section__head">
            <h2>{t('home.categoriesTitle', undefined, locale)}</h2>
            <Link className="section__link" href="/collections">
              {t('home.viewCollections', undefined, locale)} →
            </Link>
          </div>
          <CategoryTileGrid collections={section.collections} />
        </>
      );
    case 'collection-grid':
      return <CollectionGrid collections={section.collections} />;
    case 'product-grid':
      return (
        <CommerceGrid
          title={section.title}
          products={section.products}
          footerHref={section.footerHref}
          footerLabel={section.footerLabel}
        />
      );
    case 'featured-selection':
      return (
        <CommerceGrid
          title={section.title}
          products={section.products}
          footerHref={section.footerHref}
          footerLabel={section.footerLabel}
        />
      );
    case 'recommendations':
      return <ProductGrid products={section.items.map((item) => item.summary)} />;
    case 'comparison':
      return <ProductComparator comparison={section.comparison} ids={section.ids} />;
    case 'editorial':
      return (
        <>
          <div className="section__head">
            <h2>{t('home.editorialTitle', undefined, locale)}</h2>
          </div>
          <div className="editorial" data-testid="editorial">
            {section.entries.map((entry) => (
              <article key={entry.slug} data-testid="editorial-entry" className="editorial__entry">
                <h3>{entry.title}</h3>
                <p className="editorial__excerpt">{entry.excerpt}</p>
                <p>{entry.body}</p>
              </article>
            ))}
          </div>
        </>
      );
    case 'campaign':
      return (
        <div className="atelier-opening atelier-opening--empty">
          <div className="atelier-opening__intro">
            <div>
              <p className="eyebrow">{t('home.eyebrow')}</p>
              <h2>{section.title}</h2>
              <p className="hero__subtitle">{section.body}</p>
            </div>
            {section.ctaHref ? <div className="atelier-opening__actions"><Link className="atelier-primary" href={section.ctaHref}>{section.ctaLabel ?? t('common.viewAll')} →</Link></div> : null}
          </div>
        </div>
      );
    case 'bento':
      return (
        <>
          {section.title ? (
            <div className="section__head">
              <h2>{section.title}</h2>
            </div>
          ) : null}
          <div className="grid grid--tiles" data-testid="brand-bento">
            {section.products.map((product) => (
              <BentoFeatureCard key={product.id} href={`/products/${product.handle}`} image={product.image?.url} alt={product.image?.altText ?? product.title} kicker={product.vendor} title={product.title} price={<PriceDisplay priceMin={product.priceMin} priceMax={product.priceMax} />} />
            ))}
            {section.collections.map((collection) => (
              <Link key={collection.id} className="tile" href={`/collections/${collection.handle}`}>
                <span className="tile__title">{collection.title}</span>
                <span className="tile__count">{collection.productCount}</span>
              </Link>
            ))}
          </div>
        </>
      );
    case 'state-empty':
      return <EmptyState kind={section.kind} />;
    case 'state-error':
      return <ErrorState error={section.error} />;
    case 'suggestion-chips':
      return (
        <>
          {section.title ? (
            <div className="section__head">
              <h2>{section.title}</h2>
            </div>
          ) : null}
          <div className="chip-row" data-testid="suggestion-chips">
            {section.chips.map((chip) => (
              <Link key={`${chip.href}:${chip.label}`} className="chip chip--link" href={chip.href}>
                {chip.label}
              </Link>
            ))}
          </div>
        </>
      );
    case 'collection-tiles':
      return (
        <>
          {section.title ? (
            <div className="section__head">
              <h2>{section.title}</h2>
            </div>
          ) : null}
          <div className="grid grid--tiles">
            {section.collections.map((collection) => (
              <Link
                key={`${collection.slug}:${collection.title}`}
                className="tile"
                href={`/collections/${collection.slug}`}
                data-testid="adaptive-collection-tile"
              >
                <span className="tile__placeholder" aria-hidden="true" />
                <span className="tile__title">{collection.title}</span>
                <span className="tile__count">{collection.productCount}</span>
              </Link>
            ))}
          </div>
        </>
      );
    default: {
      const exhaustive: never = section;
      return exhaustive;
    }
  }
}

/** Component registry: one wrapper with stable data attributes per section. */
export function SectionRenderer({ section, featured, locale = 'en' }: { section: Section; featured?: CatalogV1ProductSummary | undefined; locale?: Locale }): ReactElement {
  return (
    <section
      className={`section section--${section.type}`}
      data-section={section.type}
      data-section-id={section.id}
    >
      {renderSection(section, featured, locale)}
    </section>
  );
}
