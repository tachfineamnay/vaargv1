'use client';

import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useSession } from '../SessionProvider';
import { useCommerceI18n } from '../useCommerceI18n';
import { startAccountLogin, safeReturnPath, type AccountCondition, type AccountResult } from '../../lib/account-client';

/**
 * Shared FL09 account UI plumbing: resource loading with stale-result
 * protection, degraded-state notices and the sign-in action. Private data
 * lives only in component state scoped to the current visitor session
 * (see `AccountBoundary`), so a session change (login, logout, account
 * switch) discards it.
 */
export type ResourceState<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'error'; condition: AccountCondition };

export function useAccountResource<T>(load: () => Promise<AccountResult<T>>, enabled = true) {
  const [state, setState] = useState<ResourceState<T>>({ status: 'loading' });
  const generation = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  const reload = useCallback(async () => {
    const current = ++generation.current;
    setState({ status: 'loading' });
    const result = await loadRef.current();
    if (current !== generation.current) return;
    setState(result.ok ? { status: 'ready', data: result.data } : { status: 'error', condition: result.condition });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void reload();
    return () => {
      generation.current += 1;
    };
  }, [enabled, reload]);

  return { state, reload, setState };
}

/** Remounts private account views whenever the verified visitor session changes. */
export function AccountBoundary({ children }: { children: ReactNode }): ReactElement {
  const session = useSession();
  const { t } = useCommerceI18n();
  if (session.view === 'loading') {
    return <p className="state__detail" data-testid="account-loading">{t('account.loading')}</p>;
  }
  if (session.view !== 'active' || !session.session) {
    return (
      <div className="prefs__card" data-testid="account-session-required">
        <p className="prefs__note">{t('account.unavailable')}</p>
        <div className="prefs__actions">
          <button type="button" className="btn" onClick={() => void session.bootstrap(session.view === 'expired')}>
            {t('account.retry')}
          </button>
        </div>
      </div>
    );
  }
  return <div key={session.session.sessionId}>{children}</div>;
}

export function AccountNav(): ReactElement {
  const { t } = useCommerceI18n();
  const pathname = usePathname();
  const items = [
    { href: '/account', label: t('account.overview') },
    { href: '/account/orders', label: t('account.orders') },
    { href: '/account/addresses', label: t('account.addresses') },
    { href: '/account/preferences', label: t('account.preferences') },
    { href: '/account/privacy', label: t('account.privacy') },
    { href: '/account/support', label: t('merchant.nav.support') },
  ];
  return (
    <nav aria-label={t('account.title')} className="account-nav" data-testid="account-nav">
      <p className="workspace-nav__eyebrow">VAARG · {t('account.title')}</p>
      <ul>
        {items.map((item) => (
          <li key={item.href}>
            <Link href={item.href} aria-current={pathname === item.href || (item.href !== '/account' && pathname.startsWith(`${item.href}/`)) ? 'page' : undefined}>
              {item.label}
              <span aria-hidden="true">↗</span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function LoginButton({ returnPath, label }: { returnPath?: string; label?: string }): ReactElement {
  const session = useSession();
  const { t } = useCommerceI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<AccountCondition | null>(null);
  const start = async () => {
    setBusy(true);
    setFailed(null);
    const result = await startAccountLogin(safeReturnPath(returnPath));
    if (result.ok) {
      window.location.assign(result.data.authorizationUrl);
      return;
    }
    setBusy(false);
    setFailed(result.condition);
  };
  return (
    <>
      <button type="button" className="btn" disabled={busy || session.view !== 'active'} onClick={() => void start()} data-testid="account-login">
        {busy ? t('account.working') : (label ?? t('account.login'))}
      </button>
      {failed ? <AccountNotice condition={failed} /> : null}
    </>
  );
}

/** Degraded-state rendering shared by every account view. */
export function AccountNotice({ condition, onRetry, returnPath }: { condition: AccountCondition; onRetry?: () => void; returnPath?: string }): ReactElement {
  const { t } = useCommerceI18n();
  switch (condition) {
    case 'NOT_CONFIGURED':
      return <p className="prefs__note" data-testid="account-not-configured">{t('account.notConfigured')}</p>;
    case 'LIMITED_SCOPE':
      return <p className="prefs__note" data-testid="account-limited-scope">{t('account.limitedScope')}</p>;
    case 'REAUTH_REQUIRED':
      return (
        <div data-testid="account-reauth">
          <p className="prefs__note">{t('account.reauth')}</p>
          <div className="prefs__actions"><LoginButton {...(returnPath ? { returnPath } : {})} /></div>
        </div>
      );
    case 'SIGNED_OUT':
      return (
        <div data-testid="account-signed-out">
          <p className="prefs__note">{t('account.signedOut')}</p>
          <div className="prefs__actions"><LoginButton {...(returnPath ? { returnPath } : {})} /></div>
        </div>
      );
    case 'NOT_FOUND':
      return <p className="prefs__note" data-testid="account-not-found">{t('orders.notFound')}</p>;
    case 'INVALID':
      return <p className="state__detail" role="alert" data-testid="account-invalid">{t('account.invalid')}</p>;
    case 'UNAVAILABLE':
    case 'ERROR':
    default:
      return (
        <div role="alert" data-testid="account-error">
          <p className="state__detail">{condition === 'UNAVAILABLE' ? t('account.unavailable') : t('account.error')}</p>
          {onRetry ? (
            <div className="prefs__actions">
              <button type="button" className="btn btn--ghost" onClick={onRetry}>{t('account.retry')}</button>
            </div>
          ) : null}
        </div>
      );
  }
}

export function ResourceView<T>({
  state,
  reload,
  returnPath,
  children,
}: {
  state: ResourceState<T>;
  reload: () => void;
  returnPath?: string;
  children: (data: T) => ReactNode;
}): ReactElement {
  const { t } = useCommerceI18n();
  if (state.status === 'loading') return <p className="state__detail" data-testid="account-loading">{t('account.loading')}</p>;
  if (state.status === 'error') return <AccountNotice condition={state.condition} onRetry={reload} {...(returnPath ? { returnPath } : {})} />;
  return <>{children(state.data)}</>;
}

export function AccountPage({ children }: { children: ReactNode }): ReactElement {
  return (
    <AccountBoundary>
      <div className="grid grid-cols-12 gap-gutter-xl items-start">
        <div className="col-span-12 lg:col-span-3"><AccountNav /></div>
        <div className="account-body col-span-12 lg:col-span-9">{children}</div>
      </div>
    </AccountBoundary>
  );
}
