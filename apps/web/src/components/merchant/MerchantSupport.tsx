'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import Link from 'next/link';
import type { MerchantSupportCaseView, SupportCaseSummary } from '@vaarg/shared';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime, type MessageKey } from '../../lib/i18n';
import {
  addSupportNote,
  assignSupportCase,
  getSupportCase,
  getTeam,
  listSupportCases,
  replySupportCase,
  transitionSupportCase,
  updateSupportCase,
  type MerchantCondition,
  type MerchantResult,
} from '../../lib/merchant-client';
import { MerchantNotice, Restricted, useMerchant, useMerchantResource } from './MerchantShell';

const STATUSES = ['OPEN', 'WAITING_CUSTOMER', 'ESCALATED', 'RESOLVED', 'CLOSED'] as const;
const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
const CATEGORIES = ['ORDER_STATUS', 'DELIVERY', 'RETURN', 'REFUND', 'PRODUCT', 'ACCOUNT', 'OTHER'] as const;

/** Shared ticket inbox: search, filters, counts, keyset pagination. */
export function SupportInbox(): ReactElement {
  const { t } = useCommerceI18n();
  const { can } = useMerchant();
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [extra, setExtra] = useState<SupportCaseSummary[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const { state, reload } = useMerchantResource(() => listSupportCases(filters), [JSON.stringify(filters)]);
  if (!can('support:read')) return <Restricted />;
  const apply = (event: FormEvent) => {
    event.preventDefault();
    setExtra([]);
    setCursor(undefined);
    setFilters(Object.fromEntries(Object.entries(draft).filter(([, v]) => v)));
  };
  const sel = (key: string, values: readonly string[], label: (v: string) => string) => (
    <select value={draft[key] ?? ''} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} name={key}>
      <option value="">{t('customers.any')}</option>
      {values.map((v) => <option key={v} value={v}>{label(v)}</option>)}
    </select>
  );
  return (
    <div className="merchant-workspace-content merchant-support-inbox" data-testid="support-inbox">
      <form className="merchant-filters" onSubmit={apply}>
        <label className="merchant-filters__wide">{t('customers.search')}<input value={draft.q ?? ''} onChange={(e) => setDraft({ ...draft, q: e.target.value })} maxLength={80} name="q" /></label>
        <label>{t('support.status')}{sel('status', STATUSES, (v) => t(`support.status.${v}` as MessageKey))}</label>
        <label>{t('support.priority')}{sel('priority', PRIORITIES, (v) => t(`support.prio.${v}` as MessageKey))}</label>
        <label>{t('support.category')}{sel('category', CATEGORIES, (v) => t(`support.cat.${v}` as MessageKey))}</label>
        <label>{t('support.assignee')}{sel('assignee', ['me', 'unassigned'], (v) => (v === 'me' ? t('support.me') : t('support.unassigned')))}</label>
        <label>{t('support.escalated')}{sel('escalated', ['true', 'false'], (v) => (v === 'true' ? '✓' : '—'))}</label>
        <button type="submit" className="btn btn--small">{t('merchant.apply')}</button>
      </form>
      {state.status === 'loading' ? <p className="state__detail">{t('merchant.loading')}</p> : null}
      {state.status === 'error' ? <MerchantNotice condition={state.condition} onRetry={() => void reload()} /> : null}
      {state.status === 'ready' ? (() => {
        const cases = [...state.data.cases, ...extra];
        const next = cursor === undefined ? state.data.nextCursor : cursor;
        return (
          <section className="prefs__card">
            <div className="merchant-status-grid" data-testid="support-counts">{STATUSES.map(s => <div className="merchant-status-tile" key={s}><span>{t(`support.status.${s}` as MessageKey)}</span><strong>{state.data.counts[s] ?? 0}</strong></div>)}</div>
            {cases.length === 0 ? <p className="prefs__note" data-testid="support-empty">{t('support.empty')}</p> : (
              <ul className="prefs__list">
                {cases.map((c) => (
                  <li key={c.caseId} data-testid="support-row">
                    <Link href={`/merchant/support/${c.caseId}`}>{t('support.caseNumber', { number: c.caseNumber })}</Link>
                    <span className="prefs__purpose">{c.subject}</span>
                    <span className="prefs__state merchant-status-chip">{t(`support.status.${c.status}` as MessageKey)}</span>
                    <span className="prefs__meta">{t(`support.prio.${c.priority}` as MessageKey)} · {t(`support.cat.${c.category}` as MessageKey)}{c.escalated ? ` · ${t('support.escalated')}` : ''}</span>
                    <span className="prefs__meta">{formatDateTime(c.updatedAt)}</span>
                  </li>
                ))}
              </ul>
            )}
            {next ? (
              <button type="button" className="btn btn--ghost btn--small" onClick={() => void listSupportCases({ ...filters, cursor: next }).then((r) => { if (r.ok) { setExtra((x) => [...x, ...r.data.cases]); setCursor(r.data.nextCursor); } })}>
                {t('merchant.loadMore')}
              </button>
            ) : null}
          </section>
        );
      })() : null}
    </div>
  );
}

