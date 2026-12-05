export interface ColorTokenSpec {
  name: string;
  token: string;
  hex: string;
  tailwindClass: string;
  group: 'brand' | 'light' | 'dark' | 'semantic';
  role: string;
}

export interface TypographyTokenSpec {
  name: string;
  token: string;
  fontFamily: string;
  size: string;
  lineHeight: string;
  letterSpacing: string;
  weight: string;
  sampleClass: string;
  usage: string;
}

export interface SpacingTokenSpec {
  name: string;
  token: string;
  value: string;
  px: number;
  usage: string;
}

export interface RadiusTokenSpec {
  name: string;
  token: string;
  value: string;
  tailwindClass: string;
  usage: string;
}

export interface GlassEffectTokenSpec {
  name: string;
  id: string;
  surfaceClass: string;
  backdrop: string;
  border: string;
  shadow: string;
  usage: string;
}

export interface MotionTokenSpec {
  name: string;
  token: string;
  duration: string;
  easing: string;
  usage: string;
}

/**
 * The design-system showcase is themed after the "Roaring 20s Paris" identity.
 * That identity is a merchant configuration (a Brand Studio template), not a
 * universal storefront default: a store adopts it explicitly.
 */
export const DESIGN_SYSTEM_META = {
  brand: 'Roaring 20s Paris',
  subtitle: 'Atelier Quiet Luxury · Design System',
  coordinates: '48.8698° N · RUE SAINT-HONORÉ',
  version: '2027.1',
  compatibility: 'React 19 · Tailwind CSS v4 · Next.js App Router Ready',
} as const;

export const COLOR_TOKENS: ColorTokenSpec[] = [
  {
    name: 'Espresso',
    token: '--color-espresso',
    hex: '#1C1917',
    tailwindClass: 'bg-espresso text-ivory',
    group: 'brand',
    role: 'Encre principale, surfaces clair-obscur et boutons primaires',
  },
  {
    name: 'Ivory (Sunlit Alabaster)',
    token: '--color-ivory',
    hex: '#FAF7F2',
    tailwindClass: 'bg-ivory text-espresso',
    group: 'brand',
    role: 'Fond éditorial principal et surfaces de lecture lumineuses',
  },
  {
    name: 'Champagne Or',
    token: '--color-champagne',
    hex: '#B8965A',
    tailwindClass: 'bg-champagne text-espresso',
    group: 'brand',
    role: 'Accents horlogers, filets fins, icônes actives et gravure',
  },
  {
    name: 'Burgundy (Cire Bordeaux)',
    token: '--color-burgundy',
    hex: '#5A232B',
    tailwindClass: 'bg-burgundy text-ivory',
    group: 'brand',
    role: 'Emphase typographique italique, filtres actifs et sceau',
  },
  {
    name: 'Sandstone Low',
    token: '--color-light-surface-container-low',
    hex: '#F2ECE1',
    tailwindClass: 'bg-light-surface-container-low text-espresso',
    group: 'light',
    role: 'Cartes éditoriales, tiroir coffret et blocs de configuration',
  },
  {
    name: 'Outline Variant',
    token: '--color-light-outline-variant',
    hex: '#DDD4C6',
    tailwindClass: 'bg-light-outline-variant text-espresso',
    group: 'light',
    role: 'Bordures capillaires des cartes, dividers et champs pilules',
  },
  {
    name: 'Bronze Muted (Secondary Ink)',
    token: '--color-light-secondary',
    hex: '#8C6D3B',
    tailwindClass: 'bg-light-secondary text-ivory',
    group: 'light',
    role: 'Sur-titres, tarifs, états hover primaires et mentions gravure',
  },
  {
    name: 'On Surface Variant',
    token: '--color-light-on-surface-variant',
    hex: '#575049',
    tailwindClass: 'bg-light-on-surface-variant text-ivory',
    group: 'light',
    role: 'Textes descriptifs secondaires et métadonnées lisibles AA',
  },
  {
    name: 'Dark Surface Container',
    token: '--color-dark-surface-container',
    hex: '#26221E',
    tailwindClass: 'bg-dark-surface-container text-ivory',
    group: 'dark',
    role: 'Bulles assistant dans le dock fumé et surfaces superposées',
  },
  {
    name: 'Dark Surface High',
    token: '--color-dark-surface-container-high',
    hex: '#302B26',
    tailwindClass: 'bg-dark-surface-container-high text-ivory',
    group: 'dark',
    role: 'Boutons et puces interactives sur fond espresso',
  },
  {
    name: 'Champagne Clair (Dark Secondary)',
    token: '--color-dark-secondary',
    hex: '#D4B47A',
    tailwindClass: 'bg-dark-secondary text-espresso',
    group: 'dark',
    role: 'Kickers, prix et monogrammes sur cartes sombres',
  },
  {
    name: 'Success Atelier',
    token: '--color-success',
    hex: '#5E8B68',
    tailwindClass: 'bg-success text-ivory',
    group: 'semantic',
    role: 'Validation de gravure et confirmations d’atelier',
  },
  {
    name: 'Warning Doré',
    token: '--color-warning',
    hex: '#B8965A',
    tailwindClass: 'bg-warning text-espresso',
    group: 'semantic',
    role: 'Séries limitées et derniers exemplaires disponibles',
  },
  {
    name: 'Error Atelier',
    token: '--color-light-error',
    hex: '#BA1A1A',
    tailwindClass: 'bg-light-error text-ivory',
    group: 'semantic',
    role: 'Erreurs de saisie, validation et alertes critiques',
  },
];

