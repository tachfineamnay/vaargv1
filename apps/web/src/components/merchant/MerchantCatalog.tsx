'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import Link from 'next/link';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime, type MessageKey } from '../../lib/i18n';
import { getIntegration, getShopifyIntegration, getMerchantCatalogStatus, getMerchantProduct, listMerchantCollections, listMerchantProducts, syncMerchantCatalog, type MerchantCondition, type MerchantResult } from '../../lib/merchant-client';
import { MerchantNotice, Restricted, useMerchant, useMerchantResource } from './MerchantShell';

const copy = {
  en: {
    intro: 'Your connected catalog, in one place.', provider: 'Products, prices and inventory are managed in your commerce provider. Synchronize to refresh this view.',
    products: 'Products', collections: 'Collections', search: 'Search the catalog', searchAction: 'Search', clear: 'Clear', all: 'All products', available: 'Available', unavailable: 'Unavailable',
    status: 'Catalog status', updated: 'Last synchronized', sync: 'Synchronize catalog', resume: 'Continue synchronization', syncing: 'Synchronizing…', progress: 'Synchronization is in progress. Continue to process the remaining items.',
    failed: 'Synchronization could not be completed. Check your connection and try again.', configure: 'Manage connections', empty: 'No items found. Connect a store or adjust your search.',
    details: 'View details', close: 'Close details', variants: 'Variants and inventory', manage: 'Manage in', sku: 'SKU', stock: 'Available quantity', unknown: 'Not provided', price: 'Price', collectionCount: 'products', more: 'Next page', back: 'Previous page', collectionFilter: 'Collection',
  },
  fr: {
    intro: 'Votre catalogue connecté, réuni au même endroit.', provider: 'Les produits, les prix et les stocks sont gérés chez votre fournisseur. Synchronisez pour actualiser cette vue.',
    products: 'Produits', collections: 'Collections', search: 'Rechercher dans le catalogue', searchAction: 'Rechercher', clear: 'Effacer', all: 'Tous les produits', available: 'Disponible', unavailable: 'Indisponible',
    status: 'État du catalogue', updated: 'Dernière synchronisation', sync: 'Synchroniser le catalogue', resume: 'Continuer la synchronisation', syncing: 'Synchronisation…', progress: 'La synchronisation est en cours. Continuez pour traiter les éléments restants.',
    failed: 'La synchronisation a échoué. Vérifiez votre connexion et réessayez.', configure: 'Gérer les connexions', empty: 'Aucun élément trouvé. Connectez une boutique ou modifiez votre recherche.',
    details: 'Voir les détails', close: 'Fermer les détails', variants: 'Variantes et stocks', manage: 'Gérer dans', sku: 'Référence', stock: 'Quantité disponible', unknown: 'Non indiquée', price: 'Prix', collectionCount: 'produits', more: 'Page suivante', back: 'Page précédente', collectionFilter: 'Collection',
  },
  de: {
    intro: 'Ihr verbundener Katalog an einem Ort.', provider: 'Produkte, Preise und Bestand werden bei Ihrem Commerce-Anbieter verwaltet. Synchronisieren Sie, um diese Ansicht zu aktualisieren.',
    products: 'Produkte', collections: 'Kollektionen', search: 'Katalog durchsuchen', searchAction: 'Suchen', clear: 'Zurücksetzen', all: 'Alle Produkte', available: 'Verfügbar', unavailable: 'Nicht verfügbar',
    status: 'Katalogstatus', updated: 'Zuletzt synchronisiert', sync: 'Katalog synchronisieren', resume: 'Synchronisierung fortsetzen', syncing: 'Synchronisierung läuft…', progress: 'Die Synchronisierung läuft. Setzen Sie sie fort, um die übrigen Artikel zu verarbeiten.',
    failed: 'Die Synchronisierung konnte nicht abgeschlossen werden. Prüfen Sie Ihre Verbindung und versuchen Sie es erneut.', configure: 'Verbindungen verwalten', empty: 'Keine Artikel gefunden. Verbinden Sie einen Shop oder ändern Sie Ihre Suche.',
    details: 'Details ansehen', close: 'Details schließen', variants: 'Varianten und Bestand', manage: 'Verwalten in', sku: 'Artikelnummer', stock: 'Verfügbare Menge', unknown: 'Nicht angegeben', price: 'Preis', collectionCount: 'Produkte', more: 'Nächste Seite', back: 'Vorherige Seite', collectionFilter: 'Kollektion',
  },
} as const;

