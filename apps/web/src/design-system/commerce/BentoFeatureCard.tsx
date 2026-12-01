import Link from 'next/link';
import type { ReactNode } from 'react';
import { cn } from '../utils/cn';
import { AtelierImage } from '../primitives/AtelierImage';
import { AtelierIcon } from '../primitives/AtelierIcon';

/** Reference Bento composition with an accessible, conventional product link. */
export function BentoFeatureCard({ href, image, alt, kicker, title, price, variant = 'compact', className }: {
  href: string; image?: string | undefined; alt: string; kicker: string; title: string;
  price: ReactNode; variant?: 'flagship' | 'compact'; className?: string | undefined;
}) {
  const flagship = variant === 'flagship';
  return (
    <Link href={href} className={cn('group relative rounded-xl overflow-hidden bg-espresso flex flex-col justify-end', flagship ? 'min-h-80 lg:min-h-[27rem]' : 'min-h-44', className)}>
      {image ? <AtelierImage src={image} alt={alt} loading={flagship ? 'eager' : 'lazy'} showFallbackLabel={false} className="absolute inset-0 w-full h-full object-cover group-hover:scale-105 transition-transform duration-surface-enter" /> : <span className="tile__placeholder" aria-hidden="true" />}
      <span className={cn('absolute inset-0 bg-gradient-to-t from-espresso to-transparent', flagship ? 'via-espresso/70' : 'via-espresso/65')} />
      <div className={cn('relative flex items-end justify-between', flagship ? 'p-gutter-xl gap-4' : 'p-3 sm:p-gutter-md gap-2')}>
        <div className="min-w-0 flex flex-col gap-1">
          <span className="font-label text-dark-secondary uppercase block text-label-md tracking-widest">{kicker}</span>
          <span className={cn('font-semibold text-ivory', flagship ? 'font-display text-display-md' : 'font-headline text-headline-md')}>{title}</span>
          <div className="font-mono tabular-nums text-mono-sm text-ivory">{price}</div>
        </div>
        <span className="bento-inspect" aria-hidden="true"><AtelierIcon name="arrow" /></span>
      </div>
    </Link>
  );
}
