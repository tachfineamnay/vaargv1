import Link from 'next/link';
import type { CatalogV1Collection } from '@vaarg/shared';
import { AtelierBadge } from '../primitives/Badge';
import { AtelierImage } from '../primitives/AtelierImage';
import { CommerceText } from '../../components/CommerceText';

/** The reference universe card, populated only with catalog collection fields. */
export function UniverseEditorialCard({ collection }: { collection: CatalogV1Collection }) {
  const href = `/collections/${collection.handle}`;
  return (
    <article className="universe-card rounded-xl overflow-hidden border border-light-outline-variant flex flex-col bg-light-surface-container-low" data-testid="collection-card">
      <Link href={href} className="universe-card__media relative h-44 bg-espresso overflow-hidden">
        {collection.image ? <AtelierImage src={collection.image.url} alt={collection.image.altText ?? collection.title} showFallbackLabel={false} className="w-full h-full object-cover" /> : <span className="tile__placeholder" aria-hidden="true" />}
        <span className="absolute inset-0 bg-gradient-to-t from-espresso/90 via-espresso/30 to-transparent" aria-hidden="true" />
        <span className="absolute top-3 left-3"><AtelierBadge variant="ivory" mono>{collection.productCount} · <CommerceText messageKey="nav.products" /></AtelierBadge></span>
        <h2 className="absolute bottom-3 left-4 right-4 font-display text-headline-md font-semibold text-ivory">{collection.title}</h2>
      </Link>
      <div className="p-4 flex-1 flex flex-col justify-between gap-3">
        {collection.description ? <p className="font-body text-body-md text-espresso text-pretty">{collection.description}</p> : null}
        <div className="pt-2 border-t border-light-outline-variant/60"><Link href={href} className="universe-card__action"><CommerceText messageKey="common.viewAll" /> <span aria-hidden="true">→</span></Link></div>
      </div>
    </article>
  );
}
