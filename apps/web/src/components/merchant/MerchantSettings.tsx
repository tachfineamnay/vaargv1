'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import type { MerchantPolicy } from '@vaarg/shared';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime, type MessageKey } from '../../lib/i18n';
import { archivePolicy, draftPolicy, getSettings, getTeam, listPolicies, verifyPolicy, type MerchantCondition } from '../../lib/merchant-client';
import { MerchantNotice, Restricted, useMerchant, useMerchantResource } from './MerchantShell';

/** Settings: integration states (no secrets), team roles, verified support policies, retention. */
export function MerchantSettings(): ReactElement {
  const { t } = useCommerceI18n();
  const { can } = useMerchant();
  const settings = useMerchantResource(() => getSettings(), []);
  const team = useMerchantResource(() => getTeam(), []);
  const policies = useMerchantResource(() => listPolicies(), []);
  if (!can('settings:read')) return <Restricted />;
  return (
    <div className="merchant-split merchant-workspace-content merchant-settings" data-testid="merchant-settings">
      <section className="prefs__card">
        <h2>{t('settings.integrations')}</h2>
        {settings.state.status === 'error' ? <MerchantNotice condition={settings.state.condition} onRetry={() => void settings.reload()} /> : null}
        {settings.state.status === 'ready' ? (
          <>
            <dl className="merchant-dl" data-testid="settings-integrations">
              {Object.entries(settings.state.data.integrations).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
            </dl>
            <p className="prefs__meta">{t('settings.retention', { days: settings.state.data.retention.supportClosedDays })}</p>
          </>
        ) : null}
        </section>
      <section className="prefs__card merchant-team-panel"><h2>{t('settings.team')}</h2>
        {team.state.status === 'error' ? <MerchantNotice condition={team.state.condition} /> : null}
        {team.state.status === 'ready' ? (
          <ul className="prefs__list" data-testid="settings-team">
            {team.state.data.members.map((m) => <li key={m.merchantUserId}><span className="prefs__purpose">{m.displayName ?? m.merchantUserId.slice(0, 8)}</span><span className="prefs__state">{t(`merchant.role${m.role}` as MessageKey)}</span></li>)}
          </ul>
        ) : null}
      </section>
      <section className="prefs__card">
        <h2>{t('settings.policies')}</h2>
        <p className="prefs__note">{t('settings.policyNote')}</p>
        {policies.state.status === 'error' ? <MerchantNotice condition={policies.state.condition} onRetry={() => void policies.reload()} /> : null}
        {policies.state.status === 'ready' ? (
          <PolicyList policies={policies.state.data.policies} writable={can('settings:write')} onChange={() => void policies.reload()} />
        ) : null}
        {can('settings:write') ? <PolicyDraftForm onCreated={() => void policies.reload()} /> : null}
      </section>
    </div>
  );
}

function PolicyList({ policies, writable, onChange }: { policies: MerchantPolicy[]; writable: boolean; onChange: () => void }): ReactElement {
  const { t } = useCommerceI18n();
  const [error, setError] = useState<MerchantCondition | null>(null);
  if (policies.length === 0) return <p className="prefs__note" data-testid="policies-empty">{t('merchant.empty')}</p>;
  const act = async (action: () => Promise<{ ok: boolean; condition?: MerchantCondition }>) => {
    setError(null);
    const result = await action();
    if (result.ok) onChange();
    else setError(result.condition ?? 'ERROR');
  };
  return (
    <>
      <ul className="prefs__list" data-testid="policies-list">
        {policies.map((p) => (
          <li key={p.policyId}>
            <details>
              <summary>{p.kind} · {p.locale} · v{p.version} · {t(`settings.status.${p.status}` as MessageKey)} — {p.title}</summary>
              <p className="prefs__meta">{p.body}</p>
              {p.verifiedAt ? <p className="prefs__meta">{formatDateTime(p.verifiedAt)}</p> : null}
            </details>
            {writable && p.status === 'DRAFT' ? <button type="button" className="btn btn--small" onClick={() => void act(() => verifyPolicy(p.policyId, p.version))}>{t('settings.verify')}</button> : null}
            {writable && p.status !== 'ARCHIVED' ? <button type="button" className="btn btn--ghost btn--small" onClick={() => void act(() => archivePolicy(p.policyId))}>{t('segments.archive')}</button> : null}
          </li>
        ))}
      </ul>
      {error ? <MerchantNotice condition={error} /> : null}
    </>
  );
}

function PolicyDraftForm({ onCreated }: { onCreated: () => void }): ReactElement {
  const { t } = useCommerceI18n();
  const [form, setForm] = useState({ kind: 'RETURN', locale: 'en', title: '', body: '' });
  const [error, setError] = useState<MerchantCondition | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    const result = await draftPolicy({ ...form, locale: form.locale.toLowerCase(), title: form.title.trim(), body: form.body.trim() });
    if (result.ok) {
      setForm({ ...form, title: '', body: '' });
      onCreated();
    } else setError(result.condition);
  };
  return (
    <form className="account-form" onSubmit={(e) => void submit(e)} data-testid="policy-draft">
      <h3>{t('settings.newPolicy')}</h3>
      <label>{t('settings.kind')}
        <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
          {['RETURN', 'REFUND', 'SHIPPING', 'WARRANTY'].map((k) => <option key={k} value={k}>{k}</option>)}
        </select>
      </label>
      <label>{t('settings.locale')}<input value={form.locale} onChange={(e) => setForm({ ...form, locale: e.target.value })} pattern="[a-zA-Z]{2,3}" maxLength={3} required /></label>
      <label>{t('settings.title')}<input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} maxLength={160} required /></label>
      <label>{t('settings.body')}<textarea value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} maxLength={8000} required rows={6} /></label>
      {error ? <MerchantNotice condition={error} /> : null}
      <div className="prefs__actions"><button type="submit" className="btn btn--small">{t('merchant.save')}</button></div>
    </form>
  );
}
