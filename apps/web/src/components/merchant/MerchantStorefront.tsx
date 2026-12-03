'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import { z } from 'zod';
import { get, post, type MerchantCondition } from '../../lib/merchant-client';
import { useCommerceI18n } from '../useCommerceI18n';
import { t as translate } from '../../lib/i18n';
import { MerchantNotice, useMerchantResource } from './MerchantShell';

const brand = z.object({ name: z.string().min(1).max(60), locale: z.enum(['en', 'fr', 'de']), accent: z.enum(['gold', 'burgundy', 'blue']).optional(), tagline: z.string().max(120).optional(), description: z.string().max(320).optional(), archiveEnabled: z.boolean().optional(), archiveGiftQuery: z.string().max(100).optional(), archivePersonalizationQuery: z.string().max(100).optional(), voice: z.enum(['warm', 'concise', 'editorial']).optional(), shopperEnabled: z.boolean().optional() });
const revision = z.object({ id: z.string().uuid(), revision: z.number().int().positive(), status: z.string(), config: brand, createdAt: z.string() });
const list = z.object({ revisions: z.array(revision) });

export function MerchantStorefront({ writable }: { writable: boolean }): ReactElement {
  const { locale, t } = useCommerceI18n();
  const copy = {
    en: ['Storefront identity', 'Brand name', 'Language', 'Preview', 'Save draft', 'Publish', 'Published', 'Draft', 'Restore', 'Saved', 'Revision'],
    fr: ['Identité de la vitrine', 'Nom de la marque', 'Langue', 'Aperçu', 'Enregistrer le brouillon', 'Publier', 'Publié', 'Brouillon', 'Restaurer', 'Enregistré', 'Version'],
    de: ['Shop-Identität', 'Markenname', 'Sprache', 'Vorschau', 'Entwurf speichern', 'Veröffentlichen', 'Veröffentlicht', 'Entwurf', 'Wiederherstellen', 'Gespeichert', 'Version'],
  }[locale];
  const data = useMerchantResource(() => get('storefront', raw => list.parse(raw)), []);
  const [name, setName] = useState('');
  const [language, setLanguage] = useState<'en' | 'fr' | 'de'>(locale);
  const [accent, setAccent] = useState<'gold' | 'burgundy' | 'blue'>('gold');
  const [tagline, setTagline] = useState('');
  const [description, setDescription] = useState('');
  const [voice, setVoice] = useState<'warm' | 'concise' | 'editorial'>('warm');
  const [shopperEnabled, setShopperEnabled] = useState(true);
  const [archiveEnabled, setArchiveEnabled] = useState(true);
  const [archiveGiftQuery, setArchiveGiftQuery] = useState('');
  const [archivePersonalizationQuery, setArchivePersonalizationQuery] = useState('');
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MerchantCondition | null>(null);
  const [message, setMessage] = useState('');
  const [selectedRevision, setSelectedRevision] = useState<number | null>(null);
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [previewPage, setPreviewPage] = useState<'home' | 'collections'>('home');
  const revisions = data.state.status === 'ready' ? data.state.data.revisions : [];
  const latest = revisions.find(item => item.revision === selectedRevision) ?? revisions[0];
  const visibleName = edited ? name : latest?.config.name ?? '';
  const visibleLocale = edited ? language : latest?.config.locale ?? locale;
  const visibleAccent = edited ? accent : latest?.config.accent ?? 'gold';
  const visibleTagline = edited ? tagline : latest?.config.tagline ?? '';
  const visibleDescription = edited ? description : latest?.config.description ?? '';
  const visibleVoice = edited ? voice : latest?.config.voice ?? 'warm';
  const visibleShopper = edited ? shopperEnabled : latest?.config.shopperEnabled ?? true;
  const visibleArchive = edited ? archiveEnabled : latest?.config.archiveEnabled ?? true;
  const visibleGiftQuery = edited ? archiveGiftQuery : latest?.config.archiveGiftQuery ?? '';
  const visiblePersonalizationQuery = edited ? archivePersonalizationQuery : latest?.config.archivePersonalizationQuery ?? '';
  function edit(patch: Partial<{ name: string; locale: 'en' | 'fr' | 'de'; accent: 'gold' | 'burgundy' | 'blue'; tagline: string; description: string; voice: 'warm' | 'concise' | 'editorial'; shopperEnabled: boolean; archiveEnabled: boolean; archiveGiftQuery: string; archivePersonalizationQuery: string }>) {
    setName(patch.name ?? visibleName); setLanguage(patch.locale ?? visibleLocale); setAccent(patch.accent ?? visibleAccent);
    setVoice(patch.voice ?? visibleVoice); setShopperEnabled(patch.shopperEnabled ?? visibleShopper);
    setTagline(patch.tagline ?? visibleTagline); setDescription(patch.description ?? visibleDescription);
    setArchiveEnabled(patch.archiveEnabled ?? visibleArchive);
    setArchiveGiftQuery(patch.archiveGiftQuery ?? visibleGiftQuery); setArchivePersonalizationQuery(patch.archivePersonalizationQuery ?? visiblePersonalizationQuery);
    setEdited(true); setMessage('');
  }
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(null); setMessage('');
    const result = await post('storefront/drafts', { name: visibleName, locale: visibleLocale, accent: visibleAccent, tagline: visibleTagline, description: visibleDescription, archiveEnabled: visibleArchive, archiveGiftQuery: visibleGiftQuery, archivePersonalizationQuery: visiblePersonalizationQuery, voice: visibleVoice, shopperEnabled: visibleShopper }, raw => revision.parse(raw));
    setBusy(false);
    if (result.ok) { setSelectedRevision(result.data.revision); setEdited(false); setMessage(copy[9]!); await data.reload(); } else setError(result.condition);
  }
  async function publish(number: number) {
    setBusy(true); setError(null); setMessage('');
    const result = await post(`storefront/${number}/publish`, {}, raw => revision.parse(raw));
    setBusy(false);
    if (result.ok) { setSelectedRevision(result.data.revision); setEdited(false); setMessage(copy[6]!); await data.reload(); } else setError(result.condition);
  }
  const previewCopy = {
    en: { hint: 'A preview of your storefront identity. Drafts are visible only here until published.', desktop: 'Desktop', mobile: 'Mobile', previewRevision: 'Preview revision', history: 'Revision history', archived: 'Archived' },
    fr: { hint: 'Aperçu de l’identité de votre vitrine. Les brouillons restent visibles ici jusqu’à leur publication.', desktop: 'Ordinateur', mobile: 'Mobile', previewRevision: 'Voir la version', history: 'Historique des versions', archived: 'Archivée' },
    de: { hint: 'Vorschau Ihrer Shop-Identität. Entwürfe sind bis zur Veröffentlichung nur hier sichtbar.', desktop: 'Desktop', mobile: 'Mobil', previewRevision: 'Version ansehen', history: 'Versionsverlauf', archived: 'Archiviert' },
  }[locale];
  const previewContent = {
    home: { en: 'Home', fr: 'Accueil', de: 'Startseite' }[visibleLocale],
    collections: translate('nav.collections', undefined, visibleLocale),
    headline: `${translate('home.manifesto', undefined, visibleLocale)} ${translate('home.manifestoEmphasis', undefined, visibleLocale)}`,
    description: translate('home.intro', undefined, visibleLocale),
    button: translate('home.explore', undefined, visibleLocale),
  };
  const aiCopy = {
    en: { title: 'Voice Card & Personal Shopper', voice: 'Brand voice', warm: 'Warm and welcoming', concise: 'Direct and concise', editorial: 'Refined and editorial', shopper: 'Enable Personal Shopper', note: 'These settings take effect when the draft is published. AI availability still depends on your configured runtime.' },
    fr: { title: 'Voice Card et Personal Shopper', voice: 'Voix de la marque', warm: 'Chaleureuse et accueillante', concise: 'Directe et concise', editorial: 'Raffinée et éditoriale', shopper: 'Activer le Personal Shopper', note: 'Ces réglages prennent effet à la publication. La disponibilité de l’IA dépend toujours de votre configuration.' },
    de: { title: 'Voice Card und Personal Shopper', voice: 'Markenstimme', warm: 'Herzlich und einladend', concise: 'Direkt und prägnant', editorial: 'Raffiniert und redaktionell', shopper: 'Personal Shopper aktivieren', note: 'Diese Einstellungen gelten nach der Veröffentlichung. Die KI-Verfügbarkeit hängt weiterhin von Ihrer Konfiguration ab.' },
  }[locale];
  return <section id="storefront" className="prefs__card studio-storefront" aria-labelledby="storefront-title">
    <h2 id="storefront-title">{copy[0]}</h2>
    {data.state.status === 'loading' ? <p role="status">{t('merchant.loading')}</p> : null}
    {data.state.status === 'error' ? <MerchantNotice condition={data.state.condition} onRetry={() => void data.reload()} /> : null}
    {data.state.status === 'ready' ? <>
      <p className="prefs__note">{previewCopy.hint}</p>
      <div className="studio-storefront-layout"><form className="account-form" onSubmit={event => void save(event)}>
        <label>{copy[1]}<input maxLength={60} required disabled={!writable || busy} value={visibleName} onChange={event => edit({ name: event.target.value })} /></label>
        <label>{locale === 'fr' ? 'Signature de marque' : locale === 'de' ? 'Markenbotschaft' : 'Brand headline'}<input maxLength={120} disabled={!writable || busy} value={visibleTagline} onChange={event => edit({ tagline: event.target.value })} /></label>
        <label>{locale === 'fr' ? 'Description de la boutique' : locale === 'de' ? 'Shop-Beschreibung' : 'Store description'}<textarea maxLength={320} rows={3} disabled={!writable || busy} value={visibleDescription} onChange={event => edit({ description: event.target.value })} /></label>
        <label>{copy[2]}<select value={visibleLocale} disabled={!writable || busy} onChange={event => edit({ locale: event.target.value as 'en' | 'fr' | 'de' })}><option value="en">English</option><option value="fr">Français</option><option value="de">Deutsch</option></select></label>
        <label>{locale === 'fr' ? 'Couleur' : locale === 'de' ? 'Farbe' : 'Accent colour'}<select value={visibleAccent} disabled={!writable || busy} onChange={event => edit({ accent: event.target.value as 'gold' | 'burgundy' | 'blue' })}><option value="gold">{locale === 'fr' ? 'Or' : 'Gold'}</option><option value="burgundy">{locale === 'fr' ? 'Bordeaux' : locale === 'de' ? 'Burgunder' : 'Burgundy'}</option><option value="blue">{locale === 'fr' ? 'Bleu' : locale === 'de' ? 'Blau' : 'Blue'}</option></select></label>
        <label className="studio-check"><input type="checkbox" checked={visibleArchive} disabled={!writable || busy} onChange={event => edit({ archiveEnabled: event.target.checked })} />{locale === 'fr' ? 'Afficher le Coffre d’Archives' : locale === 'de' ? 'Archiv anzeigen' : 'Show the archive'}</label>
        {visibleArchive ? <><label>{locale === 'fr' ? 'Recherche cadeaux' : locale === 'de' ? 'Suche für Geschenke' : 'Gift search'}<input maxLength={100} disabled={!writable || busy} value={visibleGiftQuery} placeholder="coffret cadeau" onChange={event => edit({ archiveGiftQuery: event.target.value })} /></label><label>{locale === 'fr' ? 'Recherche personnalisation' : locale === 'de' ? 'Suche für Personalisierung' : 'Personalization search'}<input maxLength={100} disabled={!writable || busy} value={visiblePersonalizationQuery} placeholder="personnalisation" onChange={event => edit({ archivePersonalizationQuery: event.target.value })} /></label></> : null}
        <fieldset className="studio-ai-settings"><legend>{aiCopy.title}</legend><label>{aiCopy.voice}<select value={visibleVoice} disabled={!writable || busy} onChange={event => edit({ voice: event.target.value as 'warm' | 'concise' | 'editorial' })}><option value="warm">{aiCopy.warm}</option><option value="concise">{aiCopy.concise}</option><option value="editorial">{aiCopy.editorial}</option></select></label><label className="studio-check"><input type="checkbox" checked={visibleShopper} disabled={!writable || busy} onChange={event => edit({ shopperEnabled: event.target.checked })} />{aiCopy.shopper}</label><p className="prefs__note">{aiCopy.note}</p></fieldset>
        {writable ? <button className="btn btn--small" disabled={busy || !visibleName.trim()} type="submit">{copy[4]}</button> : null}
      </form>
      <div className="studio-preview-wrap">
        <div className="studio-preview-toolbar"><strong>{copy[3]}</strong><div><button type="button" aria-pressed={viewport === 'desktop'} onClick={() => setViewport('desktop')}>{previewCopy.desktop}</button><button type="button" aria-pressed={viewport === 'mobile'} onClick={() => setViewport('mobile')}>{previewCopy.mobile}</button></div></div>
        <div className={`studio-preview-canvas studio-preview-canvas--${viewport}`}>
          <div className="studio-preview" style={{ '--preview-accent': { gold: '#795b28', burgundy: '#7a2940', blue: '#24557a' }[visibleAccent] } as import('react').CSSProperties}>
            <div className="studio-preview-brand">{visibleName || 'VAARG'}</div>
            <nav aria-label={copy[3]}><button type="button" aria-pressed={previewPage === 'home'} onClick={() => setPreviewPage('home')}>{previewContent.home}</button><button type="button" aria-pressed={previewPage === 'collections'} onClick={() => setPreviewPage('collections')}>{previewContent.collections}</button></nav>
            <div className="studio-preview-content"><span>{previewPage === 'home' ? previewContent.home : previewContent.collections}</span><h3>{previewPage === 'home' ? visibleTagline || previewContent.headline : previewContent.collections}</h3><p>{visibleDescription || previewContent.description}</p><div className="studio-preview-button">{previewContent.button}</div></div>
          </div>
        </div>
      </div></div>
      <h3 className="studio-history-title">{previewCopy.history}</h3>
      <ul className="prefs__list">{revisions.map(item => <li key={item.id}><span>{copy[10]} {item.revision} · {item.config.name}</span><span>{item.status === 'active' ? copy[6] : item.status === 'draft' ? copy[7] : previewCopy.archived}</span><button className="btn btn--ghost btn--small" type="button" disabled={busy} onClick={() => { setSelectedRevision(item.revision); setEdited(false); setMessage(''); }}>{previewCopy.previewRevision}</button>{writable && item.status !== 'active' ? <button className="btn btn--ghost btn--small" type="button" disabled={busy} onClick={() => void publish(item.revision)}>{item.status === 'draft' ? copy[5] : copy[8]}</button> : null}</li>)}</ul>
    </> : null}
    {error ? <MerchantNotice condition={error} /> : null}{message ? <p role="status">{message}</p> : null}
  </section>;
}