type Copy = typeof copy.en | typeof copy.fr | typeof copy.de;

export function MerchantCatalog(): ReactElement {
  const { locale, t } = useCommerceI18n();
  const text = copy[locale];
  const { can } = useMerchant();
  const [tab, setTab] = useState<'products' | 'collections'>('products');
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [collection, setCollection] = useState('');
  const [cursor, setCursor] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [selection, setSelection] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncError, setSyncError] = useState<MerchantCondition | null>(null);
  const [inProgress, setInProgress] = useState(false);
  const [version, setVersion] = useState(0);
  const status = useMerchantResource(getMerchantCatalogStatus, [version]);
  if (!can('catalog:read')) return <Restricted />;

  function resetPage() { setCursor(''); setHistory([]); setSelection(''); }
  function search(event: FormEvent) { event.preventDefault(); setQuery(input.trim()); resetPage(); }
  function changeTab(next: 'products' | 'collections') { setTab(next); setCollection(''); setInput(''); setQuery(''); resetPage(); }
  function nextPage(next: string) { setHistory(previous => [...previous, cursor]); setCursor(next); setSelection(''); }
  function previousPage() { setCursor(history[history.length - 1] ?? ''); setHistory(previous => previous.slice(0, -1)); setSelection(''); }
  async function synchronize(resume: boolean) {
    setBusy(true); setSyncError(null);
    let result = await syncMerchantCatalog(resume ? 'step' : 'start');
    // Import in bounded batches, so a large catalog can be resumed safely.
    for (let i = 0; result.ok && result.data.status !== 'complete' && i < 10; i++) result = await syncMerchantCatalog('step');
    if (!result.ok) setSyncError(result.condition);
    else setInProgress(result.data.status !== 'complete');
    setBusy(false); setVersion(value => value + 1);
  }

  const syncing = inProgress || (status.state.status === 'ready' && status.state.data.status === 'IN_PROGRESS');
  return <div className="merchant-catalog merchant-workspace-content" data-testid="merchant-catalog">
    <section className="studio-catalog-overview">
      <div><p className="studio-kicker">VAARG · COMMERCE</p><h2>{text.intro}</h2><p>{text.provider}</p></div>
      <div className="studio-catalog-health">
        <span className="studio-label">{text.status}</span>
        {status.state.status === 'loading' ? <span role="status">{t('merchant.loading')}</span> : null}
        {status.state.status === 'error' ? <MerchantNotice condition={status.state.condition} onRetry={() => void status.reload()} /> : null}
        {status.state.status === 'ready' ? <><strong>{t(`status.${status.state.data.status}` as MessageKey)}</strong><span>{text.updated}: {formatDateTime(status.state.data.completedAt)}</span></> : null}
      </div>
      <div className="studio-catalog-actions">
        {can('catalog:sync') ? <button type="button" className="btn" disabled={busy || status.state.status === 'loading'} onClick={() => void synchronize(syncing)}>{busy ? text.syncing : syncing ? text.resume : text.sync}</button> : null}
        {can('settings:read') ? <Link href="/merchant/settings#connections" className="studio-text-link">{text.configure}</Link> : null}
      </div>
      {syncing && !busy ? <p className="studio-catalog-feedback" role="status">{text.progress}</p> : null}
      {syncError ? <div className="studio-catalog-feedback" role="alert"><p>{text.failed}</p><MerchantNotice condition={syncError} /></div> : null}
    </section>

    <div className="studio-catalog-bar">
      <div className="studio-tabs" aria-label={t('merchant.nav.catalog')}>
        <button type="button" aria-pressed={tab === 'products'} onClick={() => changeTab('products')}>{text.products}</button>
        <button type="button" aria-pressed={tab === 'collections'} onClick={() => changeTab('collections')}>{text.collections}</button>
      </div>
      <form className="studio-catalog-search" onSubmit={search}>
        <label className="sr-only" htmlFor="catalog-search">{text.search}</label>
        <input id="catalog-search" value={input} onChange={event => setInput(event.target.value)} placeholder={text.search} maxLength={200} />
        <button type="submit" className="btn btn--small">{text.searchAction}</button>
      </form>
    </div>
    {collection ? <p className="studio-filter">{text.collectionFilter}: <strong>{collection}</strong> <button type="button" className="link-button" onClick={() => { setCollection(''); resetPage(); }}>{text.clear}</button></p> : null}
    {tab === 'products'
      ? <Products key={`products-${version}`} text={text} query={query} cursor={cursor} history={history} collection={collection} selection={selection} onSelect={setSelection} onNext={nextPage} onPrevious={previousPage} />
      : <Collections key={`collections-${version}`} text={text} query={query} cursor={cursor} history={history} onChoose={handle => { setCollection(handle); setTab('products'); setInput(''); setQuery(''); resetPage(); }} onNext={nextPage} onPrevious={previousPage} />}
  </div>;
}

