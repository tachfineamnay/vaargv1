import { HTMLAttributes, ReactNode } from 'react';
import { cn } from '../utils/cn';

export type CardSurface = 'ivory' | 'sandstone' | 'espresso' | 'glass-dark';
export type CardPadding = 'none' | 'sm' | 'md' | 'lg' | 'xl';

export interface EditorialCardProps extends HTMLAttributes<HTMLDivElement> {
  surface?: CardSurface;
  padding?: CardPadding;
  interactive?: boolean;
  children: ReactNode;
}

const SURFACE_CLASSES: Record<CardSurface, string> = {
  ivory: 'bg-ivory border border-light-outline-variant text-espresso',
  sandstone: 'bg-light-surface-container-low border border-light-outline-variant text-espresso',
  espresso: 'bg-espresso text-ivory border border-espresso',
  'glass-dark':
    'bg-espresso/92 backdrop-blur-2xl border border-champagne/40 text-ivory shadow-2xl',
};

const PADDING_CLASSES: Record<CardPadding, string> = {
  none: '',
  sm: 'p-3.5',
  md: 'p-gutter-md',
  lg: 'p-gutter-lg',
  xl: 'p-gutter-xl',
};

export function EditorialCard({
  surface = 'sandstone',
  padding = 'lg',
  interactive = false,
  className,
  children,
  ...props
}: EditorialCardProps) {
  return (
    <div
      className={cn(
        'rounded-xl overflow-hidden transition-all duration-surface-enter',
        SURFACE_CLASSES[surface],
        PADDING_CLASSES[padding],
        interactive && 'hover:-translate-y-0.5 hover:border-champagne cursor-pointer',
        className
      )}
      {...props}
    >
      {children}
    </div>
  );
}
