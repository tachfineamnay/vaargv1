import type { ReactElement } from 'react';
import type { CatalogV1Collection } from '@vaarg/shared';
import { UniverseEditorialCard } from '../design-system/commerce/UniverseEditorialCard';

/** Full collection card used on the collections listing. */
export function CollectionCard({ collection }: { collection: CatalogV1Collection }): ReactElement {
  return <UniverseEditorialCard collection={collection} />;
}

/** Responsive collection grid. */
export function CollectionGrid({ collections }: { collections: CatalogV1Collection[] }): ReactElement {
  return (
    <div className="grid grid--collections">
      {collections.map((collection) => (
        <CollectionCard key={collection.id} collection={collection} />
      ))}
    </div>
  );
}