function Products({ text, query, cursor, history, collection, selection, onSelect, onNext, onPrevious }: { text: Copy; query: string; cursor: string; history: string[]; collection: string; selection: string; onSelect: (value: string) => void; onNext: (value: string) => void; onPrevious: () => void }): ReactElement {
  const { t, formatMoney } = useCommerceI18n();
  const products = useMerchantResource(() => listMerchantProducts({ q: query, cursor, collection }), [query, cursor, collection]);
  if (products.state.status === 'loading') return <p role="status">{t('merchant.loading')}</p>;
  if (products.state.status === 'error') return <MerchantNotice condition={products.state.condition} onRetry={() => void products.reload()} />;
  const data = products.state.data;
  return <>
    {data.items.length === 0 ? <div className="merchant-empty-panel">{text.empty}</div> : <div className="studio-product-list">{data.items.map(product => <article key={product.id} className="studio-product-row">
      <div className="studio-product-image">{product.image ? <img src={product.image.url} alt={product.image.altText ?? ''} loading="lazy" /> : <span aria-hidden="true">◇</span>}</div>
      <div className="studio-product-name"><strong>{product.title}</strong><span>{[product.vendor, product.productType].filter(Boolean).join(' · ') || product.handle}</span></div>
      <span className="studio-product-price">{product.priceMin ? formatMoney(product.priceMin) : '—'}</span>
      <span className={`studio-availability ${product.availableForSale ? 'is-available' : ''}`}>{product.availableForSale ? text.available : text.unavailable}</span>
      <button className="btn btn--ghost btn--small" type="button" aria-expanded={selection === product.handle} onClick={() => onSelect(selection === product.handle ? '' : product.handle)}>{selection === product.handle ? text.close : text.details}</button>
      {selection === product.handle ? <ProductDetail handle={product.handle} text={text} /> : null}
    </article>)}</div>}
    <Pagination text={text} cursor={data.nextCursor} hasPrevious={history.length > 0} onNext={onNext} onPrevious={onPrevious} />
  </>;
}

function ProductDetail({ handle, text }: { handle: string; text: Copy }): ReactElement {
  const { t, formatMoney } = useCommerceI18n();
  const { can } = useMerchant();
  const detail = useMerchantResource(() => getMerchantProduct(handle), [handle]);
  if (detail.state.status === 'loading') return <p role="status">{t('merchant.loading')}</p>;
  if (detail.state.status === 'error') return <MerchantNotice condition={detail.state.condition} onRetry={() => void detail.reload()} />;
  return <div className="studio-product-detail"><h3>{text.variants}</h3>{can('settings:read') ? <ProviderEditor id={detail.state.data.summary.id} text={text} /> : null}<div className="studio-variant-list">{detail.state.data.variants.map(variant => <div key={variant.id}>
    <strong>{variant.title}</strong><span>{text.sku}: {variant.sku || '—'}</span><span>{text.stock}: {variant.quantityAvailable ?? text.unknown}</span><span>{text.price}: {formatMoney(variant.price)}</span><span>{variant.availableForSale ? text.available : text.unavailable}</span>
  </div>)}</div></div>;
}

