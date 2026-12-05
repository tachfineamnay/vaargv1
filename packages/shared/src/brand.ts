import { z } from 'zod';

/**
 * Brand Studio contracts (VAARG 06).
 *
 * A merchant configuration is data, never code: every value is bounded and
 * validated, colours are hex literals, typography is an identifier from the
 * design-system allowlist, imagery is an HTTPS URL and copy is plain text.
 * Nothing in this module can carry CSS, HTML, JavaScript or an executable
 * expression into the storefront.
 */

/**
 * Merchant copy is inert text. Angle brackets are refused so no configuration
 * can carry markup into the storefront; the renderer only ever prints it.
 */
const copyText = (max: number) =>
  z.string().trim().max(max).refine((value) => !value.includes('<') && !value.includes('>'), 'Markup is not allowed');

/** Safe colour token: a hex literal only. No rgb(), var(), url() or gradients. */
export const brandColorSchema = z.string().regex(/^#[0-9A-Fa-f]{6}$/).max(7);

/** Typography is selected from the design-system allowlist, never a raw stack. */
export const BRAND_FONT_IDS = ['playfair-display', 'voltaire-body', 'system-sans', 'mono-label'] as const;
export const brandFontIdSchema = z.enum(BRAND_FONT_IDS);

/** Visual density drives spacing only; it never changes the component set. */
export const BRAND_DENSITIES = ['airy', 'balanced', 'compact'] as const;
export const brandDensitySchema = z.enum(BRAND_DENSITIES);

export const brandImageSchema = z.strictObject({
  src: z.string().url().max(2048).refine((value) => value.startsWith('https://'), 'HTTPS only'),
  alt: z.string().trim().min(1).max(160),
});

export const brandLogoSchema = z.strictObject({
  primary: brandImageSchema.optional(),
  mark: brandImageSchema.optional(),
});

export const brandPaletteSchema = z.strictObject({
  surface: brandColorSchema.optional(),
  ink: brandColorSchema.optional(),
  accent: brandColorSchema.optional(),
  muted: brandColorSchema.optional(),
});

export const brandTypographySchema = z.strictObject({
  display: brandFontIdSchema.optional(),
  body: brandFontIdSchema.optional(),
});

export const brandImagerySchema = z.strictObject({
  hero: brandImageSchema.optional(),
  treatment: z.enum(['natural', 'soft', 'duotone']).optional(),
});

export const brandMessagingSchema = z.strictObject({
  headline: copyText(160).optional(),
  subheadline: copyText(320).optional(),
  announcement: copyText(160).optional(),
});

/** Editorial copy is plain text (no markup) bounded per entry and in count. */
export const brandEditorialSchema = z.array(
  z.strictObject({
    slug: z.string().trim().min(1).max(64).regex(/^[a-z0-9-]+$/),
    title: copyText(120),
    body: copyText(1200),
    image: brandImageSchema.optional(),
  }),
).max(12);

/** Navigation links stay inside the storefront: relative paths only. */
export const brandNavigationSchema = z.array(
  z.strictObject({
    label: copyText(60),
    href: z.string().trim().min(1).max(200).regex(/^\/[A-Za-z0-9/_-]*$/),
  }),
).max(12);

/**
 * Supported storefront sections. A section references real catalog data by
 * handle or slug; it never carries rendered markup.
 */
export const BRAND_SECTION_KINDS = [
  'hero',
  'featured-products',
  'collections',
  'editorial',
  'recommendations',
  'campaign',
  'bento',
] as const;
export const brandSectionKindSchema = z.enum(BRAND_SECTION_KINDS);

export const brandSectionSchema = z.strictObject({
  id: z.string().trim().min(1).max(48).regex(/^[a-z0-9-]+$/),
  kind: brandSectionKindSchema,
  title: copyText(120).optional(),
  subtitle: copyText(240).optional(),
  /** Catalog references resolved server-side; unknown handles are skipped. */
  productHandles: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
  collectionHandles: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
  /** Editorial entry slugs configured by the merchant. */
  editorialSlugs: z.array(z.string().trim().min(1).max(64)).max(12).optional(),
  layout: z.enum(['grid', 'stack', 'bento']).optional(),
  ctaLabel: copyText(60).optional(),
  ctaHref: z.string().trim().min(1).max(200).regex(/^\/[A-Za-z0-9/_-]*$/).optional(),
});

export const brandSectionsSchema = z.array(brandSectionSchema).max(16);

/**
 * The complete merchant-controlled storefront configuration. Legacy fields are
 * preserved so published revisions keep validating; every new field is
 * optional and independently bounded.
 */
export const storefrontBrandConfigSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .refine(
      (value) => [...value].every((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code > 0x1f && code !== 0x7f;
      }),
      'Control characters are not allowed',
    ),
  locale: z.enum(['en', 'fr', 'de']),
  accent: z.enum(['gold', 'burgundy', 'blue']).optional(),
  tagline: copyText(120).optional(),
  description: copyText(320).optional(),
  archiveEnabled: z.boolean().optional(),
  archiveGiftQuery: z.string().trim().max(100).optional(),
  archivePersonalizationQuery: z.string().trim().max(100).optional(),
  voice: z.enum(['warm', 'concise', 'editorial']).optional(),
  shopperEnabled: z.boolean().optional(),
  logos: brandLogoSchema.optional(),
  palette: brandPaletteSchema.optional(),
  typography: brandTypographySchema.optional(),
  imagery: brandImagerySchema.optional(),
  density: brandDensitySchema.optional(),
  messaging: brandMessagingSchema.optional(),
  editorial: brandEditorialSchema.optional(),
  navigation: brandNavigationSchema.optional(),
  sections: brandSectionsSchema.optional(),
});

