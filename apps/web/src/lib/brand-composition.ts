import type {
  CatalogV1Collection,
  CatalogV1ProductSummary,
} from '@vaarg/shared';
import type { BrandSection, StorefrontBrandConfig } from '@vaarg/shared';
import type { EditorialEntry } from './editorial';
import type { Locale } from './i18n';
import type { Section } from './composition';

/**
 * Merchant section composition.
 *
 * The brand configuration describes the ORDER and the INTENT of the storefront
 * sections; the actual content always comes from the verified catalog and the
 * merchant's own editorial copy. Unknown references are skipped (never
 * invented) and a section without data degrades to an honest empty state.
 */

export interface BrandCompositionData {
  products: CatalogV1ProductSummary[];
  collections: CatalogV1Collection[];
  editorial?: EditorialEntry[];
}

/** Merchant editorial entries in the storefront editorial shape. */
export function brandEditorialEntries(config: StorefrontBrandConfig): EditorialEntry[] {
  return (config.editorial ?? []).map((entry) => ({
    slug: entry.slug,
    title: entry.title,
    excerpt: entry.body.length > 180 ? `${entry.body.slice(0, 177)}…` : entry.body,
    body: entry.body,
  }));
}

/**
 * The default composition of a configuration that does not declare a plan:
 * the merchant identity first, then the catalog and their own editorial copy.
 */
function defaultPlan(config: StorefrontBrandConfig): BrandSection[] {
  return [
    {
      id: 'hero',
      kind: 'hero',
      title: config.messaging?.headline ?? config.name,
      subtitle: config.messaging?.subheadline ?? config.tagline ?? '',
      ...(config.messaging?.announcement ? { ctaLabel: config.messaging.announcement, ctaHref: '/collections' } : {}),
    },
    { id: 'featured', kind: 'featured-products', title: '', productHandles: [] },
    { id: 'collections', kind: 'collections', title: '', collectionHandles: [] },
    { id: 'editorial', kind: 'editorial', title: '' },
  ];
}

function byHandles<T extends { handle: string }>(items: readonly T[], handles: readonly string[] | undefined): T[] {
  if (!handles?.length) return [];
  const index = new Map(items.map((item) => [item.handle, item]));
  return handles.map((handle) => index.get(handle)).filter((item): item is T => Boolean(item));
}

/** Compose the storefront sections declared by the merchant configuration. */
export function buildBrandSections(
  config: StorefrontBrandConfig,
  data: BrandCompositionData,
  locale: Locale = 'en',
): Section[] {
  const sections: Section[] = [];
  const messaging = config.messaging;
  const plan = config.sections?.length ? config.sections : defaultPlan(config);
  for (const section of plan) {
    switch (section.kind) {
      case 'hero': {
        sections.push({
          id: section.id,
          type: 'hero',
          title: section.title ?? messaging?.headline ?? config.name,
          subtitle: section.subtitle ?? messaging?.subheadline ?? config.tagline ?? '',
          ...(section.ctaLabel ? { ctaLabel: section.ctaLabel } : {}),
          ...(section.ctaHref ? { ctaHref: section.ctaHref } : {}),
        });
        break;
      }
      case 'featured-products': {
        // No handles means "the merchant's current selection": real catalog data.
        const selected = section.productHandles?.length
          ? byHandles(data.products, section.productHandles)
          : data.products.slice(0, 12);
        sections.push({
          id: section.id,
          type: 'product-grid',
          title: section.title ?? '',
          products: selected,
          footerHref: '/products',
        });
        break;
      }
      case 'collections': {
        const selected = section.collectionHandles?.length
          ? byHandles(data.collections, section.collectionHandles)
          : data.collections.slice(0, 12);
        sections.push({ id: section.id, type: 'collection-grid', collections: selected });
        break;
      }
      case 'editorial': {
        const entries = data.editorial ?? [];
        const selected = section.editorialSlugs?.length
          ? entries.filter((entry) => section.editorialSlugs?.includes(entry.slug))
          : entries;
        sections.push({ id: section.id, type: 'editorial', entries: selected });
        break;
      }
      case 'recommendations': {
        // Real catalog products selected by the merchant. The adaptive
        // recommendations surface keeps its own provider-backed relations.
        const selected = section.productHandles?.length
          ? byHandles(data.products, section.productHandles)
          : data.products.slice(0, 12);
        sections.push({
          id: section.id,
          type: 'product-grid',
          title: section.title ?? '',
          products: selected,
          footerHref: '/products',
        });
        break;
      }
      case 'campaign': {
        sections.push({
          id: section.id,
          type: 'campaign',
          title: section.title ?? messaging?.headline ?? '',
          body: section.subtitle ?? messaging?.subheadline ?? '',
          ...(section.ctaLabel ? { ctaLabel: section.ctaLabel } : {}),
          ...(section.ctaHref ? { ctaHref: section.ctaHref } : {}),
        });
        break;
      }
      case 'bento': {
        const selected = byHandles(data.products, section.productHandles).slice(0, 6);
        sections.push({
          id: section.id,
          type: 'bento',
          title: section.title ?? '',
          products: selected,
          collections: byHandles(data.collections, section.collectionHandles).slice(0, 3),
        });
        break;
      }
      default:
        break;
    }
  }
  void locale;
  return sections;
}
