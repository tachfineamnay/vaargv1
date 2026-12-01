import { commercialEn, commercialFr, commercialDe } from './commerce-i18n';
import { accountEn, accountFr, accountDe } from './account-i18n';
import { merchantEn, merchantFr, merchantDe } from './merchant-i18n';
/**
 * Translation architecture (FL04): typed message keys, an English baseline
 * dictionary, and a `t()` with fallback — prepared so additional locales only
 * need a dictionary entry, without translating the whole application now.
 */
export type Locale = 'en' | 'fr' | 'de';
export function resolveLocale(language?: string): Locale {
  const locale = language?.toLowerCase().split('-')[0];
  return locale === 'fr' || locale === 'de' ? locale : 'en';
}

export const DEFAULT_LOCALE: Locale = 'en';

const en = {
  ...commercialEn,
  ...accountEn,
  ...merchantEn,
  'nav.collections': 'Collections',
  'nav.products': 'Products',
  'nav.search': 'Search',
  'nav.compare': 'Compare',
  'nav.preferences': 'Preferences',
  'common.retry': 'Try again',
  'common.apply': 'Apply filters',
  'common.clear': 'Clear',
  'common.next': 'Next',
  'common.previous': 'Previous',
  'common.viewAll': 'View all',
  'common.loading': 'Loading…',
  'common.backHome': 'Back to the storefront',
  'common.page': 'Page',
  'empty.notConfigured.title': 'Catalog not configured',
  'empty.notConfigured.description': 'This storefront has no configured catalog provider yet.',
  'empty.notSynced.title': 'Catalog not synced yet',
  'empty.notSynced.description': 'The first catalog sync has not completed for this storefront.',
  'empty.noResults.title': 'Nothing to show',
  'empty.noResults.description': 'No items matched the current state.',
  'empty.noSearch.title': 'Search the catalog',
  'empty.noSearch.description': 'Enter a query to search products.',
  'empty.noCollections.title': 'No collections yet',
  'empty.noCollections.description': 'Collections appear here after the first sync.',
  'empty.compareFew.title': 'Select at least two products',
  'empty.compareFew.description':
    'Add products to the comparison from any product card, then open this page.',
  'empty.notFound.title': 'Page not found',
  'empty.notFound.description': 'The page you requested does not exist.',
  'error.title': 'Something went wrong',
  'error.network': 'The storefront API could not be reached.',
  'error.timeout': 'The storefront API did not respond in time.',
  'error.invalidResponse': 'The storefront API returned an unexpected payload.',
  'error.invalidHost': 'This request carried an invalid storefront host.',
  'error.unknownStorefront': 'This domain is not configured as a storefront.',
  'error.notConfigured': 'The catalog provider is not configured for this storefront.',
  'error.notFound': 'The requested catalog entry was not found.',
  'error.badRequest': 'The request was rejected as invalid.',
  'error.unauthorized': 'Authentication is required for this action.',
  'error.forbidden': 'This action is not permitted.',
  'error.conflict': 'The request conflicts with the current state.',
  'error.unprocessable': 'The request could not be processed.',
  'error.unavailable': 'The storefront API is temporarily unavailable.',
  'error.internal': 'An unexpected internal error occurred.',
  'error.requestId': 'Reference',
  'status.NOT_CONFIGURED': 'Not configured',
  'status.NOT_SYNCED': 'Not synced',
  'status.IN_PROGRESS': 'Sync in progress',
  'status.STALE': 'Cached snapshot',
  'status.FRESH': 'Live',
  'status.updatedAt': 'Updated',
  'status.generation': 'Generation',
  'product.inStock': 'In stock',
  'product.outOfStock': 'Out of stock',
  'product.stockCount': '{count} in stock',
  'product.addCompare': 'Add to compare',
  'product.removeCompare': 'Remove from compare',
  'product.compareFull': 'Comparison is full (4 products)',
  'product.selectOptions': 'Select all options to see availability.',
  'product.combinationUnavailable': 'This combination is unavailable.',
  'product.priceRange': 'Price range',
  'product.compareAt': 'Was',
  'product.related': 'Related products',
  'product.relatedCollection': 'Shared collection',
  'product.relatedProductType': 'Same type: {value}',
  'product.compatibility': 'Compatibility',
  'product.compatibilityUnknown': 'Not declared by the merchant.',
  'product.personalization': 'Configuration options',
  'product.attributes': 'Attributes',
  'product.options': 'Options',
  'product.description': 'Description',
  'product.noDescription': 'No description provided.',
  'product.mediaCount': '{image} images · {video} videos',
  'product.viewDetails': 'View details',
  'product.backToProducts': 'All products',
  'filters.title': 'Filters',
  'filters.keyword': 'Keyword',
  'filters.availability': 'Availability',
  'filters.any': 'Any',
  'filters.inStock': 'In stock',
  'filters.outOfStock': 'Out of stock',
  'filters.productType': 'Product type',
  'filters.vendor': 'Vendor',
  'filters.priceMin': 'Min price',
  'filters.priceMax': 'Max price',
  'filters.attribute': 'Attributes',
  'filters.sort': 'Sort',
  'filters.facetsUnavailable':
    'Facets are unavailable right now — sorting, keyword and price filters still apply.',
  'sort.title-asc': 'Title A–Z',
  'sort.title-desc': 'Title Z–A',
  'sort.price-asc': 'Price low to high',
  'sort.price-desc': 'Price high to low',
  'sort.updated-desc': 'Newest first',
  'sort.updated-asc': 'Oldest first',
  'compare.title': 'Compare products',
  'compare.intro': 'Compare the details of selected pieces to find the right fit.',
  'catalog.intro': 'Explore the collection by universe, material or intention.',
  'account.privateSpace': 'Your private space, whenever you need it.',
  'account.privateIntro': 'Find your orders, preferences and conversations together in your account.',
  'studio.title': 'Engraving and presentation',
  'studio.intro': 'Choose a piece and variant to see its verified configuration options.',
  'studio.chooseVariant': 'Piece and variant',
  'studio.noVariants': 'No available variants',
  'studio.lookupUnavailable': 'Some product details could not be loaded. Try again to see all options.',
  'compare.remove': 'Remove',
  'compare.unavailable': 'Unavailable',
  'compare.trayCount': '{count} selected for comparison',
  'compare.trayCta': 'Compare now',
  'search.degraded': 'Semantic retrieval unavailable; showing lexical results.',
  'search.bounded': 'Top ranked matches shown. Refine your search for more specific results.',
  'search.title': 'Search',
  'search.placeholder': 'Search products…',
  'search.submit': 'Search',
  'search.resultsFor': 'Results for “{q}”',
  'prefs.title': 'Preferences',
  'prefs.session': 'Visitor session',
  'prefs.sessionLoading': 'Checking session…',
  'prefs.sessionActive': 'Active session',
  'prefs.sessionAnonymous': 'No active session',
  'prefs.sessionExpired': 'Session expired',
  'prefs.sessionError': 'Session error',
  'prefs.expiresAt': 'Expires',
  'prefs.sessionId': 'Session',
  'prefs.createSession': 'Create session',
  'prefs.restoreSession': 'Restore session',
  'prefs.refreshSession': 'Refresh session',
  'prefs.endSession': 'End session',
  'prefs.consents': 'Consent preferences',
  'prefs.consentsHint': 'Changes are recorded only for a verified customer identity.',
  'prefs.sessionRequired': 'Create a session to record consent changes.',
  'prefs.notLinked':
    'Not linked to a verified customer identity — updates require identity verification.',
  'prefs.granted': 'Granted',
  'prefs.withdrawn': 'Withdrawn',
  'prefs.notSet': 'Not set',
  'prefs.allow': 'Allow',
  'prefs.withdraw': 'Withdraw',
  'prefs.purpose.analytics': 'Analytics',
  'prefs.purpose.marketing_email': 'Email marketing',
  'prefs.purpose.marketing_push': 'Push notifications',
  'prefs.purpose.personalization': 'Personalization',
  'prefs.purpose.data_retention': 'Data retention',
  'archive.title': 'Archive collection',
  'archive.unavailable': 'Archive collection unavailable',
  'archive.gifts': 'Search results: gift boxes',
  'archive.personalization': 'Search results: personalization',
  'archive.description': 'Explore catalog search results for gift boxes and personalization.',
  'home.giftEyebrow': 'The art of giving',
  'home.giftIntro': 'Explore the collections by occasion, material or intention. Your Personal Shopper can help you find a piece to keep or give.',
  'catalogue.editorialTitle': 'Discover the worlds of the Atelier',
  'catalogue.craft': 'Craft & collections',
  'catalogue.universes': 'Worlds of the Maison',
  'account.secureAccess': 'Continue to the store’s secure sign-in.',
  'home.eyebrow': 'Atelier',
  'home.manifesto': 'The art of the object, made to',
  'home.manifestoEmphasis': 'last.',
  'home.intro': 'Explore the collection at your own pace or ask the Personal Shopper for guidance.',
  'home.explore': 'Explore the collection',
  'home.categoriesTitle': 'Shop by collection',
  'home.recentTitle': 'Recently updated',
  'home.editorialTitle': 'From the workshop',
  'home.viewCollections': 'All collections',
  'editorial.readMore': 'Journal',
  'boundary.label': 'Adaptive content boundary',
  'adaptive.returnToGeneral': 'Return to general exploration',
  'adaptive.freshness.fresh': 'Grounded live catalog',
  'adaptive.freshness.stale': 'Cached catalog snapshot',
  'adaptive.mode.adaptive': 'Personalized view',
  'adaptive.mode.baseline': 'Non-personalized market view',
  'adaptive.validationFallback': 'Showing standard storefront exploration.',
  'shopper.trigger': 'Personal Shopper',
  'shopper.title': 'Personal Shopper',
  'shopper.subtitle': 'A thoughtful guide to the collection.',
  'shopper.close': 'Close Personal Shopper',
  'shopper.newConversation': 'New conversation',
  'shopper.inputLabel': 'Ask the Personal Shopper',
  'shopper.placeholder': 'Ask about products, dimensions, compatibility, or comparisons…',
  'shopper.send': 'Send',
  'shopper.stop': 'Stop',
  'shopper.publishProposal': 'Apply to storefront',
  'shopper.publishedBadge': 'Applied to storefront',
  'shopper.staleProposal': 'Context updated — ask to refresh before applying.',
  'shopper.streaming': 'Checking live catalog…',
  'shopper.reconnecting': 'Reconnecting live stream…',
  'shopper.resynced': 'Synchronized latest session state.',
  'shopper.emptyHint':
    'Tell us what you are looking for, or explore the collection at your own pace.',
  'shopper.unavailableRuntime':
    'Personal Shopper is currently unavailable. Standard catalog search, filters, and adaptive sections remain active.',
  'shopper.sessionRequired': 'Start a visitor session to chat with the Personal Shopper.',
  'loading.page': 'Loading catalog…',
} as const;