type ProviderLink = { ready: boolean; domain: string | null; website: string | null };

function ProviderEditor({ id, text }: { id: string; text: Copy }): ReactElement | null {
  const provider = id.startsWith('woo://product/') ? 'woocommerce' : 'shopify';
  const connection = useMerchantResource(async (): Promise<MerchantResult<ProviderLink>> => {
    if (provider === 'shopify') {
      const state = await getShopifyIntegration();
      if (!state.ok) return state;
      return { ok: true as const, data: { ready: state.data.status === 'CONNECTED', domain: state.data.domain ?? null, website: null } };
    }
    const state = await getIntegration('woocommerce');
    if (!state.ok) return state;
    return { ok: true as const, data: { ready: state.data.status === 'CONFIGURED', domain: null, website: state.data.website ?? null } };
  }, [provider]);
  if (connection.state.status !== 'ready' || !connection.state.data.ready) return null;
  const number = provider === 'shopify' ? /^gid:\/\/shopify\/Product\/(\d+)$/.exec(id)?.[1] : /^woo:\/\/product\/([1-9]\d*)$/.exec(id)?.[1];
  if (!number) return null;
  let href: string;
  if (provider === 'shopify') {
    const domain = connection.state.data.domain;
    if (!domain || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain)) return null;
    href = `https://${domain}/admin/products/${number}`;
  } else {
    try {
      const website = new URL(connection.state.data.website ?? '');
      if (website.protocol !== 'https:' || website.username || website.password) return null;
      href = `${website.href.replace(/\/$/, '')}/wp-admin/post.php?post=${number}&action=edit`;
    } catch { return null; }
  }
  return <p><a className="studio-text-link" href={href} target="_blank" rel="noopener noreferrer">{text.manage} {provider === 'shopify' ? 'Shopify' : 'WooCommerce'}</a></p>;
}

function Collections({ text, query, cursor, history, onChoose, onNext, onPrevious }: { text: Copy; query: string; cursor: string; history: string[]; onChoose: (handle: string) => void; onNext: (value: string) => void; onPrevious: () => void }): ReactElement {
  const { t } = useCommerceI18n();
  const collections = useMerchantResource(() => listMerchantCollections({ q: query, cursor }), [query, cursor]);
  if (collections.state.status === 'loading') return <p role="status">{t('merchant.loading')}</p>;
  if (collections.state.status === 'error') return <MerchantNotice condition={collections.state.condition} onRetry={() => void collections.reload()} />;
  const data = collections.state.data;
  return <>
    {data.items.length === 0 ? <div className="merchant-empty-panel">{text.empty}</div> : <div className="studio-collection-grid">{data.items.map(item => <button type="button" className="studio-collection" key={item.id} onClick={() => onChoose(item.handle)}>
      <span className="studio-collection-image">{item.image ? <img src={item.image.url} alt="" loading="lazy" /> : <span aria-hidden="true">◇</span>}</span><strong>{item.title}</strong><span>{item.productCount} {text.collectionCount}</span>
    </button>)}</div>}
    <Pagination text={text} cursor={data.nextCursor} hasPrevious={history.length > 0} onNext={onNext} onPrevious={onPrevious} />
  </>;
}

function Pagination({ text, cursor, hasPrevious, onNext, onPrevious }: { text: Copy; cursor: string | null; hasPrevious: boolean; onNext: (value: string) => void; onPrevious: () => void }): ReactElement | null {
  if (!hasPrevious && !cursor) return null;
  return <div className="studio-pagination">{hasPrevious ? <button type="button" className="btn btn--ghost btn--small" onClick={onPrevious}>{text.back}</button> : null}{cursor ? <button type="button" className="btn btn--ghost btn--small" onClick={() => onNext(cursor)}>{text.more}</button> : null}</div>;
}