export type StorefrontBrandConfig = z.infer<typeof storefrontBrandConfigSchema>;
export type BrandSection = z.infer<typeof brandSectionSchema>;
export type BrandSectionKind = z.infer<typeof brandSectionKindSchema>;

/**
 * The former universal storefront identity, now a merchant configuration. A
 * store adopts it explicitly; it is never applied to another storefront.
 */
export const ROARING_TWENTIES_BRAND: StorefrontBrandConfig = {
  name: 'Roaring 20s Paris',
  locale: 'fr',
  accent: 'gold',
  tagline: 'L’atelier des pièces d’exception.',
  description: 'Une maison parisienne de haute horlogerie et d sleepless objects — sélectionnée, éditée, rare.',
  voice: 'editorial',
  shopperEnabled: true,
  palette: { surface: '#FAF7F2', ink: '#1C1917', accent: '#B8965A', muted: '#575049' },
  typography: { display: 'playfair-display', body: 'voltaire-body' },
  density: 'airy',
  messaging: {
    headline: 'L’heure rare, sélectionnée.',
    subheadline: 'Chaque pièce est repérée, photographiée et livrée par l’atelier.',
    announcement: 'Livraison offerte dès 500 € — Expédition sous 48 heures.',
  },
  navigation: [
    { label: 'Collections', href: '/collections' },
    { label: 'Pièces', href: '/products' },
    { label: 'Coffre d’Archives', href: '/coffre-archives' },
  ],
  sections: [
    { id: 'hero', kind: 'hero', title: 'Roaring 20s Paris', subtitle: 'L’heure rare, sélectionnée.', ctaLabel: 'Découvrir', ctaHref: '/collections' },
    { id: 'featured', kind: 'featured-products', title: 'Sélection de l’atelier', layout: 'grid' },
    { id: 'collections', kind: 'collections', title: 'Les collections', layout: 'grid' },
    { id: 'editorial', kind: 'editorial', title: 'Le journal' },
  ],
};

/**
 * Identity templates a merchant can adopt. The former universal storefront
 * identity is one of them: it is a merchant configuration, never a default
 * applied to another storefront.
 */
export const BRAND_TEMPLATES = {
  'roaring-twenties-paris': ROARING_TWENTIES_BRAND,
} as const satisfies Record<string, StorefrontBrandConfig>;

export type BrandTemplateId = keyof typeof BRAND_TEMPLATES;

/** The configuration a storefront uses before a merchant publishes anything. */
export const DEFAULT_BRAND_CONFIG: StorefrontBrandConfig = {
  name: 'VAARG',
  locale: 'en',
  voice: 'warm',
  shopperEnabled: true,
  density: 'balanced',
};