export type MessageKey = keyof typeof en;

const dictionaries: Record<Locale, Partial<Record<MessageKey, string>>> = {
  en,
  fr: {
    ...commercialFr, ...accountFr, ...merchantFr,
    'nav.collections': 'Collections', 'nav.products': 'Pièces', 'nav.search': 'Rechercher', 'nav.compare': 'Comparer',
    'compare.title': 'Comparer les pièces', 'common.viewAll': 'Tout voir', 'compare.intro': 'Comparez les détails des pièces sélectionnées pour trouver celle qui vous correspond.', 'catalog.intro': 'Explorez la collection par univers, matière ou intention.',
    'account.privateSpace': 'Votre espace privé, à toute heure.', 'account.privateIntro': 'Retrouvez vos commandes, préférences et échanges dans votre compte.',
    'studio.title': 'Gravure et présentation', 'studio.intro': 'Choisissez une pièce et sa variante pour découvrir les options vérifiées.', 'studio.chooseVariant': 'Pièce et variante', 'studio.noVariants': 'Aucune variante disponible', 'studio.lookupUnavailable': 'Certains détails sont indisponibles. Réessayez pour afficher toutes les options.',
    'archive.title': 'Coffre d’Archives', 'archive.gifts': 'Résultats : coffrets cadeaux', 'archive.personalization': 'Résultats : personnalisation', 'archive.unavailable': 'Collection d’archives indisponible', 'archive.description': 'Découvrez les résultats du catalogue pour les coffrets cadeaux et la personnalisation.',
    'home.giftEyebrow': 'Art d’offrir', 'home.giftIntro': 'Explorez les collections par occasion, matière ou intention. Le Personal Shopper vous accompagne pour choisir une pièce à conserver ou à offrir.',
    'catalogue.editorialTitle': 'Les univers de l’Atelier', 'catalogue.craft': 'Savoir-faire & collections', 'catalogue.universes': 'Univers de la Maison', 'account.secureAccess': 'Continuez vers la connexion sécurisée de la boutique.',
    'home.manifesto': 'L’art de l’objet, pensé pour', 'home.manifestoEmphasis': 'durer.', 'home.intro': 'Flânez librement ou confiez votre recherche au Personal Shopper.', 'home.explore': 'Parcourir l’exposition',
    'home.categoriesTitle': 'Explorer les collections', 'home.viewCollections': 'Toutes les collections', 'search.title': 'Recherche', 'search.placeholder': 'Rechercher une pièce…',
    'search.submit': 'Rechercher', 'common.apply': 'Appliquer les filtres', 'common.backHome': 'Retour à la boutique',
    'filters.title': 'Filtres', 'filters.keyword': 'Mot-clé', 'filters.availability': 'Disponibilité', 'filters.any': 'Tous', 'filters.inStock': 'Disponible', 'filters.outOfStock': 'Indisponible', 'filters.productType': 'Type de pièce', 'filters.vendor': 'Maison', 'filters.priceMin': 'Prix minimum', 'filters.priceMax': 'Prix maximum', 'filters.attribute': 'Caractéristiques', 'filters.sort': 'Trier', 'filters.facetsUnavailable': 'Certains filtres sont momentanément indisponibles.',
    'sort.title-asc': 'Nom A–Z', 'sort.title-desc': 'Nom Z–A', 'sort.price-asc': 'Prix croissant', 'sort.price-desc': 'Prix décroissant', 'sort.updated-desc': 'Plus récents', 'sort.updated-asc': 'Plus anciens',
    'status.NOT_CONFIGURED': 'Non configuré', 'status.NOT_SYNCED': 'Non synchronisé', 'status.IN_PROGRESS': 'Synchronisation en cours', 'status.STALE': 'Données en cache', 'status.FRESH': 'À jour', 'status.updatedAt': 'Mis à jour', 'status.generation': 'Version', 'product.compareAt': 'Avant',
    'product.addCompare': 'Comparer', 'product.removeCompare': 'Retirer du comparatif', 'product.compareFull': 'Comparatif complet (4 pièces)', 'compare.remove': 'Retirer', 'compare.unavailable': 'Indisponible', 'compare.trayCount': '{count} pièce(s) à comparer', 'compare.trayCta': 'Comparer', 'common.clear': 'Effacer',
    'shopper.subtitle': 'Un regard attentif sur la collection.', 'shopper.close': 'Fermer le Personal Shopper', 'shopper.newConversation': 'Nouvelle conversation', 'shopper.inputLabel': 'Demander au Personal Shopper', 'shopper.placeholder': 'Posez une question sur les pièces, leurs dimensions ou leur compatibilité…', 'shopper.send': 'Envoyer', 'shopper.stop': 'Arrêter', 'shopper.emptyHint': 'Dites-nous ce que vous cherchez ou découvrez la collection à votre rythme.', 'shopper.streaming': 'Recherche dans la collection…', 'shopper.reconnecting': 'Reconnexion…', 'shopper.resynced': 'Conversation synchronisée.', 'shopper.sessionRequired': 'Démarrez une session pour discuter avec le Personal Shopper.', 'shopper.unavailableRuntime': 'Le Personal Shopper est momentanément indisponible. Vous pouvez continuer à découvrir la collection.',
  },
  de: {
    ...commercialDe, ...accountDe, ...merchantDe,
    'nav.collections': 'Kollektionen', 'nav.products': 'Produkte', 'nav.search': 'Suche', 'nav.compare': 'Vergleichen',
    'compare.title': 'Stücke vergleichen', 'common.viewAll': 'Alle ansehen', 'compare.intro': 'Vergleichen Sie die Details ausgewählter Stücke und finden Sie das passende Objekt.', 'catalog.intro': 'Entdecken Sie die Kollektion nach Themenwelt, Material oder Anlass.',
    'account.privateSpace': 'Ihr privater Bereich, jederzeit.', 'account.privateIntro': 'Finden Sie Bestellungen, Vorlieben und Gespräche in Ihrem Konto.',
    'studio.title': 'Gravur und Präsentation', 'studio.intro': 'Wählen Sie ein Stück und eine Variante, um verifizierte Optionen zu sehen.', 'studio.chooseVariant': 'Stück und Variante', 'studio.noVariants': 'Keine Varianten verfügbar', 'studio.lookupUnavailable': 'Einige Produktdetails konnten nicht geladen werden. Versuchen Sie es erneut.',
    'archive.title': 'Archivkollektion', 'archive.gifts': 'Suchergebnisse: Geschenksets', 'archive.personalization': 'Suchergebnisse: Personalisierung', 'archive.unavailable': 'Archivkollektion nicht verfügbar', 'archive.description': 'Entdecken Sie Suchergebnisse für Geschenksets und Personalisierung.',
    'home.giftEyebrow': 'Die Kunst des Schenkens', 'home.giftIntro': 'Entdecken Sie Kollektionen nach Anlass, Material oder Absicht. Der Personal Shopper unterstützt Sie bei der Auswahl.',
    'catalogue.editorialTitle': 'Die Welten des Ateliers', 'catalogue.craft': 'Handwerk & Kollektionen', 'catalogue.universes': 'Welten der Maison', 'account.secureAccess': 'Weiter zur sicheren Anmeldung des Shops.',
    'home.manifesto': 'Die Kunst des Objekts, gemacht für', 'home.manifestoEmphasis': 'die Dauer.', 'home.intro': 'Entdecken Sie die Kollektion oder lassen Sie sich vom Personal Shopper beraten.', 'home.explore': 'Kollektion entdecken',
    'home.categoriesTitle': 'Kollektionen entdecken', 'home.viewCollections': 'Alle Kollektionen', 'search.title': 'Suche', 'search.placeholder': 'Produkte suchen…',
    'search.submit': 'Suchen', 'common.apply': 'Filter anwenden', 'common.backHome': 'Zurück zum Shop',
    'filters.title': 'Filter', 'filters.keyword': 'Suchbegriff', 'filters.availability': 'Verfügbarkeit', 'filters.any': 'Alle', 'filters.inStock': 'Verfügbar', 'filters.outOfStock': 'Nicht verfügbar', 'filters.productType': 'Produkttyp', 'filters.vendor': 'Marke', 'filters.priceMin': 'Mindestpreis', 'filters.priceMax': 'Höchstpreis', 'filters.attribute': 'Merkmale', 'filters.sort': 'Sortieren', 'filters.facetsUnavailable': 'Einige Filter sind derzeit nicht verfügbar.',
    'sort.title-asc': 'Name A–Z', 'sort.title-desc': 'Name Z–A', 'sort.price-asc': 'Preis aufsteigend', 'sort.price-desc': 'Preis absteigend', 'sort.updated-desc': 'Neueste zuerst', 'sort.updated-asc': 'Älteste zuerst',
    'status.NOT_CONFIGURED': 'Nicht konfiguriert', 'status.NOT_SYNCED': 'Nicht synchronisiert', 'status.IN_PROGRESS': 'Synchronisierung läuft', 'status.STALE': 'Zwischengespeichert', 'status.FRESH': 'Aktuell', 'status.updatedAt': 'Aktualisiert', 'status.generation': 'Version', 'product.compareAt': 'Vorher',
    'product.addCompare': 'Vergleichen', 'product.removeCompare': 'Aus Vergleich entfernen', 'product.compareFull': 'Vergleich voll (4 Stücke)', 'compare.remove': 'Entfernen', 'compare.unavailable': 'Nicht verfügbar', 'compare.trayCount': '{count} Stücke zum Vergleich', 'compare.trayCta': 'Vergleichen', 'common.clear': 'Leeren',
    'shopper.subtitle': 'Ihr persönlicher Begleiter durch die Kollektion.', 'shopper.close': 'Personal Shopper schließen', 'shopper.newConversation': 'Neues Gespräch', 'shopper.inputLabel': 'Personal Shopper fragen', 'shopper.placeholder': 'Fragen Sie nach Produkten, Maßen oder passenden Kombinationen…', 'shopper.send': 'Senden', 'shopper.stop': 'Stoppen', 'shopper.emptyHint': 'Sagen Sie uns, was Sie suchen, oder entdecken Sie die Kollektion in Ihrem eigenen Tempo.', 'shopper.streaming': 'Kollektion wird durchsucht…', 'shopper.reconnecting': 'Verbindung wird wiederhergestellt…', 'shopper.resynced': 'Gespräch synchronisiert.', 'shopper.sessionRequired': 'Starten Sie eine Sitzung für das Gespräch mit dem Personal Shopper.', 'shopper.unavailableRuntime': 'Der Personal Shopper ist vorübergehend nicht verfügbar. Sie können die Kollektion weiter entdecken.',
  },
};

export function t(
  key: MessageKey,
  params?: Record<string, string | number>,
  locale: Locale = DEFAULT_LOCALE,
): string {
  let text: string = dictionaries[locale][key] ?? en[key] ?? key;
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      text = text.split(`{${name}}`).join(String(value));
    }
  }
  return text;
}

/** Locale-aware money formatting driven by the verified price currency. */
export function formatMoney(
  price: { amount: string; currencyCode: string },
  locale: Locale = DEFAULT_LOCALE,
): string {
  const value = Number(price.amount);
  if (!Number.isFinite(value)) return `${price.amount} ${price.currencyCode}`;
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: price.currencyCode,
    }).format(value);
  } catch {
    return `${price.amount} ${price.currencyCode}`;
  }
}

/** Deterministic UTC date/time rendering for freshness timestamps. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${new Intl.DateTimeFormat(DEFAULT_LOCALE, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(date)} UTC`;
}
