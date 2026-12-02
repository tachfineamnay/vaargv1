'use client';

import { ReactNode } from 'react';
import { cn } from '../utils/cn';

export interface MaisonMarkProps {
  className?: string;
}

export function MaisonMark({ className }: MaisonMarkProps) {
  return (
    <svg
      className={cn('w-5 h-3.5 lg:w-6 lg:h-4 text-espresso shrink-0', className)}
      viewBox="0 0 40 24"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M20 22L4 12M20 22L9 6M20 22L15 3M20 22V2M20 22L25 3M20 22L31 6M20 22L36 12"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path
        d="M6 15C10 9 15 6 20 6C25 6 30 9 34 15"
        stroke="#B8965A"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface LiquidGlassShellProps {
  id?: string;
  isScrolled?: boolean;
  sticky?: boolean;
  brandSlot: ReactNode;
  centerSlot?: ReactNode;
  trailingSlot?: ReactNode;
  children?: ReactNode;
  testId?: string;
  className?: string;
}

export function LiquidGlassShell({
  id,
  isScrolled = false,
  sticky = true,
  brandSlot,
  centerSlot,
  trailingSlot,
  children,
  testId,
  className,
}: LiquidGlassShellProps) {
  return (
    <div
      className={cn(
        sticky ? 'sticky top-3 lg:top-4 z-40 px-4 sm:px-gutter-xl pointer-events-none' : 'pointer-events-auto',
        className
      )}
    >
      <header
        id={id}
        data-testid={testId}
        className={cn(
          'liquid-glass-header pointer-events-auto max-w-6xl mx-auto min-h-12 lg:min-h-14 px-4 lg:px-5 rounded-full backdrop-blur-2xl backdrop-saturate-150 border border-light-outline-variant flex items-center justify-between gap-3 lg:gap-4 xl:gap-6',
          isScrolled && 'is-scrolled'
        )}
      >
        {brandSlot}
        {centerSlot}
        {trailingSlot}
      </header>
      {children}
    </div>
  );
}

export interface BreadcrumbItem {
  label: string;
  onClick?: () => void;
}

export interface AtelierBreadcrumbProps {
  items: BreadcrumbItem[];
  className?: string;
}

export function AtelierBreadcrumb({ items, className }: AtelierBreadcrumbProps) {
  return (
    <nav
      aria-label="Fil d'Ariane"
      className={cn('flex flex-wrap items-center gap-2 text-light-on-surface-variant', className)}
    >
      {items.map((item, idx) => {
        const isLast = idx === items.length - 1;
        return (
          <span key={item.label} className="inline-flex items-center gap-2">
            {idx > 0 && (
              <span className="text-champagne" aria-hidden="true">
                /
              </span>
            )}
            {isLast || !item.onClick ? (
              <span
                className={cn(
                  'font-label text-label-md',
                  isLast ? 'text-espresso' : 'text-light-on-surface-variant'
                )}
              >
                {item.label}
              </span>
            ) : (
              <button
                type="button"
                onClick={item.onClick}
                className="font-label text-label-md hover:text-espresso transition-colors cursor-pointer"
              >
                {item.label}
              </button>
            )}
          </span>
        );
      })}
    </nav>
  );
}
