'use client';

import { useState, type ReactElement } from 'react';
import Link from 'next/link';
import { MerchantNotice } from '../../components/merchant/MerchantShell';
import {
  AtelierIcon, AtelierBadge, AtelierEmptyState, AtelierSelect, AtelierTextarea, AtelierChoiceControl, AtelierToast, BentoFeatureCard, CalibreComparator, StickyShopperDock, AtelierErrorState, AtelierInput, AtelierLoadingState,
  AtelierSuccessState, Button, COLOR_TOKENS, ConciergeSectionNav, ConversationThread,
  EditorialCard, FilterTabGroup, LiquidGlassShell, MaisonMark, MemoryLedgerCard, OrderTrackingTimeline, ProductTileCard,
  RADIUS_TOKENS, SPACING_TOKENS, TYPOGRAPHY_TOKENS, ToggleChip,
} from '../../design-system';

const sections = ['Foundations', 'Controls', 'Commerce', 'Concierge', 'Conversation', 'Merchant', 'States'] as const;

/** An interactive inventory of the components used by the storefront. */
export default function DesignSystemPage(): ReactElement {
  const [section, setSection] = useState<string>('All');
  const [tab, setTab] = useState('one');
  const [pressed, setPressed] = useState(false);
  const [value, setValue] = useState('');
  const [selected, setSelected] = useState('one');
  const [workspace, setWorkspace] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const show = (name: string) => section === 'All' || section === name;
  const product = <ProductTileCard href="/products" alt="" kicker="VAARG" name="Product title" subtitle="Component preview" price="—" availability={null} actions={<Button size="sm" disabled>Action</Button>} />;
  return (
    <div className="design-showcase">
      <header className="studio-intro page-head"><div><p className="studio-intro__eyebrow">VAARG · Atelier</p><h1>Design system</h1><p className="page-head__text">Foundations, components and interaction states used across the application.</p></div></header>
      <div className="design-showcase__filters" aria-label="Component sections">
        {['All', ...sections].map((name) => <ToggleChip key={name} pressed={section === name} onClick={() => setSection(name)}>{name}</ToggleChip>)}
      </div>

      {show('Foundations') && <section className="design-showcase__section"><p className="studio-intro__eyebrow">01 · Foundations</p><h2>Colour, type and spacing</h2>
        <div className="premium-token-grid">{COLOR_TOKENS.map((token) => <div key={token.token}><span className="premium-swatch" style={{ background: `var(${token.token})` }} /><strong>{token.name}</strong><br /><small>{token.token}</small></div>)}</div>
        <div className="design-showcase__grid"><EditorialCard><h3>Typography</h3>{TYPOGRAPHY_TOKENS.map((token) => <p key={token.token}><strong>{token.name}</strong> · {token.fontFamily} · {token.size} / {token.lineHeight}</p>)}</EditorialCard><EditorialCard><h3>Spacing &amp; radius</h3>{SPACING_TOKENS.map((token) => <p key={token.token}>{token.name} · {token.value}</p>)}{RADIUS_TOKENS.map((token) => <p key={token.token}>{token.name} · {token.value}</p>)}</EditorialCard></div>
      </section>}
      {show('Controls') && <section className="design-showcase__section"><h2>Controls &amp; surfaces</h2>
        <LiquidGlassShell sticky={false} brandSlot={<span className="flex items-center gap-2"><MaisonMark />Atelier</span>} trailingSlot={<Link className="btn btn--small" href="/products">Catalogue</Link>} />
        <EditorialCard><div className="design-showcase__row"><Button>Primary</Button><Button variant="secondary">Secondary</Button><Button variant="champagne">Champagne</Button><Button variant="burgundy">Burgundy</Button><Button disabled>Disabled</Button><Button isLoading>Loading</Button></div>
          <div className="design-showcase__row"><AtelierBadge variant="espresso">Espresso</AtelierBadge><AtelierBadge variant="sandstone">Sandstone</AtelierBadge><AtelierBadge variant="success">Success</AtelierBadge><AtelierBadge variant="error">Error</AtelierBadge></div>
          <div className="design-showcase__grid"><AtelierInput label="Input" value={value} onChange={(event) => setValue(event.target.value)} hint="A reusable labelled field" /><AtelierInput label="Error" error="Check this field" /></div>
          <div className="design-showcase__grid"><AtelierTextarea label="Textarea" rows={3} /><AtelierSelect label="Select"><option>Option one</option><option>Option two</option></AtelierSelect><AtelierChoiceControl checked={pressed} onChange={setPressed} label="Choice" /><AtelierToast message="Inline notification" inlinePreview /></div>
          <div className="design-showcase__row"><FilterTabGroup ariaLabel="Example options" options={[{ id: 'one', label: 'Option one' }, { id: 'two', label: 'Option two' }]} activeId={tab} onSelect={setTab} /><ToggleChip pressed={pressed} onClick={() => setPressed(!pressed)}>Toggle</ToggleChip></div>
        </EditorialCard>
      </section>}
      {show('Commerce') && <section className="design-showcase__section"><p className="studio-intro__eyebrow">03 · Commerce</p><h2>Product card at two widths</h2><div className="design-showcase__grid"><div><h3>Desktop</h3><div className="design-showcase__product">{product}</div></div><div><h3>Mobile · 390px</h3><div className="design-showcase__mobile">{product}</div></div></div><BentoFeatureCard href="/products" alt="" kicker="Atelier" title="Feature card" price="—" /><CalibreComparator eyebrow="Comparison" heading="Comparator preview" items={[{id:"one", name:"A",pieceName:"Piece A",movement:"—",diameter:"—",priceDisplay:"—"},{id:"two",name:"B",pieceName:"Piece B",movement:"—",diameter:"—",priceDisplay:"—"}]} selectedId={selected} onSelect={item=>setSelected(item.id)} /></section>}
      {show('Concierge') && <section className="design-showcase__section"><p className="studio-intro__eyebrow">04 · Concierge</p><h2>Navigation, memory &amp; tracking</h2>
        <ConciergeSectionNav ariaLabel="Account sections" activePath="/account" items={[{ href: '/account', label: 'Overview' }, { href: '/account/orders', label: 'Orders' }, { href: '/account/preferences', label: 'Preferences' }]} />
        <div className="design-showcase__grid"><ul className="prefs__list"><MemoryLedgerCard id="preview" category="Category" source="Source" actions={<Button size="sm" disabled>Action</Button>}><p>Memory component preview</p></MemoryLedgerCard></ul><OrderTrackingTimeline orderNumber="Order" statusLabel="Status" heading="Tracking" stages={[{ id: 'preview', label: 'Status', detail: 'Fulfillment details' }]} /></div>
      </section>}
      {show('Conversation') && <section className="design-showcase__section"><p className="studio-intro__eyebrow">05 · Conversation</p><h2>Personal Shopper</h2><EditorialCard surface="espresso"><ConversationThread messages={[{ id: 'example', role: 'user', text: 'Message preview' }]} /></EditorialCard><StickyShopperDock fixed={false} isScrolled={false} isWorkspaceOpen={workspace} onToggleWorkspace={()=>setWorkspace(!workspace)} onSendMessage={setMessage} starterPrompts={[{label:"Explore",prompt:"Explore"}]} inputLabel="Message" toggleLabel="Open" sendLabel="Send" /><AtelierToast message={message} inlinePreview onDismiss={()=>setMessage(null)} /></section>}
      {show('Merchant') && <section className="design-showcase__section"><h2>Merchant workspace</h2><EditorialCard><div className="design-showcase__row">{(['chart','account','segment','campaign','support','settings'] as const).map(name => <span key={name} className="inline-flex gap-2 items-center"><AtelierIcon name={name} />{name}</span>)}</div><MerchantNotice condition="FORBIDDEN" /></EditorialCard></section>}
      {show('States') && <section className="design-showcase__section"><h2>Loading, empty, error &amp; success</h2><div className="design-showcase__grid"><AtelierLoadingState label="Loading" rows={1} /><AtelierEmptyState title="No results" description="An empty state." compact /><AtelierErrorState title="Unable to load" message="An error state." onRetry={() => setMessage('Retry requested')} /><AtelierSuccessState eyebrow="Complete" title="Saved" description="A success state." /></div><AtelierToast message={message === 'Retry requested' ? message : null} inlinePreview onDismiss={() => setMessage(null)} /></section>}
    </div>
  );
}
