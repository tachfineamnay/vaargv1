'use client';

import { useEffect, useRef, useState } from 'react';
import { cn } from '../utils/cn';

export interface AtelierImageProps {
  src: string;
  alt: string;
  className?: string;
  fallbackLabel?: string;
  showFallbackLabel?: boolean;
  isLoading?: boolean;
  loading?: 'eager' | 'lazy';
}

export function AtelierImage({
  src,
  alt,
  className = '',
  fallbackLabel,
  showFallbackLabel = true,
  isLoading = false,
  loading = 'lazy',
}: AtelierImageProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (imageRef.current?.complete && imageRef.current.naturalWidth === 0) setFailedSrc(src);
  }, [src, isLoading]);

  if (isLoading) {
    return (
      <div
        role="status"
        aria-label={`Chargement de ${alt}`}
        className={cn(
          'flex items-center justify-center bg-espresso/90 animate-pulse',
          className
        )}
      >
        <span className="sr-only">Chargement…</span>
      </div>
    );
  }

  if (failedSrc === src) {
    return (
      <div
        role="img"
        aria-label={alt}
        className={cn(
          'flex flex-col items-center justify-center bg-gradient-to-br from-espresso via-dark-surface-container to-burgundy/55 text-ivory/90 p-6 select-none relative overflow-hidden',
          className
        )}
      >
        <svg
          className="w-24 h-16 text-champagne/25 mb-1 pointer-events-none"
          viewBox="0 0 120 72"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M60 66L10 34M60 66L25 18M60 66L44 8M60 66V4M60 66L76 8M60 66L95 18M60 66L110 34"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
          <path
            d="M22 44C32 27 46 18 60 18C74 18 88 27 98 44"
            stroke="#B8965A"
            strokeOpacity="0.45"
            strokeWidth="1.1"
            strokeLinecap="round"
          />
          <circle cx="60" cy="66" r="18" stroke="#B8965A" strokeOpacity="0.25" strokeWidth="1" />
        </svg>
        {showFallbackLabel && (
          <span className="font-display text-title-md text-ivory/75 text-center">
            {fallbackLabel || alt}
          </span>
        )}
      </div>
    );
  }

  return (
    <img
      ref={imageRef}
      src={src}
      alt={alt}
      loading={loading}
      referrerPolicy="no-referrer"
      onError={() => setFailedSrc(src)}
      className={className}
    />
  );
}
