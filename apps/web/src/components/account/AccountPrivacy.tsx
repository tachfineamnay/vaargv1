'use client';

import { useState, type ReactElement } from 'react';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime } from '../../lib/i18n';
import {
  createAccountPrivacyRequest,
  exportAccountData,
  listAccountPrivacyRequests,
  type AccountCondition,
} from '../../lib/account-client';
import { AccountNotice, AccountPage, ResourceView, useAccountResource } from './AccountShell';

export function AccountPrivacy(): ReactElement {
  return (
    <AccountPage>
      <PrivacyBody />
    </AccountPage>
  );
}

type RequestType = 'erasure' | 'rectification' | 'objection';

function PrivacyBody(): ReactElement {
  const { t } = useCommerceI18n();
  const { state, reload } = useAccountResource(listAccountPrivacyRequests);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AccountCondition | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [type, setType] = useState<RequestType>('rectification');
  const [detail, setDetail] = useState('');
  const [confirmed, setConfirmed] = useState(false);

  /** Export is downloaded as a file from memory; it is never cached or stored by the storefront. */
  const download = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await exportAccountData();
    setBusy(false);
    if (!result.ok) {
      setError(result.condition);
      return;
    }
    const blob = new Blob([JSON.stringify(result.data.export, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `account-export-${result.data.requestId}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    setNotice(t('privacy.exportReady'));
    await reload();
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await createAccountPrivacyRequest(type, detail.trim() || undefined);
    setBusy(false);
    if (!result.ok) {
      setError(result.condition);
      return;
    }
    setNotice(t('privacy.requested', { status: t(`privacy.status${result.data.status}`) }));
    setDetail('');
    setConfirmed(false);
    await reload();
  };

  return (
    <ResourceView state={state} reload={() => void reload()} returnPath="/account/privacy">
      {(data) => (
        <div className="prefs concierge-detail-grid" data-testid="account-privacy">
          <section className="prefs__card">
            <h2>{t('privacy.export')}</h2>
            <p className="prefs__hint">{t('privacy.exportNote')}</p>
            <div className="prefs__actions">
              <button type="button" className="btn" disabled={busy} onClick={() => void download()} data-testid="privacy-export">
                {busy ? t('account.working') : t('privacy.export')}
              </button>
            </div>
            <form
              className="account-form"
              data-testid="privacy-form"
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <label>
                {t('prefs.scope')}
                <select value={type} onChange={(e) => { setType(e.target.value as RequestType); setConfirmed(false); }} name="type">
                  <option value="rectification">{t('privacy.rectification')}</option>
                  <option value="objection">{t('privacy.objection')}</option>
                  <option value="erasure">{t('privacy.erasure')}</option>
                </select>
              </label>
              {type === 'erasure' ? <p className="prefs__hint">{t('privacy.erasureNote')}</p> : null}
              <label>
                {t('privacy.detail')}
                <textarea value={detail} onChange={(e) => setDetail(e.target.value)} maxLength={1000} name="detail" rows={3} />
              </label>
              {type === 'erasure' ? (
                <label className="account-form__check">
                  <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} data-testid="privacy-confirm" />
                  {t('privacy.confirm')}
                </label>
              ) : null}
              <div className="prefs__actions">
                <button type="submit" className="btn" disabled={busy || (type === 'erasure' && !confirmed)} data-testid="privacy-submit">
                  {t('privacy.submit')}
                </button>
              </div>
            </form>
            {notice ? <p className="prefs__note" role="status" data-testid="privacy-notice">{notice}</p> : null}
            {error ? <AccountNotice condition={error} returnPath="/account/privacy" /> : null}
          </section>
          <section className="prefs__card">
            <h2>{t('privacy.requests')}</h2>
            {data.requests.length === 0 ? (
              <p className="prefs__note" data-testid="privacy-empty">{t('privacy.empty')}</p>
            ) : (
              <ul className="prefs__list" data-testid="privacy-requests">
                {data.requests.map((request) => (
                  <li key={request.requestId}>
                    <span className="prefs__purpose">{t(`privacy.type${request.type}`)}</span>
                    <span className="prefs__state">{t(`privacy.status${request.status}`)}</span>
                    <span className="prefs__meta">{formatDateTime(request.createdAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </ResourceView>
  );
}