export const TYPOGRAPHY_TOKENS: TypographyTokenSpec[] = [
  {
    name: 'Display Large',
    token: '--text-display-lg',
    fontFamily: 'Playfair',
    size: '48px',
    lineHeight: '54px',
    letterSpacing: '-0.5px',
    weight: '700',
    sampleClass: 'font-display text-display-lg font-bold',
    usage: 'Titre manifeste principal desktop',
  },
  {
    name: 'Display Medium',
    token: '--text-display-md',
    fontFamily: 'Playfair',
    size: '36px',
    lineHeight: '42px',
    letterSpacing: '-0.25px',
    weight: '600',
    sampleClass: 'font-display text-display-md font-semibold',
    usage: 'Titres de section, fiche produit et pièce signature',
  },
  {
    name: 'Headline Large',
    token: '--text-headline-lg',
    fontFamily: 'Playfair',
    size: '28px',
    lineHeight: '34px',
    letterSpacing: '-0.15px',
    weight: '600',
    sampleClass: 'font-headline text-headline-lg font-semibold',
    usage: 'En-têtes de tiroirs, modales et cartes éditoriales',
  },
  {
    name: 'Headline Medium',
    token: '--text-headline-md',
    fontFamily: 'Playfair',
    size: '22px',
    lineHeight: '28px',
    letterSpacing: '0px',
    weight: '600',
    sampleClass: 'font-headline text-headline-md font-semibold',
    usage: 'Cartes Bento secondaires et états vides',
  },
  {
    name: 'Title Large',
    token: '--text-title-lg',
    fontFamily: 'Voltaire',
    size: '18px',
    lineHeight: '24px',
    letterSpacing: '0.2px',
    weight: '400',
    sampleClass: 'font-title text-title-lg',
    usage: 'Titres de tuiles produit et libellés de résumé',
  },
  {
    name: 'Body Large',
    token: '--text-body-lg',
    fontFamily: 'Voltaire',
    size: '16px',
    lineHeight: '24px',
    letterSpacing: '0.1px',
    weight: '400',
    sampleClass: 'font-body text-body-lg',
    usage: 'Texte éditorial principal et paragraphes manifeste',
  },
  {
    name: 'Body Medium',
    token: '--text-body-md',
    fontFamily: 'Voltaire',
    size: '14px',
    lineHeight: '20px',
    letterSpacing: '0.1px',
    weight: '400',
    sampleClass: 'font-body text-body-md',
    usage: 'Descriptions produits, fils de conversation et contrôles',
  },
  {
    name: 'Label Medium',
    token: '--text-label-md',
    fontFamily: 'Voltaire',
    size: '12px',
    lineHeight: '16px',
    letterSpacing: '0.5px',
    weight: '400',
    sampleClass: 'font-label text-label-md uppercase tracking-widest',
    usage: 'Kickers, filtres pilules, badges et index numérotés',
  },
  {
    name: 'Mono Small',
    token: '--text-mono-sm',
    fontFamily: 'Spline Sans Mono',
    size: '13px',
    lineHeight: '18px',
    letterSpacing: '0.2px',
    weight: '500',
    sampleClass: 'font-mono text-mono-sm tabular-nums',
    usage: 'Tarifs, références d’archive, compteurs et coordonnées',
  },
];

