'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import type { MerchantPolicy } from '@vaarg/shared';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime, type MessageKey } from '../../lib/i18n';
import { archivePolicy, draftPolicy, getManageableTeam, getMerchantStore, getSettings, getTeam, listPolicies, setTeamMemberStatus, updateMerchantStore, verifyPolicy, type MerchantCondition } from '../../lib/merchant-client';
import { MerchantNotice, Restricted, useMerchant, useMerchantResource } from './MerchantShell';
import { MerchantIntegrations } from './MerchantIntegrations';
import { MerchantInvitations } from './MerchantInvitations';
import { MerchantStorefront } from './MerchantStorefront';
import { MerchantOperations } from './MerchantOperations';

/** Settings: integration states (no secrets), team roles, verified support policies, retention. */
export function MerchantSettings(): ReactElement {
  const { t, locale } = useCommerceI18n();
  const { can, workspace } = useMerchant();
  const settings = useMerchantResource(() => getSettings(), []);
  const team = useMerchantResource(() => getTeam(), []);
  const policies = useMerchantResource(() => listPolicies(), []);
  if (!can('settings:read')) return <Restricted />;
  return (
    <div className="merchant-split merchant-workspace-content merchant-settings" data-testid="merchant-settings">
      <nav className="studio-settings-index" aria-label={t('merchant.nav.settings')}>
        <a href="#store-identity">{t('settings.storeTitle')}</a><a href="#storefront">{locale === 'fr' ? 'Vitrine' : locale === 'de' ? 'Shop' : 'Storefront'}</a><a href="#connections">{t('connections.title')}</a><a href="#operations">{t('operations.title')}</a><a href="#team">{t('settings.team')}</a><a href="#policies">{t('settings.policies')}</a>
      </nav>
      <StoreSettings writable={can('settings:write')} />
      <MerchantStorefront writable={can('settings:write')} />
      <MerchantIntegrations writable={can('settings:write')} />
      <MerchantOperations />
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
      <section id="team" className="prefs__card merchant-team-panel"><h2>{t('settings.team')}</h2>
        {workspace.role === 'owner' ? <><ManageTeam /><MerchantInvitations /></> : <>
        {team.state.status === 'error' ? <MerchantNotice condition={team.state.condition} /> : null}
        {team.state.status === 'ready' ? (
          <ul className="prefs__list" data-testid="settings-team">
            {team.state.data.members.map((m) => <li key={m.merchantUserId}><span className="prefs__purpose">{m.displayName ?? m.merchantUserId.slice(0, 8)}</span><span className="prefs__state">{t(`merchant.role${m.role}` as MessageKey)}</span></li>)}
          </ul>
        ) : null}
        </>}
      </section>
      <section id="policies" className="prefs__card">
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

function ManageTeam(): ReactElement {
  const { t } = useCommerceI18n();
  const team = useMerchantResource(() => getManageableTeam(), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<MerchantCondition | null>(null);
  async function change(id: string, status: 'active' | 'revoked') {
    setBusy(id); setError(null);
    const result = await setTeamMemberStatus(id, status);
    setBusy(null);
    if (result.ok) void team.reload(); else setError(result.condition);
  }
  if (team.state.status === 'loading') return <p role="status">{t('merchant.loading')}</p>;
  if (team.state.status === 'error') return <MerchantNotice condition={team.state.condition} onRetry={() => void team.reload()} />;
  return <>
    <ul className="prefs__list" data-testid="settings-team">{team.state.data.members.map(member => <li key={member.merchantUserId}>
      <span className="prefs__purpose">{member.displayName ?? member.merchantUserId.slice(0, 8)}</span>
      <span className="prefs__state">{t(`merchant.role${member.role}` as MessageKey)} · {t(member.status === 'active' ? 'settings.teamActive' : 'settings.teamRevoked')}</span>
      {member.role !== 'owner' ? <button type="button" className="btn btn--ghost btn--small" disabled={busy !== null} onClick={() => void change(member.merchantUserId, member.status === 'active' ? 'revoked' : 'active')}>{t(member.status === 'active' ? 'settings.teamRevoke' : 'settings.teamRestore')}</button> : null}
    </li>)}</ul>
    {error ? <MerchantNotice condition={error} /> : null}
  </>;
}

function StoreSettings({ writable }: { writable: boolean }): ReactElement {
  const { t } = useCommerceI18n();
  const store = useMerchantResource(() => getMerchantStore(), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MerchantCondition | null>(null);
  const [saved, setSaved] = useState(false);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    if (!name) { setError('INVALID'); return; }
    setBusy(true); setError(null); setSaved(false);
    const result = await updateMerchantStore(name);
    setBusy(false);
    if (result.ok) { store.setState({ status: 'ready', data: result.data }); setSaved(true); }
    else setError(result.condition);
  }
  return <section id="store-identity" className="prefs__card" aria-labelledby="store-settings-title">
    <h2 id="store-settings-title">{t('settings.storeTitle')}</h2>
    {store.state.status === 'loading' ? <p role="status">{t('merchant.loading')}</p> : null}
    {store.state.status === 'error' ? <MerchantNotice condition={store.state.condition} onRetry={() => void store.reload()} /> : null}
    {store.state.status === 'ready' ? <form className="account-form" onSubmit={event => void save(event)} key={store.state.data.storeId}>
      <label>{t('settings.storeName')}<input name="name" defaultValue={store.state.data.name} maxLength={200} required disabled={!writable || busy} onChange={() => setSaved(false)} /></label>
      <dl className="merchant-dl"><div><dt>{t('settings.storeSlug')}</dt><dd>{store.state.data.slug}</dd></div><div><dt>{t('settings.storeStatus')}</dt><dd>{store.state.data.status}</dd></div></dl>
      {error ? <MerchantNotice condition={error} /> : null}
      {saved ? <p role="status" className="prefs__note">{t('settings.storeSaved')}</p> : null}
      {writable ? <div className="prefs__actions"><button className="btn btn--small" type="submit" disabled={busy}>{busy ? t('merchant.loading') : t('merchant.save')}</button></div> : null}
    </form> : null}
  </section>;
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
