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

export const EDITORIAL_BY_LOCALE: Record<'en' | 'fr' | 'de', EditorialEntry[]> = {
  en: EDITORIAL_ENTRIES,
  fr: [
    { slug: 'materials-with-a-record', title: 'Le sens du détail', excerpt: 'Découvrez chaque pièce à travers ses matières, ses détails et son caractère.', body: 'Explorez les informations disponibles et trouvez la pièce qui vous ressemble.' },
    { slug: 'fit-before-fashion', title: 'Une touche personnelle', excerpt: 'Découvrez les choix et finitions proposés pour chaque pièce.', body: 'Comparez les options et explorez librement la collection.' },
  ],
  de: [
    { slug: 'materials-with-a-record', title: 'Liebe zum Detail', excerpt: 'Entdecken Sie jedes Stück anhand seiner Materialien, Details und seines Charakters.', body: 'Erkunden Sie die verfügbaren Informationen und finden Sie das passende Stück.' },
    { slug: 'fit-before-fashion', title: 'Persönlich ausgewählt', excerpt: 'Entdecken Sie die verfügbaren Optionen und Ausführungen.', body: 'Vergleichen Sie Ihre Möglichkeiten und erkunden Sie die Kollektion.' },
  ],
};
