'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import { z } from 'zod';
import { get, post, type MerchantCondition } from '../../lib/merchant-client';
import { useCommerceI18n } from '../useCommerceI18n';
import { MerchantNotice, useMerchantResource } from './MerchantShell';

const brand = z.object({ name: z.string().min(1).max(60), locale: z.enum(['en', 'fr', 'de']), accent: z.enum(['gold', 'burgundy', 'blue']).optional() });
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
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MerchantCondition | null>(null);
  const [message, setMessage] = useState('');
  const latest = data.state.status === 'ready' ? data.state.data.revisions[0] : undefined;
  const visibleName = edited ? name : latest?.config.name ?? '';
  const visibleLocale = edited ? language : latest?.config.locale ?? locale;
  const visibleAccent = edited ? accent : latest?.config.accent ?? 'gold';
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(null); setMessage('');
    const result = await post('storefront/drafts', { name: visibleName, locale: visibleLocale, accent: visibleAccent }, raw => revision.parse(raw));
    setBusy(false);
    if (result.ok) { setEdited(false); setMessage(copy[9]!); await data.reload(); } else setError(result.condition);
  }
  async function publish(number: number) {
    setBusy(true); setError(null); setMessage('');
    const result = await post(`storefront/${number}/publish`, {}, raw => revision.parse(raw));
    setBusy(false);
    if (result.ok) { setEdited(false); setMessage(copy[6]!); await data.reload(); } else setError(result.condition);
  }
  return <section className="prefs__card" aria-labelledby="storefront-title">
    <h2 id="storefront-title">{copy[0]}</h2>
    {data.state.status === 'loading' ? <p role="status">{t('merchant.loading')}</p> : null}
    {data.state.status === 'error' ? <MerchantNotice condition={data.state.condition} onRetry={() => void data.reload()} /> : null}
    {data.state.status === 'ready' ? <>
      <form className="account-form" onSubmit={event => void save(event)}>
        <label>{copy[1]}<input maxLength={60} required disabled={!writable || busy} value={visibleName} onChange={event => { setName(event.target.value); setLanguage(visibleLocale); setAccent(visibleAccent); setEdited(true); setMessage(''); }} /></label>
        <label>{copy[2]}<select value={visibleLocale} disabled={!writable || busy} onChange={event => { setName(visibleName); setLanguage(event.target.value as 'en' | 'fr' | 'de'); setAccent(visibleAccent); setEdited(true); setMessage(''); }}><option value="en">English</option><option value="fr">Français</option><option value="de">Deutsch</option></select></label>
        <label>{locale === 'fr' ? 'Couleur' : locale === 'de' ? 'Farbe' : 'Accent colour'}<select value={visibleAccent} disabled={!writable || busy} onChange={event => { setName(visibleName); setLanguage(visibleLocale); setAccent(event.target.value as 'gold' | 'burgundy' | 'blue'); setEdited(true); setMessage(''); }}><option value="gold">{locale === 'fr' ? 'Or' : locale === 'de' ? 'Gold' : 'Gold'}</option><option value="burgundy">{locale === 'fr' ? 'Bordeaux' : locale === 'de' ? 'Burgunder' : 'Burgundy'}</option><option value="blue">{locale === 'fr' ? 'Bleu' : locale === 'de' ? 'Blau' : 'Blue'}</option></select></label>
        <div><strong>{copy[3]}</strong><p style={{ color: { gold: '#795b28', burgundy: '#7a2940', blue: '#24557a' }[visibleAccent] }}>{visibleName || '—'}</p></div>
        {writable ? <button className="btn btn--small" disabled={busy || !visibleName.trim()} type="submit">{copy[4]}</button> : null}
      </form>
      <ul className="prefs__list">{data.state.data.revisions.map(item => <li key={item.id}><span>{copy[10]} {item.revision} · {item.config.name}</span><span>{item.status === 'active' ? copy[6] : item.status === 'draft' ? copy[7] : copy[8]}</span>{writable && item.status !== 'active' ? <button className="btn btn--ghost btn--small" type="button" disabled={busy} onClick={() => void publish(item.revision)}>{item.status === 'draft' ? copy[5] : copy[8]}</button> : null}</li>)}</ul>
    </> : null}
    {error ? <MerchantNotice condition={error} /> : null}{message ? <p role="status">{message}</p> : null}
  </section>;
}
