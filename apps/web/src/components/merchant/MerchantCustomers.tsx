'use client';

import { useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import Link from 'next/link';
import type { Customer360, CustomerDirectoryItem, Permission } from '@vaarg/shared';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime, type MessageKey } from '../../lib/i18n';
import { addCustomerNote, getCustomer, getCustomerOrders, listCustomers } from '../../lib/merchant-client';
import { MerchantNotice, Restricted, useMerchant, useMerchantResource } from './MerchantShell';

const LIFECYCLES = ['PROSPECT', 'NEW', 'ACTIVE', 'AT_RISK', 'LAPSED'] as const;
const SORTS = ['last_order_desc', 'last_seen_desc', 'created_desc', 'net_desc'] as const;

/** Customer directory: search, filters, sort and bounded keyset pagination (server authoritative). */
export function CustomerDirectory(): ReactElement {
  const { t, formatMoney } = useCommerceI18n();
  const { can } = useMerchant();
  const [draft, setDraft] = useState({ q: '', lifecycle: '', language: '', currency: '', sort: 'last_order_desc' as (typeof SORTS)[number] });
  const [filters, setFilters] = useState(draft);
  const [extra, setExtra] = useState<CustomerDirectoryItem[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const params = { q: filters.q || undefined, lifecycle: filters.lifecycle || undefined, language: filters.language || undefined, currency: filters.currency || undefined, sort: filters.sort };
  const { state, reload } = useMerchantResource(() => listCustomers(params), [filters.q, filters.lifecycle, filters.language, filters.currency, filters.sort]);
  const apply = (event: FormEvent) => {
    event.preventDefault();
    setExtra([]);
    setCursor(undefined);
    setFilters({ ...draft, currency: draft.currency.toUpperCase(), q: draft.q.trim() });
  };
  const more = async (next: string) => {
    const result = await listCustomers({ ...params, cursor: next });
    if (result.ok) {
      setExtra((items) => [...items, ...result.data.items]);
      setCursor(result.data.nextCursor);
    }
  };
  return (
    <div className="merchant-workspace-content merchant-customer-directory" data-testid="customer-directory">
      <form className="merchant-filters" onSubmit={apply}>
        <label className="merchant-filters__wide">
          {t('customers.search')}
          <input value={draft.q} onChange={(e) => setDraft({ ...draft, q: e.target.value })} maxLength={64} name="q" />
        </label>
        <label>
          {t('customers.lifecycle')}
          <select value={draft.lifecycle} onChange={(e) => setDraft({ ...draft, lifecycle: e.target.value })} name="lifecycle">
            <option value="">{t('customers.any')}</option>
            {LIFECYCLES.map((l) => <option key={l} value={l}>{t(`lifecycle.${l}`)}</option>)}
          </select>
        </label>
        <label>
          {t('customers.language')}
          <input value={draft.language} onChange={(e) => setDraft({ ...draft, language: e.target.value.toLowerCase() })} maxLength={3} pattern="[a-z]{2,3}" name="language" />
        </label>
        <label>
          {t('dashboard.currency')}
          <input value={draft.currency} onChange={(e) => setDraft({ ...draft, currency: e.target.value })} maxLength={3} pattern="[A-Za-z]{3}" name="currency" />
        </label>
        <label>
          {t('customers.sort')}
          <select value={draft.sort} onChange={(e) => setDraft({ ...draft, sort: e.target.value as (typeof SORTS)[number] })} name="sort">
            {SORTS.filter((s) => s !== 'net_desc' || can('customers:value')).map((s) => <option key={s} value={s}>{t(`customers.sort.${s}`)}</option>)}
          </select>
        </label>
        <button type="submit" className="btn btn--small">{t('merchant.apply')}</button>
      </form>
      {state.status === 'loading' ? <p className="state__detail">{t('merchant.loading')}</p> : null}
      {state.status === 'error' ? <MerchantNotice condition={state.condition} onRetry={() => void reload()} /> : null}
      {state.status === 'ready' ? (
        (() => {
          const items = [...state.data.items, ...extra];
          const next = cursor === undefined ? state.data.nextCursor : cursor;
          if (items.length === 0) return <section className="merchant-empty-panel" data-testid="customers-empty"><h2>{t("merchant.nav.customers")}</h2><p>{t("merchant.empty")}</p></section>;
          return (
            <section className="prefs__card">
              <p className="prefs__meta" data-testid="customers-total">
                {state.data.total.capped ? t('customers.totalCapped', { count: state.data.total.value }) : t('customers.total', { count: state.data.total.value })}
              </p>
              <div className="merchant-table" role="table" aria-label={t('merchant.nav.customers')}>
                {items.map((c) => (
                  <div role="row" key={c.customerId} className="merchant-table__row" data-testid="customer-row">
                    <span role="cell"><Link href={`/merchant/customers/${c.customerId}`}>{c.shopifyCustomerId ? `#${c.shopifyCustomerId}` : c.customerId.slice(0, 8)}</Link></span>
                    <span role="cell"><span className="merchant-status-chip">{t(`lifecycle.${c.lifecycle}`)}</span></span>
                    <span role="cell">{c.locale ?? '—'}</span>
                    <span role="cell">{t('customers.orders')}: {c.orderCount}</span>
                    <span role="cell">{t('customers.lastOrder')}: {formatDateTime(c.lastOrderAt)}</span>
                    <span role="cell">{c.accountLinked ? t('customers.linked') : t('customers.notLinked')}</span>
                    {c.net ? <span role="cell">{formatMoney(c.net)}</span> : null}
                  </div>
                ))}
              </div>
              {next ? <button type="button" className="btn btn--ghost btn--small" onClick={() => void more(next)} data-testid="customers-more">{t('merchant.loadMore')}</button> : null}
            </section>
          );
        })()
      ) : null}
    </div>
  );
}

function Section({ title, section, children, testId }: { title: string; section: { access: 'GRANTED' | 'RESTRICTED' }; children: () => ReactNode; testId: string }): ReactElement {
  return (
    <section className="prefs__card" data-testid={testId} data-access={section.access}>
      <h2>{title}</h2>
      {section.access === 'RESTRICTED' ? <Restricted /> : children()}
    </section>
  );
}

/** Customer 360 with purpose-restricted sections (restricted sections carry no data). */
export function Customer360View({ customerId }: { customerId: string }): ReactElement {
  const { t } = useCommerceI18n();
  const { state, reload, setState } = useMerchantResource(() => getCustomer(customerId), [customerId]);
  if (state.status === 'loading') return <p className="state__detail">{t('merchant.loading')}</p>;
  if (state.status === 'error') return <MerchantNotice condition={state.condition} onRetry={() => void reload()} />;
  return <Customer360Body data={state.data} onChange={(data) => setState({ status: 'ready', data })} />;
}

function Customer360Body({ data, onChange }: { data: Customer360; onChange: (data: Customer360) => void }): ReactElement {
  const { t, formatMoney } = useCommerceI18n();
  const { can } = useMerchant();
  const [moreOrders, setMoreOrders] = useState<{ items: NonNullable<Extract<Customer360['orders'], { access: 'GRANTED' }>['data']>['items']; next: string | null } | null>(null);
  const id = data.identity;
  return (
    <div className="merchant-360 merchant-workspace-content" data-testid="customer-360">
      <section className="prefs__card merchant-profile-hero" data-testid="c360-identity">
        <h2>{t('c360.identity')}</h2>
        <p className="merchant-profile-id">{id.shopifyCustomerId ? `Shopify #${id.shopifyCustomerId}` : id.customerId}</p>
        <p className="prefs__meta">{t(`lifecycle.${id.lifecycle}`)} · {id.locale ?? '—'} · {id.accountLinked ? t('customers.linked') : t('customers.notLinked')}</p>
        <p className="prefs__meta">{formatDateTime(id.firstVerifiedAt)} · {formatDateTime(id.lastSeenAt)}</p>
      </section>
      <Section title={t('c360.lastPurchase')} section={data.lastPurchase} testId="c360-last-purchase">
        {() => data.lastPurchase.access === 'GRANTED' && data.lastPurchase.data ? (
          <p>{data.lastPurchase.data.name} · {formatDateTime(data.lastPurchase.data.processedAt)} · {formatMoney(data.lastPurchase.data.total)}</p>
        ) : <p className="prefs__note">{t('merchant.empty')}</p>}
      </Section>
      <Section title={t('c360.value')} section={data.value} testId="c360-value">
        {() => data.value.access === 'GRANTED' && data.value.data.length ? (
          <ul className="prefs__list">
            {data.value.data.map((v) => (
              <li key={v.currency} data-testid={`c360-value-${v.currency}`}>
                <span className="prefs__purpose">{v.currency}</span>
                <span>{formatMoney(v.net)}</span>
                <span className="prefs__meta">{formatMoney(v.gross)} − {formatMoney(v.refunded)} · {v.orderCount}</span>
                <span className="prefs__meta">{t('c360.rfm', { r: v.rfm.r, f: v.rfm.f, m: v.rfm.m })} ({v.model})</span>
              </li>
            ))}
          </ul>
        ) : <p className="prefs__note">{t('merchant.empty')}</p>}
      </Section>
      <Section title={t('c360.orders')} section={data.orders} testId="c360-orders">
        {() => {
          if (data.orders.access !== 'GRANTED') return null;
          const items = [...data.orders.data.items, ...(moreOrders?.items ?? [])];
          const next = moreOrders ? moreOrders.next : data.orders.data.nextCursor;
          if (!items.length) return <p className="prefs__note">{t('merchant.empty')}</p>;
          return (
            <>
              <ul className="prefs__list">
                {items.map((o) => (
                  <li key={o.orderRef}>
                    <span className="prefs__purpose">{o.name}</span>
                    <span className="prefs__meta">{formatDateTime(o.processedAt)}</span>
                    <span>{formatMoney(o.total)}</span>
                    {Number(o.refunded.amount) > 0 ? <span className="prefs__meta">−{formatMoney(o.refunded)} = {formatMoney(o.net)}</span> : null}
                    <span className="prefs__state">{o.cancelled ? t('orders.cancelled') : o.fulfillmentStatus}</span>
                  </li>
                ))}
              </ul>
              {next ? (
                <button type="button" className="btn btn--ghost btn--small" onClick={() => void getCustomerOrders(id.customerId, next).then((r) => r.ok && setMoreOrders({ items: [...(moreOrders?.items ?? []), ...r.data.items], next: r.data.nextCursor }))}>
                  {t('merchant.loadMore')}
                </button>
              ) : null}
            </>
          );
        }}
      </Section>
      <Section title={t('c360.preferences')} section={data.preferences} testId="c360-preferences">
        {() => data.preferences.access === 'GRANTED' ? (
          <>
            <ul className="prefs__list">
              {data.preferences.data.declared.map((p) => (
                <li key={`${p.key}-${p.value}`}><span className="prefs__purpose">{p.key}: <strong>{p.value}</strong></span><span className="prefs__state">{p.polarity}</span></li>
              ))}
            </ul>
            {!data.preferences.data.declared.length ? <p className="prefs__note">{t('merchant.empty')}</p> : null}
            <h3>{t('c360.gift')}</h3>
            <ul className="prefs__list" data-testid="c360-gift">
              {data.preferences.data.gift.map((p) => <li key={`${p.key}-${p.value}`}><span className="prefs__purpose">{p.key}: {p.value}</span><span className="prefs__meta">{p.provenance}</span></li>)}
            </ul>
          </>
        ) : null}
      </Section>
      <Section title={t('c360.memory')} section={data.memory} testId="c360-memory">
        {() => data.memory.access === 'GRANTED' ? (
          data.memory.data.status === 'CONSENT_NOT_GRANTED' ? <p className="prefs__note" data-testid="c360-memory-consent">{t('c360.memoryConsent')}</p> : (
            <ul className="prefs__list">
              {data.memory.data.records.map((m) => (
                <li key={m.memoryId}>
                  <span className="prefs__purpose">{m.key}: {m.value} ({m.subject})</span>
                  <span className="prefs__meta">{t('c360.provenance', { provenance: m.provenance })} · {Math.round(m.confidence * 100)}% · {m.evidence.map((e) => e.kind).join(', ')}</span>
                </li>
              ))}
            </ul>
          )
        ) : null}
      </Section>
      <Section title={t('c360.consent')} section={data.consent} testId="c360-consent">
        {() => data.consent.access === 'GRANTED' ? (
          <ul className="prefs__list">
            {data.consent.data.map((c) => (
              <li key={c.purpose}>
                <span className="prefs__purpose">{c.purpose}</span>
                <span className={`prefs__state prefs__state--${c.granted === true ? 'granted' : c.granted === false ? 'withdrawn' : 'unknown'}`}>
                  {c.granted === true ? t('c360.granted') : c.granted === false ? t('c360.withdrawn') : t('c360.unknown')}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </Section>
      <section className="prefs__card" data-testid="c360-coverage">
        <h2>{t('c360.coverage')}</h2>
        <p className="prefs__meta">
          {data.coverage.orderHistory.status}
          {data.coverage.orderHistory.windowDays ? ` · ${data.coverage.orderHistory.windowDays}d` : ''}
          {data.coverage.orderHistory.readAllOrders ? ' · all orders' : ''} · {formatDateTime(data.coverage.orderHistory.syncedAt)}
        </p>
        <p className="prefs__meta">{formatDateTime(data.coverage.metricsComputedAt)} · v{data.coverage.memoryVersion}</p>
      </section>
      <Notes title={t('c360.commercialNotes')} category="COMMERCIAL" section={data.commercialNotes} writePermission="notes:commercial:write" data={data} onChange={onChange} canWrite={can('notes:commercial:write')} />
      <Notes title={t('c360.serviceNotes')} category="SERVICE" section={data.serviceNotes} writePermission="notes:service:write" data={data} onChange={onChange} canWrite={can('notes:service:write')} />
      <Section title={t('c360.supportCases')} section={data.supportCases} testId="c360-support">
        {() => data.supportCases.access === 'GRANTED' && data.supportCases.data.length ? (
          <ul className="prefs__list">
            {data.supportCases.data.map((c) => (
              <li key={c.caseId}><Link href={`/merchant/support/${c.caseId}`}>{t('support.caseNumber', { number: c.caseNumber })}</Link><span className="prefs__state">{t(`support.status.${c.status}` as MessageKey)}</span></li>
            ))}
          </ul>
        ) : <p className="prefs__note">{t('support.empty')}</p>}
      </Section>
      <Section title={t('c360.segments')} section={data.segments} testId="c360-segments">
        {() => data.segments.access === 'GRANTED' && data.segments.data.length ? (
          <ul className="prefs__list">
            {data.segments.data.map((s) => <li key={s.segmentId}><span className="prefs__purpose">{s.name}</span>{s.stale ? <span className="prefs__state">{t('c360.stale')}</span> : null}</li>)}
          </ul>
        ) : <p className="prefs__note">{t('merchant.empty')}</p>}
      </Section>
    </div>
  );
}

function Notes({ title, category, section, data, onChange, canWrite }: {
  title: string;
  category: 'COMMERCIAL' | 'SERVICE';
  section: Customer360['commercialNotes'];
  writePermission: Permission;
  data: Customer360;
  onChange: (data: Customer360) => void;
  canWrite: boolean;
}): ReactElement {
  const { t } = useCommerceI18n();
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(false);
    const result = await addCustomerNote(data.identity.customerId, category, body.trim());
    setBusy(false);
    if (!result.ok || section.access !== 'GRANTED') {
      setError(true);
      return;
    }
    setBody('');
    const key = category === 'COMMERCIAL' ? 'commercialNotes' : 'serviceNotes';
    onChange({ ...data, [key]: { access: 'GRANTED', data: [result.data, ...section.data] } });
  };
  return (
    <Section title={title} section={section} testId={`c360-notes-${category}`}>
      {() => section.access === 'GRANTED' ? (
        <>
          <ul className="prefs__list">
            {section.data.map((n) => <li key={n.noteId}><span className="prefs__purpose">{n.body}</span><span className="prefs__meta">{formatDateTime(n.createdAt)}</span></li>)}
          </ul>
          {canWrite ? (
            <form className="account-form" onSubmit={(e) => void submit(e)}>
              <label>{t('c360.addNote')}<textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={2000} required rows={2} /></label>
              {error ? <p className="state__detail" role="alert">{t('merchant.error')}</p> : null}
              <div className="prefs__actions"><button type="submit" className="btn btn--small" disabled={busy}>{t('merchant.save')}</button></div>
            </form>
          ) : null}
        </>
      ) : null}
    </Section>
  );
}
