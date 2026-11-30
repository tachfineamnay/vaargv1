import { ReactNode } from 'react';
import { cn } from '../utils/cn';

export type BadgeVariant =
  | 'ivory'
  | 'sandstone'
  | 'espresso'
  | 'champagne-dark'
  | 'burgundy'
  | 'success'
  | 'warning'
  | 'error'
  | 'frosted-dark';

export interface AtelierBadgeProps {
  children: ReactNode;
  variant?: BadgeVariant;
  mono?: boolean;
  className?: string;
}

const BADGE_CLASSES: Record<BadgeVariant, string> = {
  ivory: 'bg-ivory/95 text-espresso border border-light-outline-variant/80',
  sandstone: 'bg-light-surface-container-low text-espresso border border-light-outline-variant',
  espresso: 'bg-espresso text-ivory',
  'champagne-dark': 'bg-dark-surface-container-high border border-champagne/40 text-dark-secondary',
  burgundy: 'bg-light-tertiary-container text-burgundy border border-burgundy/20',
  success: 'bg-light-surface-container-low text-success border border-success/35',
  warning: 'bg-light-secondary-container text-light-on-secondary-container border border-champagne/40',
  error: 'bg-light-error-container text-light-on-error-container border border-light-error/30',
  'frosted-dark': 'bg-ivory/15 border border-champagne/40 text-ivory',
};

export function AtelierBadge({
  children,
  variant = 'sandstone',
  mono = false,
  className,
}: AtelierBadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 px-3 py-1 rounded-full whitespace-nowrap',
        mono ? 'font-mono text-mono-sm tabular-nums' : 'font-label text-label-md',
        BADGE_CLASSES[variant],
        className
      )}
    >
      {children}
    </span>
  );
}
