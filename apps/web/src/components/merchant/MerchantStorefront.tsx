'use client';

import { useEffect, useMemo, useState, type FormEvent, type ReactElement } from 'react';
import {
  BRAND_TEMPLATES,
  storefrontBrandConfigSchema,
  type BrandSection,
  type BrandSectionKind,
  type StorefrontBrandConfig,
} from '@vaarg/shared';
import {
  getStorefrontRevision,
  getStorefrontRevisions,
  listMerchantCollections,
  listMerchantProducts,
  publishStorefrontRevision,
  saveStorefrontDraft,
  type MerchantCondition,
} from '../../lib/merchant-client';
import { brandCssVariables } from '../../lib/brand';
import { brandEditorialEntries, buildBrandSections } from '../../lib/brand-composition';
import { SectionRenderer } from '../SectionRenderer';
import { useCommerceI18n } from '../useCommerceI18n';
import { MerchantNotice, useMerchantResource } from './MerchantShell';

type Copy = {
  title: string;
  hint: string;
  identity: string;
  tokens: string;
  imagery: string;
  messaging: string;
  navigation: string;
  editorial: string;
  sections: string;
  brandName: string;
  brandHeadline: string;
  brandDescription: string;
  language: string;
  accent: string;
  surface: string;
  ink: string;
  accentColor: string;
  muted: string;
  displayFont: string;
  bodyFont: string;
  density: string;
  logoUrl: string;
  logoAlt: string;
  heroImageUrl: string;
  heroImageAlt: string;
  announcement: string;
  headline: string;
  subheadline: string;
  addNavigation: string;
  addEditorial: string;
  addSection: string;
  remove: string;
  moveUp: string;
  moveDown: string;
  preview: string;
  desktop: string;
  mobile: string;
  saveDraft: string;
  publish: string;
  published: string;
  draft: string;
  archived: string;
  restore: string;
  saved: string;
  revision: string;
  history: string;
  previewRevision: string;
  applyTemplate: string;
  invalid: string;
  sectionKind: string;
  sectionTitle: string;
  sectionHandles: string;
  shopperEnabled: string;
  archiveEnabled: string;
  brandVoice: string;
  voiceWarm: string;
  voiceConcise: string;
  voiceEditorial: string;
};

