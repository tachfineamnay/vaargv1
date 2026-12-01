'use client';

import { useMemo, useState, type FormEvent, type ReactElement } from 'react';
import Link from 'next/link';
import { compileSupportCardSurface, type CustomerSupportCaseView, type SupportCaseCategory } from '@vaarg/shared';
import { useSession } from '../SessionProvider';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime, type MessageKey } from '../../lib/i18n';
import { listAccountOrders, orderIdFromRef } from '../../lib/account-client';
import {
  confirmMySupportProposal,
  createMySupportCase,
  escalateMySupportCase,
  getMySupportCase,
  listMySupportCases,
  listMySupportProposals,
  reopenMySupportCase,
  replyMySupportCase,
} from '../../lib/support-client';
import { A2UiSurfaceRenderer } from '../A2UiSurfaceRenderer';
import { AccountNotice, AccountPage, ResourceView, useAccountResource } from './AccountShell';
import { systemText } from '../merchant/MerchantSupport';

const CATEGORIES: SupportCaseCategory[] = ['ORDER_STATUS', 'DELIVERY', 'RETURN', 'REFUND', 'PRODUCT', 'ACCOUNT', 'OTHER'];

export function AccountSupport(): ReactElement {
  return (
    <AccountPage>
      <SupportBody />
    </AccountPage>
  );
}

