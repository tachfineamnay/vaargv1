import type { CSSProperties } from 'react';
import {
  DEFAULT_BRAND_CONFIG,
  type BrandSection,
  type StorefrontBrandConfig,
} from '@vaarg/shared';

/**
 * Brand token application. Every value written to CSS comes from the validated
 * brand contract: hex literals, allowlisted font identifiers and a bounded
 * density scale. Nothing here can inject CSS, markup or an expression.
 */

const FONT_STACKS: Record<string, string> = {
  'playfair-display': '"Playfair", Georgia, serif',
  'voltaire-body': '"Voltaire", Arial, sans-serif',
  'system-sans': 'system-ui, -apple-system, "Segoe UI", sans-serif',
  'mono-label': '"Spline Sans Mono", ui-monospace, monospace',
};

const DENSITY_GAP: Record<string, string> = {
  airy: '2.25rem',
  balanced: '1.75rem',
  compact: '1.25rem',
};

/**
 * CSS custom properties derived from the validated configuration. The merchant
 * palette maps onto the variables the storefront already consumes (--paper,
 * --ink, --accent, --muted); typography maps onto the display/body stacks.
 */
export function brandCssVariables(config: StorefrontBrandConfig | null | undefined): CSSProperties {
  const style: Record<string, string> = {};
  const palette = config?.palette;
  if (palette?.surface) {
    style['--brand-surface'] = palette.surface;
    style['--paper'] = palette.surface;
  }
  if (palette?.ink) {
    style['--brand-ink'] = palette.ink;
    style['--ink'] = palette.ink;
  }
  if (palette?.accent) {
    style['--brand-accent'] = palette.accent;
    style['--accent'] = palette.accent;
  }
  if (palette?.muted) {
    style['--brand-muted'] = palette.muted;
    style['--muted'] = palette.muted;
  }
  const typography = config?.typography;
  if (typography?.display) {
    const stack = FONT_STACKS[typography.display] ?? FONT_STACKS['playfair-display']!;
    style['--brand-font-display'] = stack;
    style['--font-display'] = stack;
  }
  if (typography?.body) {
    const stack = FONT_STACKS[typography.body] ?? FONT_STACKS['voltaire-body']!;
    style['--brand-font-body'] = stack;
    style['--font-body'] = stack;
  }
  const density = config?.density;
  if (density) {
    const gap = DENSITY_GAP[density] ?? DENSITY_GAP['balanced']!;
    style['--brand-section-gap'] = gap;
    style['--section-gap'] = gap;
  }
  return style as CSSProperties;
}

/** Navigation entries of a configuration, restricted to internal paths. */
export function brandNavigation(config: StorefrontBrandConfig | null | undefined): Array<{ label: string; href: string }> {
  return (config?.navigation ?? []).filter((item) => item.href.startsWith('/'));
}

/** The merchant section plan (already validated and ordered by the merchant). */
export function brandSections(config: StorefrontBrandConfig | null | undefined): BrandSection[] {
  return config?.sections ?? [];
}

/** The configuration a storefront falls back to when nothing is published. */
export function defaultBrandConfig(): StorefrontBrandConfig {
  return DEFAULT_BRAND_CONFIG;
}
