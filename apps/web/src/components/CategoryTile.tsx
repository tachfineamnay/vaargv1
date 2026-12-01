'use client';

import type { ReactElement } from 'react';
import Link from 'next/link';
import { postDraft } from './ExperienceReporter';
import { useOptionalSession } from './SessionProvider';
import type { CatalogV1Collection } from '@vaarg/shared';
import { AtelierImage } from '../design-system/primitives/AtelierImage';

/** Compact collection tile used by the home category section. */
export function CategoryTile({ collection }: { collection: CatalogV1Collection }): ReactElement {
  const session = useOptionalSession();
  return (
    <Link onClick={() => { if (session?.view === 'active') postDraft({ type: 'category_selected', category: collection.handle }, true); }} className="tile" href={`/collections/${collection.handle}`} data-testid="category-tile">
      {collection.image ? (
        <AtelierImage
          src={collection.image.url}
          alt={collection.image.altText ?? collection.title}
          showFallbackLabel={false}
          className="absolute inset-0 w-full h-full object-cover"
        />
      ) : (
        <span className="tile__placeholder" aria-hidden="true" />
      )}
      <span className="tile__title">{collection.title}</span>
      <span className="tile__count">{collection.productCount}</span>
    </Link>
  );
}

/** Grid of category tiles. */
export function CategoryTileGrid({ collections }: { collections: CatalogV1Collection[] }): ReactElement {
  return (
    <div className="grid grid--tiles">
      {collections.map((collection) => (
        <CategoryTile key={collection.id} collection={collection} />
      ))}
    </div>
  );
}