function SupportBody(): ReactElement {
  const { t } = useCommerceI18n();
  const { state, reload } = useAccountResource(listMySupportCases);
  return (
    <div className="prefs concierge-detail-grid" data-testid="account-support">
      <ResourceView state={state} reload={() => void reload()} returnPath="/account/support">
        {(data) => (
          <section className="prefs__card">
            <h2>{t('merchant.nav.support')}</h2>
            {data.cases.length === 0 ? <p className="prefs__note" data-testid="support-empty">{t('support.empty')}</p> : (
              <ul className="prefs__list" data-testid="support-cases">
                {data.cases.map((c) => (
                  <li key={c.caseId}>
                    <Link href={`/account/support/${c.caseId}`}>{t('support.caseNumber', { number: c.caseNumber })}</Link>
                    <span className="prefs__purpose">{c.subject}</span>
                    <span className="prefs__state">{t(`support.status.${c.status}` as MessageKey)}</span>
                    <span className="prefs__meta">{formatDateTime(c.updatedAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </ResourceView>
      <div>
        <SupportProposals onConfirmed={() => void reload()} />
        <NewSupportCase onCreated={() => void reload()} />
      </div>
    </div>
  );
}

/**
 * Pending assistant proposals: rendered through the validated A2UI SupportCard
 * (only server-authorized proposal ids) and executed only on explicit confirmation.
 */
function SupportProposals({ onConfirmed }: { onConfirmed: () => void }): ReactElement | null {
  const { t } = useCommerceI18n();
  const session = useSession();
  const { state, reload } = useAccountResource(listMySupportProposals);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const sessionId = session.session?.sessionId ?? null;
  const proposals = state.status === 'ready' ? state.data.proposals : [];
  const surface = useMemo(() => {
    if (!sessionId || proposals.length === 0) return null;
    const authorized = new Set(proposals.map((p) => p.proposalId));
    try {
      return {
        authorized,
        messages: compileSupportCardSurface({
          sessionId,
          authorizedSupportReferences: authorized,
          cards: proposals.map((p) => ({
            key: p.proposalId,
            caseReference: p.payload.kind === 'ESCALATE_CASE' ? p.payload.caseId : null,
            proposalReference: p.proposalId,
            escalationAvailable: true,
            topic: p.payload.kind === 'CREATE_CASE' ? (p.payload.category === 'RETURN' || p.payload.category === 'REFUND' ? 'RETURN' : p.payload.category === 'PRODUCT' ? 'PRODUCT_QUESTION' : p.payload.category === 'ORDER_STATUS' || p.payload.category === 'DELIVERY' ? 'ORDER_STATUS' : 'OTHER') : 'OTHER',
          })),
        }).messages,
      };
    } catch {
      return null;
    }
  }, [sessionId, proposals]);
  if (state.status !== 'ready' || proposals.length === 0 || !sessionId) return null;
  const confirm = async (proposalId: string) => {
    const proposal = proposals.find((p) => p.proposalId === proposalId);
    if (!proposal) return;
    setBusy(true);
    setError(false);
    const result = await confirmMySupportProposal(proposalId, proposal.payload);
    setBusy(false);
    if (result.ok) {
      onConfirmed();
      void reload();
    } else setError(true);
  };
  return (
    <section className="prefs__card" data-testid="support-proposals">
      <h2>{t('support.proposals')}</h2>
      {surface ? (
        <A2UiSurfaceRenderer
          sessionId={sessionId}
          messages={surface.messages}
          authorizedSupportReferences={surface.authorized}
          compact
        />
      ) : null}
      <ul className="prefs__list">
        {proposals.map((p) => (
          <li key={p.proposalId} data-testid="support-proposal">
            {p.payload.kind === 'CREATE_CASE' ? (
              <span className="prefs__purpose">
                <strong>{p.payload.subject}</strong> — {t(`support.cat.${p.payload.category}` as MessageKey)}
                <br />
                {p.payload.message}
              </span>
            ) : (
              <span className="prefs__purpose">{t('support.escalate')}: {p.payload.reason}</span>
            )}
            <button type="button" className="btn btn--small" disabled={busy} onClick={() => void confirm(p.proposalId)} data-testid="support-proposal-confirm">{t('support.confirm')}</button>
          </li>
        ))}
      </ul>
      {error ? <p className="state__detail" role="alert">{t('merchant.error')}</p> : null}
    </section>
  );
}

function NewSupportCase({ onCreated }: { onCreated: () => void }): ReactElement {
  const { t } = useCommerceI18n();
  const orders = useAccountResource(() => listAccountOrders());
  const [form, setForm] = useState({ category: 'ORDER_STATUS' as SupportCaseCategory, subject: '', message: '', orderId: '' });
  const [idempotencyKey, setIdempotencyKey] = useState(() => `case-${globalThis.crypto.randomUUID()}`);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CustomerSupportCaseView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const created = await createMySupportCase(
      { category: form.category, subject: form.subject.trim(), message: form.message.trim(), ...(form.orderId ? { orderId: form.orderId } : {}) },
      idempotencyKey,
    );
    setBusy(false);
    if (created.ok) {
      setResult(created.data);
      setForm({ ...form, subject: '', message: '', orderId: '' });
      setIdempotencyKey(`case-${globalThis.crypto.randomUUID()}`);
      onCreated();
    } else setError(created.condition);
  };
  return (
    <section className="prefs__card">
      <h2>{t('support.newCase')}</h2>
      <form className="account-form" onSubmit={(e) => void submit(e)} data-testid="support-new">
        <label>{t('support.category')}
          <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value as SupportCaseCategory })} name="category">
            {CATEGORIES.map((c) => <option key={c} value={c}>{t(`support.cat.${c}` as MessageKey)}</option>)}
          </select>
        </label>
        <label>{t('support.orderOptional')}
          <select value={form.orderId} onChange={(e) => setForm({ ...form, orderId: e.target.value })} name="orderId">
            <option value="">{t('support.noOrder')}</option>
            {orders.state.status === 'ready'
              ? orders.state.data.orders.map((o) => {
                  const id = orderIdFromRef(o.orderRef);
                  return id ? <option key={o.orderRef} value={id}>{o.name}</option> : null;
                })
              : null}
          </select>
        </label>
        <label>{t('support.subject')}<input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} maxLength={160} required name="subject" /></label>
        <label>{t('support.message')}<textarea value={form.message} onChange={(e) => setForm({ ...form, message: e.target.value })} maxLength={4000} required rows={4} name="message" /></label>
        {error ? (error === 'CONFLICT' || error === 'INVALID' || error === 'NOT_FOUND' ? <p className="state__detail" role="alert">{t('merchant.invalid')}</p> : <AccountNotice condition={error as Parameters<typeof AccountNotice>[0]['condition']} returnPath="/account/support" />) : null}
        <div className="prefs__actions"><button type="submit" className="btn" disabled={busy}>{t('support.create')}</button></div>
      </form>
      {result ? (
        <p className="prefs__note" role="status" data-testid="support-created">
          <Link href={`/account/support/${result.case.caseId}`}>{t('support.caseNumber', { number: result.case.caseNumber })}</Link> — {t(`support.status.${result.case.status}` as MessageKey)}
          {result.policy?.status === 'MISSING' ? <><br />{t('support.policyMissing')}</> : null}
        </p>
      ) : null}
    </section>
  );
}

export function AccountSupportCase({ caseId }: { caseId: string }): ReactElement {
  return (
    <AccountPage>
      <CaseBody caseId={caseId} />
    </AccountPage>
  );
}

function CaseBody({ caseId }: { caseId: string }): ReactElement {
  const { t, formatMoney } = useCommerceI18n();
  const { state, reload, setState } = useAccountResource(() => getMySupportCase(caseId));
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const act = async (action: () => ReturnType<typeof getMySupportCase>, after?: () => void) => {
    setBusy(true);
    setError(false);
    const result = await action();
    setBusy(false);
    if (result.ok) {
      setState({ status: 'ready', data: result.data });
      after?.();
    } else {
      setError(true);
      if (result.condition === 'CONFLICT') void reload();
    }
  };
  return (
    <>
      <p><Link href="/account/support">{t('merchant.back')}</Link></p>
      <ResourceView state={state} reload={() => void reload()} returnPath={`/account/support/${caseId}`}>
        {(view) => (
          <section className="prefs__card" data-testid="support-case">
            <h2>{t('support.caseNumber', { number: view.case.caseNumber })} — {view.case.subject}</h2>
            <p className="prefs__meta">{t(`support.status.${view.case.status}` as MessageKey)} · {t(`support.cat.${view.case.category}` as MessageKey)}{view.case.escalated ? ` · ${t('support.escalated')}` : ''}</p>
            {view.order ? <p className="prefs__meta">{t('support.order')}: {view.order.name} · {view.order.fulfillmentStatus} · {formatMoney(view.order.total)}</p> : null}
            {view.policy ? (
              view.policy.status === 'VERIFIED'
                ? <details data-testid="support-policy"><summary>{t('support.policy')}: {view.policy.policy.title}</summary><p className="prefs__meta">{view.policy.policy.body}</p></details>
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
            {view.case.status !== 'CLOSED' ? (
              <form className="account-form" onSubmit={(e) => { e.preventDefault(); void act(() => replyMySupportCase(caseId, reply.trim()), () => setReply('')); }}>
                <label>{t('support.message')}<textarea value={reply} onChange={(e) => setReply(e.target.value)} maxLength={4000} required rows={3} name="reply" /></label>
                <div className="prefs__actions"><button type="submit" className="btn btn--small" disabled={busy}>{t('support.replyCustomer')}</button></div>
              </form>
            ) : null}
            <div className="prefs__actions">
              {view.canEscalate ? <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => void act(() => escalateMySupportCase(caseId, view.case.version))} data-testid="support-escalate">{t('support.escalate')}</button> : null}
              {view.canReopen ? <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => void act(() => reopenMySupportCase(caseId, view.case.version))} data-testid="support-reopen">{t('support.reopen')}</button> : null}
            </div>
            {error ? <p className="state__detail" role="alert">{t('merchant.error')}</p> : null}
          </section>
        )}
      </ResourceView>
    </>
  );
}
