'use client';

import { useState, type ReactElement } from 'react';
import Link from 'next/link';
import { useSession } from '../SessionProvider';
import { useCommerceI18n } from '../useCommerceI18n';
import { bindExperienceSession } from '../../lib/experience-client';
import { getAccountOverview, logoutAccount, type AccountCondition } from '../../lib/account-client';
import { AccountNotice, AccountPage, LoginButton, ResourceView, useAccountResource } from './AccountShell';
import { formatDateTime } from '../../lib/i18n';

export function AccountOverview(): ReactElement {
  return (
    <AccountPage>
      <OverviewBody />
    </AccountPage>
  );
}

function OverviewBody(): ReactElement {
  const { t } = useCommerceI18n();
  const { state, reload } = useAccountResource(getAccountOverview);
  return (
    <ResourceView state={state} reload={() => void reload()}>
      {(overview) => {
        if (overview.state === 'NOT_CONFIGURED') return <AccountNotice condition="NOT_CONFIGURED" />;
        if (overview.state === 'ANONYMOUS') {
          return (
            <section className="concierge-signin" data-testid="account-anonymous">
              <div className="concierge-signin__invitation">
                <p className="concierge-welcome__eyebrow">VAARG · {t('account.title')}</p>
                <div><h2>{t('account.privateSpace')}</h2><p>{t('account.privateIntro')}</p></div>
              </div>
              <div className="concierge-signin__access">
                <p className="studio-intro__eyebrow">VAARG · {t('account.title')}</p>
                <h2>{t('account.login')}</h2>
                <p className="prefs__note">{t('account.anonymous')}</p>
                <div className="prefs__actions"><LoginButton returnPath="/account" /></div>
              </div>
            </section>
          );
        }
        if (overview.state === 'REAUTH_REQUIRED') return <AccountNotice condition="REAUTH_REQUIRED" returnPath="/account" />;
        const coverage = overview.ordersCoverage;
        return (
          <section className="prefs__card account-overview concierge-welcome" data-testid="account-authenticated">
            <p className="concierge-welcome__eyebrow">VAARG · {t('account.title')}</p>
            <h2>{t('account.welcome')}</h2>
            {overview.customer?.displayName ? <p data-testid="account-name">{overview.customer.displayName}</p> : null}
            {overview.customer?.email ? (
              <p className="prefs__meta">{t('account.email')}: {overview.customer.email}</p>
            ) : null}
            <p className="prefs__meta" data-testid="account-personalization">
              {t('prefs.personalization')}: {overview.personalization ? t('prefs.personalizationOn') : t('prefs.personalizationOff')}
            </p>
            {coverage ? (
              <p className="prefs__meta" data-testid="account-coverage">
                {t('account.coverage')}:{' '}
                {coverage.status === 'LIMITED_SCOPE'
                  ? t('account.coverageLimited')
                  : coverage.windowDays
                    ? t('account.coverageWindow', { days: coverage.windowDays })
                    : coverage.status}
                {coverage.syncedAt ? ` · ${formatDateTime(coverage.syncedAt)}` : ''}
              </p>
            ) : null}
            <div className="account-overview__links">
              <Link href="/account/orders">{t('account.orders')} <span aria-hidden="true">↗</span></Link>
              <Link href="/account/preferences">{t('account.preferences')} <span aria-hidden="true">↗</span></Link>
              <Link href="/account/support">{t('merchant.nav.support')} <span aria-hidden="true">↗</span></Link>
            </div>
            <div className="prefs__actions"><LogoutButton /></div>
          </section>
        );
      }}
    </ResourceView>
  );
}

/**
 * Logout: the API revokes the account session + provider tokens and clears
 * the HttpOnly cookie; the experience runtime is unbound before leaving so
 * no private state survives. Shopify's end-session URL is followed when
 * provided; otherwise a fresh anonymous session is bootstrapped.
 */
export function LogoutButton(): ReactElement {
  const session = useSession();
  const { t } = useCommerceI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<AccountCondition | null>(null);
  const logout = async () => {
    setBusy(true);
    setFailed(null);
    bindExperienceSession(null);
    const result = await logoutAccount();
    if (result.ok) {
      if (result.data.endSessionUrl) {
        window.location.assign(result.data.endSessionUrl);
        return;
      }
      await session.bootstrap();
      setBusy(false);
      return;
    }
    if (result.condition === 'SIGNED_OUT') {
      await session.bootstrap();
      setBusy(false);
      return;
    }
    setBusy(false);
    setFailed(result.condition);
  };
  return (
    <>
      <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => void logout()} data-testid="account-logout">
        {busy ? t('account.working') : t('account.logout')}
      </button>
      {failed ? <AccountNotice condition={failed} /> : null}
    </>
  );
}
