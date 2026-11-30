'use client';

import { ReactNode } from 'react';
import { cn } from '../utils/cn';
import { Button } from './Button';

export interface AtelierLoadingStateProps {
  label?: string;
  rows?: number;
  className?: string;
}

export function AtelierLoadingState({
  label = 'Vérification des pièces en atelier…',
  rows = 3,
  className,
}: AtelierLoadingStateProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'rounded-xl bg-light-surface-container-low border border-light-outline-variant p-6 flex flex-col gap-4',
        className
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span
            className="w-4 h-4 rounded-full border-2 border-champagne border-t-espresso animate-spin shrink-0"
            aria-hidden="true"
          />
          <span className="font-label text-label-md text-espresso">{label}</span>
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {Array.from({ length: rows }).map((_, idx) => (
          <div
            key={idx}
            className="rounded-xl bg-ivory border border-light-outline-variant/60 p-3.5 flex flex-col gap-3 animate-pulse"
          >
            <div className="aspect-[4/3] rounded-lg bg-light-surface-container" />
            <div className="h-3 w-1/2 rounded-full bg-light-surface-container-high" />
            <div className="h-4 w-4/5 rounded-full bg-light-surface-container" />
          </div>
        ))}
      </div>
    </div>
  );
}

export interface AtelierEmptyStateProps {
  icon?: string;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  compact?: boolean;
  className?: string;
}

export function AtelierEmptyState({
  icon = 'shopping_bag',
  title,
  description,
  actionLabel,
  onAction,
  compact = false,
  className,
}: AtelierEmptyStateProps) {
  return (
    <div
      className={cn(
        'rounded-xl bg-light-surface-container-low border border-light-outline-variant text-center flex flex-col items-center gap-3',
        compact ? 'py-10 px-6' : 'p-10',
        className
      )}
    >
      <span className="material-symbols-outlined text-display-md text-champagne" aria-hidden="true">
        {icon}
      </span>
      <h3 className="font-headline text-headline-md text-espresso">{title}</h3>
      <p className="font-body text-body-md text-light-on-surface-variant max-w-md text-pretty">
        {description}
      </p>
      {actionLabel && onAction && (
        <Button variant="primary" size="md" onClick={onAction} className="mt-1">
          {actionLabel}
        </Button>
      )}
    </div>
  );
}

export interface AtelierErrorStateProps {
  title?: string;
  message: string;
  retryLabel?: string;
  onRetry?: () => void;
  className?: string;
}

export function AtelierErrorState({
  title = 'Interruption momentanée de l’atelier',
  message,
  retryLabel = 'Réessayer',
  onRetry,
  className,
}: AtelierErrorStateProps) {
  return (
    <div
      role="alert"
      className={cn(
        'rounded-xl bg-light-error-container/55 border border-light-error/30 p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4',
        className
      )}
    >
      <div className="flex items-start gap-3">
        <span
          className="material-symbols-outlined text-headline-md text-light-error shrink-0 mt-0.5"
          aria-hidden="true"
        >
          error_outline
        </span>
        <div className="flex flex-col gap-1">
          <h3 className="font-headline text-title-lg font-semibold text-light-on-error-container">
            {title}
          </h3>
          <p className="font-body text-body-md text-espresso/85 text-pretty">{message}</p>
        </div>
      </div>
      {onRetry && (
        <Button variant="secondary" size="sm" onClick={onRetry}>
          {retryLabel}
        </Button>
      )}
    </div>
  );
}

export interface AtelierUnavailableStateProps {
  editionLabel?: string;
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  className?: string;
}

export function AtelierUnavailableState({
  editionLabel = 'Série close · Archive attribuée',
  title,
  description,
  actionLabel = 'Être averti d’une réédition',
  onAction,
  className,
}: AtelierUnavailableStateProps) {
  return (
    <div
      className={cn(
        'rounded-xl bg-espresso text-ivory border border-champagne/35 p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4',
        className
      )}
    >
      <div className="flex flex-col gap-1.5">
        <span className="font-mono text-mono-sm text-dark-secondary uppercase tracking-wider">
          {editionLabel}
        </span>
        <h3 className="font-headline text-headline-md font-semibold text-ivory">{title}</h3>
        <p className="font-body text-body-md text-ivory/80 max-w-lg text-pretty">{description}</p>
      </div>
      {onAction && (
        <Button variant="champagne" size="md" onClick={onAction}>
          {actionLabel}
        </Button>
      )}
    </div>
  );
}

export interface AtelierSuccessStateProps {
  eyebrow: string;
  title: string;
  description: string;
  quote?: string;
  actionLabel?: string;
  onAction?: () => void;
  extra?: ReactNode;
  className?: string;
}

export function AtelierSuccessState({
  eyebrow,
  title,
  description,
  quote,
  actionLabel,
  onAction,
  extra,
  className,
}: AtelierSuccessStateProps) {
  return (
    <div
      className={cn(
        'rounded-xl bg-light-surface-container-low border border-champagne/60 p-gutter-xl flex flex-col items-center text-center gap-4',
        className
      )}
    >
      <span className="w-12 h-12 rounded-full bg-espresso text-champagne flex items-center justify-center">
        <span className="material-symbols-outlined text-headline-md" aria-hidden="true">
          verified
        </span>
      </span>
      <span className="font-mono text-mono-sm text-light-secondary uppercase tracking-widest">
        {eyebrow}
      </span>
      <h3 className="font-display text-headline-lg sm:text-display-md font-semibold text-espresso">
        {title}
      </h3>
      <p className="font-body text-body-lg text-light-on-surface-variant text-pretty max-w-lg">
        {description}
      </p>
      {quote && (
        <blockquote className="rounded-xl bg-ivory border border-light-outline-variant px-5 py-3 font-display italic text-title-md text-espresso max-w-md">
          « {quote} »
        </blockquote>
      )}
      {extra}
      {actionLabel && onAction && (
        <Button variant="primary" size="lg" onClick={onAction} className="mt-1">
          {actionLabel}
        </Button>
      )}
    </div>
  );
}