const COPY: Record<'en' | 'fr' | 'de', Copy> = {
  en: {
    title: 'Brand Studio', hint: 'Your configuration becomes public only when you publish a revision. Drafts stay in this studio.',
    identity: 'Identity', tokens: 'Design tokens', imagery: 'Imagery', messaging: 'Brand messaging',
    navigation: 'Navigation', editorial: 'Editorial content', sections: 'Storefront sections',
    brandName: 'Brand name', brandHeadline: 'Brand headline', brandDescription: 'Store description',
    language: 'Language', accent: 'Accent colour', surface: 'Surface', ink: 'Ink', accentColor: 'Accent', muted: 'Muted',
    displayFont: 'Display typeface', bodyFont: 'Body typeface', density: 'Visual density',
    logoUrl: 'Logo URL (https)', logoAlt: 'Logo alternative text', heroImageUrl: 'Hero image URL (https)', heroImageAlt: 'Hero image alternative text',
    announcement: 'Announcement', headline: 'Headline', subheadline: 'Sub-headline',
    addNavigation: 'Add navigation entry', addEditorial: 'Add editorial entry', addSection: 'Add section',
    remove: 'Remove', moveUp: 'Move up', moveDown: 'Move down',
    preview: 'Preview', desktop: 'Desktop', mobile: 'Mobile', saveDraft: 'Save draft', publish: 'Publish',
    published: 'Published', draft: 'Draft', archived: 'Archived', restore: 'Restore', saved: 'Draft saved',
    revision: 'Revision', history: 'Revision history', previewRevision: 'Preview revision',
    applyTemplate: 'Apply the Roaring 20s Paris identity', invalid: 'The configuration is not valid yet.',
    sectionKind: 'Section', sectionTitle: 'Title', sectionHandles: 'Catalog handles (comma separated)',
    shopperEnabled: 'Enable Personal Shopper', archiveEnabled: 'Show the archive',
    brandVoice: 'Brand voice', voiceWarm: 'Warm', voiceConcise: 'Concise', voiceEditorial: 'Editorial',
  },
  fr: {
    title: 'Studio de marque', hint: 'Votre configuration devient publique uniquement à la publication. Les brouillons restent dans ce studio.',
    identity: 'Identité', tokens: 'Jetons de design', imagery: 'Imagery', messaging: 'Message de marque',
    navigation: 'Navigation', editorial: 'Contenu éditorial', sections: 'Sections de vitrine',
    brandName: 'Nom de la marque', brandHeadline: 'Signature de marque', brandDescription: 'Description de la boutique',
    language: 'Langue', accent: 'Couleur d’accent', surface: 'Fond', ink: 'Encre', accentColor: 'Accent', muted: 'Secondaire',
    displayFont: 'Police de titre', bodyFont: 'Police de texte', density: 'Densité visuelle',
    logoUrl: 'URL du logo (https)', logoAlt: 'Texte alternatif du logo', heroImageUrl: 'URL de l’image heroesque (https)', heroImageAlt: 'Texte alternatif de l’image',
    announcement: 'Annonce', headline: 'Titre', subheadline: 'Sous-titre',
    addNavigation: 'Ajouter une entrée de navigation', addEditorial: 'Ajouter un contenu éditorial', addSection: 'Ajouter une section',
    remove: 'Supprimer', moveUp: 'Monter', moveDown: 'Descendre',
    preview: 'Aperçu', desktop: 'Ordinateur', mobile: 'Mobile', saveDraft: 'Enregistrer le brouillon', publish: 'Publier',
    published: 'Publié', draft: 'Brouillon', archived: 'Archivé', restore: 'Restaurer', saved: 'Brouillon enregistré',
    revision: 'Version', history: 'Historique des versions', previewRevision: 'Voir la version',
    applyTemplate: 'Appliquer l’identité Roaring 20s Paris', invalid: 'La configuration n’est pas encore valide.',
    sectionKind: 'Section', sectionTitle: 'Titre', sectionHandles: 'References catalogue (séparées par des virgules)',
    shopperEnabled: 'Activer le Personal Shopper', archiveEnabled: 'Afficher le Coffre d’Archives',
    brandVoice: 'Voix de la marque', voiceWarm: 'Chaleureuse', voiceConcise: 'Directe', voiceEditorial: 'Éditoriale',
  },
  de: {
    title: 'Brand Studio', hint: 'Ihre Konfiguration wird erst mit der Veröffentlichung öffentlich. Entwürfe bleiben in diesem Studio.',
    identity: 'Identität', tokens: 'Design-Tokens', imagery: 'Bildwelt', messaging: 'Markenbotschaft',
    navigation: 'Navigation', editorial: 'Redaktionelle Inhalte', sections: 'Storefront-Abschnitte',
    brandName: 'Markenname', brandHeadline: 'Markenbotschaft', brandDescription: 'Shop-Beschreibung',
    language: 'Sprache', accent: 'Akzentfarbe', surface: 'Fläche', ink: 'Tinte', accentColor: 'Akzent', muted: 'Sekundär',
    displayFont: 'Schrift für Titel', bodyFont: 'Schrift für Text', density: 'Visuelle Dichte',
    logoUrl: 'Logo-URL (https)', logoAlt: 'Alternativtext des Logos', heroImageUrl: 'Hero-Bild-URL (https)', heroImageAlt: 'Alternativtext des Hero-Bilds',
    announcement: 'Ankündigung', headline: 'Überschrift', subheadline: 'Unterzeile',
    addNavigation: 'Navigationseintrag hinzufügen', addEditorial: 'Redaktionellen Inhalt hinzufügen', addSection: 'Abschnitt hinzufügen',
    remove: 'Entfernen', moveUp: 'Nach oben', moveDown: 'Nach unten',
    preview: 'Vorschau', desktop: 'Desktop', mobile: 'Mobil', saveDraft: 'Entwurf speichern', publish: 'Veröffentlichen',
    published: 'Veröffentlicht', draft: 'Entwurf', archived: 'Archiviert', restore: 'Wiederherstellen', saved: 'Entwurf gespeichert',
    revision: 'Version', history: 'Versionsverlauf', previewRevision: 'Version ansehen',
    applyTemplate: 'Roaring-20s-Paris-Identität anwenden', invalid: 'Die Konfiguration ist noch nicht gültig.',
    sectionKind: 'Abschnitt', sectionTitle: 'Titel', sectionHandles: 'Katalog-Referenzen (kommagetrennt)',
    shopperEnabled: 'Personal Shopper aktivieren', archiveEnabled: 'Archiv anzeigen',
    brandVoice: 'Markenstimme', voiceWarm: 'Herzlich', voiceConcise: 'Direkt', voiceEditorial: 'Redaktionell',
  },
};

