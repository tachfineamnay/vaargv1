import Link from 'next/link';
import type { ReactNode } from 'react';
import { cn } from '../utils/cn';
import { AtelierImage } from '../primitives/AtelierImage';

/** Reference product tile, with commerce supplied by the verified storefront. */
export function ProductTileCard({ href, image, alt, kicker, name, subtitle, price, availability, actions, note }: {
  href: string; image?: string | undefined; alt: string; kicker: string; name: string;
  subtitle?: string | undefined; price: ReactNode; availability: ReactNode; actions: ReactNode; note?: ReactNode;
}) {
  return (
    <article data-testid="product-card" className="group flex flex-col rounded-xl bg-light-surface-container-low border border-light-outline-variant overflow-hidden transition-all duration-surface-enter hover:border-champagne">
      <Link href={href} className="relative aspect-[4/3] bg-espresso overflow-hidden block">
        {image ? <AtelierImage src={image} alt={alt} showFallbackLabel={false} className="w-full h-full object-cover transition-transform duration-surface-enter group-hover:scale-105" /> : <span className="tile__placeholder" aria-hidden="true" />}
        <span className="absolute inset-0 bg-gradient-to-t from-espresso/70 via-transparent to-transparent pointer-events-none" />
      </Link>
      <div className="p-4 flex-1 flex flex-col justify-between gap-3">
        <div className="flex flex-col gap-1">
          {note ? <p className="card__note">{note}</p> : null}
          <span className="font-label text-label-md text-light-secondary uppercase tracking-wider">{kicker}</span>
          <h3 className={cn('font-headline text-title-lg font-semibold text-espresso group-hover:text-light-secondary transition-colors', 'card__title')}><Link href={href}>{name}</Link></h3>
          {subtitle ? <p className="font-body text-body-md text-light-on-surface-variant">{subtitle}</p> : null}
        </div>
        <div className="flex items-center justify-between gap-2 pt-3 border-t border-light-outline-variant/60 flex-wrap">
          <div className="font-mono text-title-md text-espresso tabular-nums">{price}{availability}</div>{actions}
        </div>
      </div>
    </article>
  );
}