/** Case detail: customer-visible thread, separate internal notes, lifecycle controls and audit history. */
export function SupportCaseDetail({ caseId }: { caseId: string }): ReactElement {
  const { t } = useCommerceI18n();
  const { state, reload, setState } = useMerchantResource(() => getSupportCase(caseId), [caseId]);
  if (state.status === 'loading') return <p className="state__detail">{t('merchant.loading')}</p>;
  if (state.status === 'error') return <MerchantNotice condition={state.condition} onRetry={() => void reload()} />;
  return <CaseBody view={state.data} onView={(data) => setState({ status: 'ready', data })} onReload={() => void reload()} />;
}

function CaseBody({ view, onView, onReload }: { view: MerchantSupportCaseView; onView: (v: MerchantSupportCaseView) => void; onReload: () => void }): ReactElement {
  const { t, formatMoney } = useCommerceI18n();
  const { can } = useMerchant();
  const [reply, setReply] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MerchantCondition | null>(null);
  const team = useMerchantResource(() => (can('support:assign') ? getTeam() : Promise.resolve({ ok: true as const, data: { members: [] } })), []);
  const c = view.case;
  const act = async (action: () => Promise<MerchantResult<MerchantSupportCaseView>>, after?: () => void) => {
    setBusy(true);
    setError(null);
    const result = await action();
    setBusy(false);
    if (result.ok) {
      onView(result.data);
      after?.();
    } else {
      setError(result.condition);
      if (result.condition === 'CONFLICT') onReload();
    }
  };
  return (
    <div className="merchant-split merchant-workspace-content merchant-support-case" data-testid="support-case">
      <section className="prefs__card">
        <h2>{t('support.caseNumber', { number: c.caseNumber })} — {c.subject}</h2>
        <p className="prefs__meta">
          {t(`support.status.${c.status}` as MessageKey)} · {t(`support.prio.${c.priority}` as MessageKey)} · {t(`support.cat.${c.category}` as MessageKey)} · {c.origin}
          {c.escalated ? ` · ${t('support.escalated')}` : ''}
        </p>
        {view.customer ? <p className="prefs__meta"><Link href={`/merchant/customers/${view.customer.customerId}`}>{view.customer.shopifyCustomerId ? `#${view.customer.shopifyCustomerId}` : view.customer.customerId.slice(0, 8)}</Link></p> : null}
        {view.order ? <p className="prefs__meta" data-testid="support-order">{t('support.order')}: {view.order.name} · {view.order.fulfillmentStatus} · {formatMoney(view.order.total)}{Number(view.order.refunded.amount) > 0 ? ` (−${formatMoney(view.order.refunded)})` : ''}</p> : null}
        {view.policy ? (
          view.policy.status === 'VERIFIED'
            ? <details data-testid="support-policy"><summary>{t('support.policy')}: {view.policy.policy.title} (v{view.policy.policy.version})</summary><p className="prefs__meta">{view.policy.policy.body}</p></details>
            : <p className="prefs__note" data-testid="support-policy-missing">{t('support.policyMissing')}</p>
        ) : null}
        <ol className="support-thread" data-testid="support-thread">
          {view.messages.map((m) => (
            <li key={m.messageId} className={`support-thread__msg support-thread__msg--${m.authorKind}`}>
              <span className="prefs__meta">{t(`support.author.${m.authorKind}` as MessageKey)} · {formatDateTime(m.createdAt)}</span>
              <p>{systemText(m.body, t)}</p>
            </li>
          ))}
        </ol>
        {can('support:write') && c.status !== 'CLOSED' && view.allowedTransitions.length ? (
          <form className="account-form" onSubmit={(e) => { e.preventDefault(); void act(() => replySupportCase(c.caseId, reply.trim()), () => setReply('')); }}>
            <label>{t('support.reply')}<textarea value={reply} onChange={(e) => setReply(e.target.value)} maxLength={4000} required rows={3} name="reply" /></label>
            <div className="prefs__actions"><button type="submit" className="btn btn--small" disabled={busy}>{t('support.replyCustomer')}</button></div>
          </form>
        ) : null}
        {error ? <MerchantNotice condition={error} /> : null}
      </section>
      <aside className="prefs__card">
        {can('support:write') && view.allowedTransitions.length ? (
          <div className="prefs__actions" aria-label={t('support.transition')}>
            {view.allowedTransitions.map((to) => (
              <button key={to} type="button" className="btn btn--ghost btn--small" disabled={busy} data-testid={`support-to-${to}`} onClick={() => void act(() => transitionSupportCase(c.caseId, to, c.version))}>
                {t('support.transition')} {t(`support.status.${to}` as MessageKey)}
              </button>
            ))}
          </div>
        ) : null}
        {can('support:write') && c.status !== 'CLOSED' ? (
          <div className="account-form">
            <label>{t('support.priority')}
              <select value={c.priority} disabled={busy} onChange={(e) => void act(() => updateSupportCase(c.caseId, { priority: e.target.value }, c.version))}>
                {PRIORITIES.map((p) => <option key={p} value={p}>{t(`support.prio.${p}` as MessageKey)}</option>)}
              </select>
            </label>
            <label>{t('support.category')}
              <select value={c.category} disabled={busy} onChange={(e) => void act(() => updateSupportCase(c.caseId, { category: e.target.value }, c.version))}>
                {CATEGORIES.map((p) => <option key={p} value={p}>{t(`support.cat.${p}` as MessageKey)}</option>)}
              </select>
            </label>
          </div>
        ) : null}
        {can('support:assign') && team.state.status === 'ready' ? (
          <label className="account-form">{t('support.assignee')}
            <select value={c.assigneeMerchantUserId ?? ''} disabled={busy || c.status === 'CLOSED'} onChange={(e) => void act(() => assignSupportCase(c.caseId, e.target.value || null, c.version))} data-testid="support-assign">
              <option value="">{t('support.unassigned')}</option>
              {team.state.data.members.filter((m) => m.role !== 'marketing').map((m) => <option key={m.merchantUserId} value={m.merchantUserId}>{m.displayName ?? m.merchantUserId.slice(0, 8)} ({m.role})</option>)}
            </select>
          </label>
        ) : null}
        <h3>{t('support.internalNotes')}</h3>
        {view.internalNotes.access === 'RESTRICTED' ? <Restricted /> : (
          <>
            <ul className="prefs__list" data-testid="support-internal-notes">
              {view.internalNotes.data.map((n) => <li key={n.noteId}><span className="prefs__purpose">{n.body}</span><span className="prefs__meta">{formatDateTime(n.createdAt)}</span></li>)}
            </ul>
            <form className="account-form" onSubmit={(e) => { e.preventDefault(); void act(() => addSupportNote(c.caseId, note.trim()), () => setNote('')); }}>
              <label>{t('support.internalNote')}<textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={4000} required rows={2} name="internal-note" /></label>
              <div className="prefs__actions"><button type="submit" className="btn btn--ghost btn--small" disabled={busy}>{t('support.addInternalNote')}</button></div>
            </form>
          </>
        )}
        <h3>{t('support.history')}</h3>
        <ol className="prefs__list" data-testid="support-history">
          {view.events.map((e, i) => <li key={i}><span className="prefs__purpose">{e.kind}</span><span className="prefs__meta">{e.actorKind}{e.toStatus ? ` → ${e.toStatus}` : ''} · {formatDateTime(e.createdAt)}</span></li>)}
        </ol>
      </aside>
    </div>
  );
}

/** System message codes are localized; customer/merchant text is shown as plain text (React escapes it). */
export function systemText(body: string, t: (key: MessageKey) => string): string {
  const match = /^system:([a-z_]+)$/.exec(body);
  if (!match) return body;
  const key = `support.system.${match[1]}` as MessageKey;
  const text = t(key);
  return text === key ? body : text;
}