const SECTION_KINDS: BrandSectionKind[] = ['hero', 'featured-products', 'collections', 'editorial', 'recommendations', 'campaign', 'bento'];

function emptyConfig(): StorefrontBrandConfig {
  return { name: '', locale: 'en', accent: 'gold', voice: 'warm', shopperEnabled: true, density: 'balanced' };
}

function toConfig(value: unknown): StorefrontBrandConfig {
  const parsed = storefrontBrandConfigSchema.safeParse(value);
  return parsed.success ? parsed.data : emptyConfig();
}

/**
 * Brand Studio: a merchant edits the identity, the design tokens, the imagery,
 * the messaging, the navigation, the editorial content and the storefront
 * sections. The preview renders the real storefront section components with
 * the real catalog data; publishing is explicit and atomic.
 */
export function MerchantStorefront({ writable }: { writable: boolean }): ReactElement {
  const { locale, t } = useCommerceI18n();
  const copy = COPY[locale];
  const revisions = useMerchantResource(() => getStorefrontRevisions(), []);
  const productResource = useMerchantResource(() => listMerchantProducts({}), []);
  const collectionResource = useMerchantResource(() => listMerchantCollections({}), []);

  const [config, setConfig] = useState<StorefrontBrandConfig>(emptyConfig());
  const [selectedRevision, setSelectedRevision] = useState<number | null>(null);

  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MerchantCondition | null>(null);
  const [message, setMessage] = useState('');
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');

  const history = revisions.state.status === 'ready' ? revisions.state.data.revisions : [];
  const selected = history.find((item) => item.revision === selectedRevision) ?? history[0];

  useEffect(() => {
    if (!selected || edited) return;
    setConfig(toConfig(selected.config));
  }, [selected, edited]);

  const valid = storefrontBrandConfigSchema.safeParse(config).success;

  const edit = (patch: Partial<StorefrontBrandConfig>) => {
    setConfig((current) => ({ ...current, ...patch }));
    setEdited(true);
    setMessage('');
  };

  const editSection = (index: number, patch: Partial<BrandSection>) => {
    setConfig((current) => ({
      ...current,
      sections: (current.sections ?? []).map((section, position) =>
        position === index ? { ...section, ...patch } : section,
      ),
    }));
    setEdited(true);
  };

  const moveSection = (index: number, delta: number) => {
    setConfig((current) => {
      const sections = [...(current.sections ?? [])];
      const target = index + delta;
      if (target < 0 || target >= sections.length) return current;
      const [moved] = sections.splice(index, 1);
      sections.splice(target, 0, moved!);
      return { ...current, sections };
    });
    setEdited(true);
  };

  const removeSection = (index: number) => {
    setConfig((current) => ({
      ...current,
      sections: (current.sections ?? []).filter((_, position) => position !== index),
    }));
    setEdited(true);
  };

  const addSection = () => {
    setConfig((current) => ({
      ...current,
      sections: [
        ...(current.sections ?? []),
        { id: `section-${(current.sections?.length ?? 0) + 1}`, kind: 'featured-products', title: '' },
      ],
    }));
    setEdited(true);
  };

  // The preview always shows a real composition: the merchant's plan when
  // there is one, otherwise the default plan built from the same catalog data.
  // The preview always shows a real composition: the merchant's plan when
  // there is one, otherwise the default plan built from the same catalog data.
  const previewSections = useMemo(
    () =>
      buildBrandSections(
        config,
        {
          products: productResource.state.status === 'ready' ? productResource.state.data.items : [],
          collections: collectionResource.state.status === 'ready' ? collectionResource.state.data.items : [],
          editorial: brandEditorialEntries(config),
        },
        locale,
      ),
    [config, productResource.state, collectionResource.state, locale],
  );

  async function saveDraft(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError(null); setMessage('');
    const parsed = storefrontBrandConfigSchema.safeParse(config);
    if (!parsed.success) {
      setBusy(false);
      setError('INVALID');
      setMessage(copy.invalid);
      return;
    }
    const result = await saveStorefrontDraft(parsed.data);
    setBusy(false);
    if (result.ok) {
      setSelectedRevision(result.data.revision);
      setEdited(false);
      setMessage(copy.saved);
      await revisions.reload();
    } else setError(result.condition);
  }

  /** Load a revision (published or unpublished) into the preview. */
  async function previewRevisionConfig(revision: number) {
    setBusy(true); setError(null); setMessage('');
    const known = history.find((item) => item.revision === revision);
    if (known) {
      setConfig(toConfig(known.config));
      setSelectedRevision(known.revision);
      setEdited(false);
      setBusy(false);
      return;
    }
    const result = await getStorefrontRevision(revision);
    setBusy(false);
    if (!result.ok) { setError(result.condition); return; }
    setConfig(toConfig(result.data.config));
    setSelectedRevision(result.data.revision);
    setEdited(false);
  }

  async function publish(revision: number) {
    setBusy(true); setError(null); setMessage('');
    const result = await publishStorefrontRevision(revision);
    setBusy(false);
    if (result.ok) {
      setSelectedRevision(result.data.revision);
      setEdited(false);
      setMessage(copy.published);
      await revisions.reload();
    } else setError(result.condition);
  }

  const tokenStyle = brandCssVariables(config);

  return (
    <section id="storefront" className="prefs__card studio-storefront" aria-labelledby="storefront-title">
      <h2 id="storefront-title">{copy.title}</h2>
      <p className="prefs__note">{copy.hint}</p>
      {revisions.state.status === 'loading' ? <p role="status">{t('merchant.loading')}</p> : null}
      {revisions.state.status === 'error' ? <MerchantNotice condition={revisions.state.condition} onRetry={() => void revisions.reload()} /> : null}
      {error ? <MerchantNotice condition={error} /> : null}
      {message ? <p role="status">{message}</p> : null}

      <div className="studio-storefront-layout">
        <form className="account-form" onSubmit={(event) => void saveDraft(event)}>
          <fieldset>
            <legend>{copy.identity}</legend>
            <label>{copy.brandName}<input maxLength={60} required disabled={!writable || busy} value={config.name} onChange={(event) => edit({ name: event.target.value })} /></label>
            <label>{copy.brandHeadline}<input maxLength={120} disabled={!writable || busy} value={config.tagline ?? ''} onChange={(event) => edit({ tagline: event.target.value })} /></label>
            <label>{copy.brandDescription}<textarea maxLength={320} rows={3} disabled={!writable || busy} value={config.description ?? ''} onChange={(event) => edit({ description: event.target.value })} /></label>
            <label>{copy.language}<select value={config.locale} disabled={!writable || busy} onChange={(event) => edit({ locale: event.target.value as 'en' | 'fr' | 'de' })}><option value="en">English</option><option value="fr">Français</option><option value="de">Deutsch</option></select></label>
            <label>{copy.accent}<select value={config.accent ?? 'gold'} disabled={!writable || busy} onChange={(event) => edit({ accent: event.target.value as 'gold' | 'burgundy' | 'blue' })}><option value="gold">Gold</option><option value="burgundy">Burgundy</option><option value="blue">Blue</option></select></label>
            <label className="studio-check"><input type="checkbox" checked={config.shopperEnabled !== false} disabled={!writable || busy} onChange={(event) => edit({ shopperEnabled: event.target.checked })} />{copy.shopperEnabled}</label>
            <label className="studio-check"><input type="checkbox" checked={config.archiveEnabled !== false} disabled={!writable || busy} onChange={(event) => edit({ archiveEnabled: event.target.checked })} />{copy.archiveEnabled}</label>
            <label>{copy.brandVoice}<select value={config.voice ?? 'warm'} disabled={!writable || busy} onChange={(event) => edit({ voice: event.target.value as 'warm' | 'concise' | 'editorial' })}><option value="warm">{copy.voiceWarm}</option><option value="concise">{copy.voiceConcise}</option><option value="editorial">{copy.voiceEditorial}</option></select></label>
          </fieldset>

          <fieldset>
            <legend>{copy.tokens}</legend>
            <label>{copy.surface}<input maxLength={7} placeholder="#FAF7F2" disabled={!writable || busy} value={config.palette?.surface ?? ''} onChange={(event) => edit({ palette: { ...config.palette, surface: event.target.value } })} /></label>
            <label>{copy.ink}<input maxLength={7} placeholder="#1C1917" disabled={!writable || busy} value={config.palette?.ink ?? ''} onChange={(event) => edit({ palette: { ...config.palette, ink: event.target.value } })} /></label>
            <label>{copy.accentColor}<input maxLength={7} placeholder="#B8965A" disabled={!writable || busy} value={config.palette?.accent ?? ''} onChange={(event) => edit({ palette: { ...config.palette, accent: event.target.value } })} /></label>
            <label>{copy.muted}<input maxLength={7} placeholder="#575049" disabled={!writable || busy} value={config.palette?.muted ?? ''} onChange={(event) => edit({ palette: { ...config.palette, muted: event.target.value } })} /></label>
            <label>{copy.displayFont}<select value={config.typography?.display ?? 'playfair-display'} disabled={!writable || busy} onChange={(event) => edit({ typography: { ...config.typography, display: event.target.value as 'playfair-display' } })}><option value="playfair-display">Playfair</option><option value="system-sans">System sans</option><option value="mono-label">Mono</option></select></label>
            <label>{copy.bodyFont}<select value={config.typography?.body ?? 'voltaire-body'} disabled={!writable || busy} onChange={(event) => edit({ typography: { ...config.typography, body: event.target.value as 'voltaire-body' } })}><option value="voltaire-body">Voltaire</option><option value="system-sans">System sans</option><option value="mono-label">Mono</option></select></label>
            <label>{copy.density}<select value={config.density ?? 'balanced'} disabled={!writable || busy} onChange={(event) => edit({ density: event.target.value as 'airy' | 'balanced' | 'compact' })}><option value="airy">Airy</option><option value="balanced">Balanced</option><option value="compact">Compact</option></select></label>
          </fieldset>

          <fieldset>
            <legend>{copy.imagery}</legend>
            <label>{copy.logoUrl}<input type="url" maxLength={2048} placeholder="https://cdn.example.com/logo.svg" disabled={!writable || busy} value={config.logos?.primary?.src ?? ''} onChange={(event) => edit({ logos: { ...config.logos, primary: { src: event.target.value, alt: config.logos?.primary?.alt ?? config.name } } })} /></label>
            <label>{copy.logoAlt}<input maxLength={160} disabled={!writable || busy} value={config.logos?.primary?.alt ?? ''} onChange={(event) => edit({ logos: { ...config.logos, primary: { src: config.logos?.primary?.src ?? '', alt: event.target.value } } })} /></label>
            <label>{copy.heroImageUrl}<input type="url" maxLength={2048} placeholder="https://cdn.example.com/hero.jpg" disabled={!writable || busy} value={config.imagery?.hero?.src ?? ''} onChange={(event) => edit({ imagery: { ...config.imagery, hero: { src: event.target.value, alt: config.imagery?.hero?.alt ?? config.name } } })} /></label>
            <label>{copy.heroImageAlt}<input maxLength={160} disabled={!writable || busy} value={config.imagery?.hero?.alt ?? ''} onChange={(event) => edit({ imagery: { ...config.imagery, hero: { src: config.imagery?.hero?.src ?? '', alt: event.target.value } } })} /></label>
          </fieldset>

          <fieldset>
            <legend>{copy.messaging}</legend>
            <label>{copy.headline}<input maxLength={160} disabled={!writable || busy} value={config.messaging?.headline ?? ''} onChange={(event) => edit({ messaging: { ...config.messaging, headline: event.target.value } })} /></label>
            <label>{copy.subheadline}<input maxLength={320} disabled={!writable || busy} value={config.messaging?.subheadline ?? ''} onChange={(event) => edit({ messaging: { ...config.messaging, subheadline: event.target.value } })} /></label>
            <label>{copy.announcement}<input maxLength={160} disabled={!writable || busy} value={config.messaging?.announcement ?? ''} onChange={(event) => edit({ messaging: { ...config.messaging, announcement: event.target.value } })} /></label>
          </fieldset>

          <fieldset>
            <legend>{copy.navigation}</legend>
            {(config.navigation ?? []).map((item, index) => <div key={`nav-${index}`} className="prefs__row">
              <input aria-label={copy.navigation} maxLength={60} disabled={!writable || busy} value={item.label} onChange={(event) => edit({ navigation: (config.navigation ?? []).map((entry, position) => position === index ? { ...entry, label: event.target.value } : entry) })} />
              <input aria-label={copy.navigation} maxLength={200} disabled={!writable || busy} value={item.href} onChange={(event) => edit({ navigation: (config.navigation ?? []).map((entry, position) => position === index ? { ...entry, href: event.target.value } : entry) })} />
              <button type="button" className="btn btn--ghost btn--small" disabled={!writable || busy} onClick={() => edit({ navigation: (config.navigation ?? []).filter((_, position) => position !== index) })}>{copy.remove}</button>
            </div>)}
            <button type="button" className="btn btn--ghost btn--small" disabled={!writable || busy} onClick={() => edit({ navigation: [...(config.navigation ?? []), { label: '', href: '/' }] })}>{copy.addNavigation}</button>
          </fieldset>

          <fieldset>
            <legend>{copy.editorial}</legend>
            {(config.editorial ?? []).map((entry, index) => <div key={`editorial-${index}`} className="prefs__row">
              <input aria-label={copy.editorial} maxLength={64} disabled={!writable || busy} value={entry.slug} onChange={(event) => edit({ editorial: (config.editorial ?? []).map((item, position) => position === index ? { ...item, slug: event.target.value } : item) })} />
              <input aria-label={copy.editorial} maxLength={120} disabled={!writable || busy} value={entry.title} onChange={(event) => edit({ editorial: (config.editorial ?? []).map((item, position) => position === index ? { ...item, title: event.target.value } : item) })} />
              <textarea aria-label={copy.editorial} maxLength={1200} rows={2} disabled={!writable || busy} value={entry.body} onChange={(event) => edit({ editorial: (config.editorial ?? []).map((item, position) => position === index ? { ...item, body: event.target.value } : item) })} />
              <button type="button" className="btn btn--ghost btn--small" disabled={!writable || busy} onClick={() => edit({ editorial: (config.editorial ?? []).filter((_, position) => position !== index) })}>{copy.remove}</button>
            </div>)}
            <button type="button" className="btn btn--ghost btn--small" disabled={!writable || busy} onClick={() => edit({ editorial: [...(config.editorial ?? []), { slug: `entry-${(config.editorial?.length ?? 0) + 1}`, title: '', body: '' }] })}>{copy.addEditorial}</button>
          </fieldset>

          <fieldset>
            <legend>{copy.sections}</legend>
            {(config.sections ?? []).map((section, index) => <div key={section.id} className="prefs__row">
              <select aria-label={copy.sectionKind} disabled={!writable || busy} value={section.kind} onChange={(event) => editSection(index, { kind: event.target.value as BrandSectionKind })}>
                {SECTION_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}
              </select>
              <input aria-label={copy.sectionTitle} maxLength={120} disabled={!writable || busy} value={section.title ?? ''} onChange={(event) => editSection(index, { title: event.target.value })} />
              <input aria-label={copy.sectionHandles} maxLength={400} placeholder="handle-one, handle-two" disabled={!writable || busy} value={(section.productHandles ?? section.collectionHandles ?? []).join(', ')} onChange={(event) => {
                const handles = event.target.value.split(',').map((value) => value.trim()).filter(Boolean).slice(0, 12);
                editSection(index, section.kind === 'collections' ? { collectionHandles: handles } : { productHandles: handles });
              }} />
              <button type="button" className="btn btn--ghost btn--small" disabled={!writable || busy} onClick={() => moveSection(index, -1)}>{copy.moveUp}</button>
              <button type="button" className="btn btn--ghost btn--small" disabled={!writable || busy} onClick={() => moveSection(index, 1)}>{copy.moveDown}</button>
              <button type="button" className="btn btn--ghost btn--small" disabled={!writable || busy} onClick={() => removeSection(index)}>{copy.remove}</button>
            </div>)}
            <button type="button" className="btn btn--ghost btn--small" disabled={!writable || busy} onClick={addSection}>{copy.addSection}</button>
          </fieldset>

          {writable ? <div className="prefs__actions">
            <button className="btn btn--small" disabled={busy || !valid} type="submit">{copy.saveDraft}</button>
            <button className="btn btn--ghost btn--small" type="button" disabled={busy || !valid} onClick={() => edit(BRAND_TEMPLATES['roaring-twenties-paris'])}>{copy.applyTemplate}</button>
          </div> : null}
        </form>

        <div className="studio-preview-wrap">
          <div className="studio-preview-toolbar">
            <strong>{copy.preview}</strong>
            <div>
              <button type="button" aria-pressed={viewport === 'desktop'} onClick={() => setViewport('desktop')}>{copy.desktop}</button>
              <button type="button" aria-pressed={viewport === 'mobile'} onClick={() => setViewport('mobile')}>{copy.mobile}</button>
            </div>
          </div>
          <div className={`studio-preview-canvas studio-preview-canvas--${viewport}`}>
            <div className="studio-preview" style={tokenStyle} data-testid="brand-studio-preview">
              {previewSections.length
                ? previewSections.map((section) => <SectionRenderer key={section.id} section={section} locale={locale} />)
                : <p className="prefs__note">{copy.invalid}</p>}
            </div>
          </div>
        </div>
      </div>

      <h3 className="studio-history-title">{copy.history}</h3>
      <ul className="prefs__list">
        {history.map((item) => <li key={item.id}>
          <span>{copy.revision} {item.revision} · {item.config.name}</span>
          <span>{item.status === 'active' ? copy.published : item.status === 'draft' ? copy.draft : copy.archived}</span>
          <button className="btn btn--ghost btn--small" type="button" disabled={busy} onClick={() => void previewRevisionConfig(item.revision)}>{copy.previewRevision}</button>
          {writable && item.status !== 'active' ? <button className="btn btn--ghost btn--small" type="button" disabled={busy} onClick={() => void publish(item.revision)}>{item.status === 'draft' ? copy.publish : copy.restore}</button> : null}
        </li>)}
      </ul>
    </section>
  );
}