export const SPACING_TOKENS: SpacingTokenSpec[] = [
  { name: 'Gutter XS', token: '--spacing-gutter-xs', value: '4px', px: 4, usage: 'Micro-écarts badges / icônes' },
  { name: 'Gutter SM', token: '--spacing-gutter-sm', value: '8px', px: 8, usage: 'Groupes de puces et contrôles' },
  { name: 'Gutter MD', token: '--spacing-gutter-md', value: '16px', px: 16, usage: 'Padding cartes compactes et grilles mobiles' },
  { name: 'Gutter LG', token: '--spacing-gutter-lg', value: '24px', px: 24, usage: 'Grille Bento et cartes éditoriales' },
  { name: 'Gutter XL', token: '--spacing-gutter-xl', value: '32px', px: 32, usage: 'Marges de page et grands panneaux' },
  { name: 'Section', token: '--spacing-section', value: '80px', px: 80, usage: 'Respiration verticale entre étapes de l’atelier' },
];

export const RADIUS_TOKENS: RadiusTokenSpec[] = [
  { name: 'Small', token: '--radius-sm', value: '6px', tailwindClass: 'rounded-sm', usage: 'Cases à cocher et micro-repères' },
  { name: 'Medium', token: '--radius-md', value: '12px', tailwindClass: 'rounded-md', usage: 'Vignettes et cartes internes' },
  { name: 'Large', token: '--radius-lg', value: '16px', tailwindClass: 'rounded-lg', usage: 'Bulles de conversation et lignes d’options' },
  { name: 'Extra Large', token: '--radius-xl', value: '24px', tailwindClass: 'rounded-xl', usage: 'Cartes Bento, galeries, modales et blocs d’atelier' },
  { name: 'Pill (Full)', token: '--radius-full', value: '9999px', tailwindClass: 'rounded-full', usage: 'Boutons CTA, champs de saisie et barre Liquid Glass' },
];

export const GLASS_EFFECT_TOKENS: GlassEffectTokenSpec[] = [
  {
    name: 'Liquid Glass Header (Repos)',
    id: 'liquid-glass-header',
    surfaceClass: 'liquid-glass-header backdrop-blur-2xl backdrop-saturate-150 border border-light-outline-variant',
    backdrop: 'blur(40px) saturate(150%) · gradient ivory 84% → white 74%',
    border: '1px solid #DDD4C6 + inset highlight 85%',
    shadow: '0 8px 30px -10px rgba(28, 25, 23, 0.10)',
    usage: 'Barre de navigation flottante supérieure',
  },
  {
    name: 'Liquid Glass Header (Scroll)',
    id: 'liquid-glass-header-scrolled',
    surfaceClass: 'liquid-glass-header is-scrolled backdrop-blur-2xl backdrop-saturate-150 border border-light-outline-variant',
    backdrop: 'rgba(250, 247, 242, 0.95) frosted high-contrast',
    border: '1px solid #DDD4C6 + inset highlight 92%',
    shadow: '0 10px 32px -10px rgba(28, 25, 23, 0.14)',
    usage: 'Navigation maintenue lisible au défilement sans transparence intrusive',
  },
  {
    name: 'Smoked Espresso Glass (Personal Shopper)',
    id: 'smoked-espresso-glass',
    surfaceClass: 'bg-espresso/92 backdrop-blur-2xl border border-champagne/40 shadow-2xl',
    backdrop: 'blur(40px) · rgba(28, 25, 23, 0.92) · opacity 0.82 au scroll → 1.0 au focus/survol',
    border: '1px solid rgba(184, 150, 90, 0.40)',
    shadow: '0 25px 50px -12px rgba(28, 25, 23, 0.25)',
    usage: 'Barre fixe Personal Shopper et espace de discussion flottant',
  },
];

export const MOTION_TOKENS: MotionTokenSpec[] = [
  {
    name: 'State Change',
    token: '--duration-state-change',
    duration: '150ms',
    easing: 'cubic-bezier(0.2, 0, 0, 1)',
    usage: 'Boutons, filtres pilules, bordures de cartes et états actifs',
  },
  {
    name: 'Surface Enter',
    token: '--duration-surface-enter',
    duration: '280ms',
    easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
    usage: 'Zoom doux des photographies, atténuation du dock et ouverture de panneaux',
  },
  {
    name: 'Surface Exit',
    token: '--duration-surface-exit',
    duration: '180ms',
    easing: 'cubic-bezier(0.4, 0, 1, 1)',
    usage: 'Fermeture des tiroirs, modales et disparition des notifications',
  },
];

export const SIZING_TOKENS = {
  containerMaxWidth: 'max-w-6xl (1152px)',
  shopperDockMaxWidth: 'max-w-3xl (768px)',
  mobileReferenceWidth: '390px',
  headerHeightMobile: '48px (h-12)',
  headerHeightDesktop: '56px (h-14)',
  touchTargets: {
    sm: '32px (w-8 h-8)',
    md: '36px (w-9 h-9)',
    lg: '40px (w-10 h-10)',
    xl: '44px (w-11 h-11)',
  },
} as const;
