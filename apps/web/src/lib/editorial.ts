/**
 * Editorial content (FL04): static, config-driven brand copy for the home
 * composition — no fabricated reviews, prices or product claims.
 */
export interface EditorialEntry {
  slug: string;
  title: string;
  excerpt: string;
  body: string;
}

export const EDITORIAL_ENTRIES: EditorialEntry[] = [
  {
    slug: 'materials-with-a-record',
    title: 'The details matter',
    excerpt: 'Get to know each piece through its materials, details and character.',
    body: 'Explore the information available for each object and find the one that feels right for you.',
  },
  {
    slug: 'fit-before-fashion',
    title: 'Made personal',
    excerpt: 'Discover the choices and finishes available for each piece.',
    body: 'Compare your options, explore the collection or ask the Personal Shopper for a little guidance.',
  },
];
