'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { MerchantWorkspace, Permission } from '@vaarg/shared';
import { useCommerceI18n } from '../useCommerceI18n';
import { getWorkspace, merchantLogin, merchantLogout, type MerchantCondition, type MerchantResult } from '../../lib/merchant-client';
import type { MessageKey } from '../../lib/i18n';
import { MaisonMark } from '../../design-system/primitives/Navigation';
import { AtelierIcon, type AtelierIconName } from '../../design-system/primitives/AtelierIcon';
import { MerchantLocaleProvider, useMerchantLocale } from './MerchantLocale';
import type { Locale } from '../../lib/i18n';
const merchantIcons: Record<string, AtelierIconName> = { '/merchant': 'chart', '/merchant/catalog': 'collection', '/merchant/customers': 'account', '/merchant/segments': 'segment', '/merchant/campaigns': 'campaign', '/merchant/support': 'support', '/merchant/settings': 'settings' };

/**
 * FL10 merchant workspace shell: resolves the server-verified merchant
 * workspace (role + effective permissions), renders the sign-in form when
 * unauthenticated, and a navigation filtered by permissions. Visibility here
 * is UX only — every request is authorized by the API.
 */
interface MerchantContextValue {
  workspace: MerchantWorkspace;
  can: (permission: Permission) => boolean;
}
const MerchantContext = createContext<MerchantContextValue | null>(null);

export function useMerchant(): MerchantContextValue {
  const value = useContext(MerchantContext);
  if (!value) throw new Error('useMerchant must be used inside MerchantShell');
  return value;
}

const NAV: { href: string; key: MessageKey; permission: Permission }[] = [
  { href: '/merchant', key: 'merchant.nav.dashboard', permission: 'metrics:read' },
  { href: '/merchant/catalog', key: 'merchant.nav.catalog', permission: 'catalog:read' },
  { href: '/merchant/customers', key: 'merchant.nav.customers', permission: 'customers:read' },
  { href: '/merchant/segments', key: 'merchant.nav.segments', permission: 'segments:read' },
  { href: '/merchant/campaigns', key: 'campaign.nav', permission: 'campaigns:read' },
  { href: '/merchant/support', key: 'merchant.nav.support', permission: 'support:read' },
  { href: '/merchant/settings', key: 'merchant.nav.settings', permission: 'settings:read' },
];

type ShellState = { status: 'loading' } | { status: 'unauthenticated' } | { status: 'error'; condition: MerchantCondition } | { status: 'ready'; workspace: MerchantWorkspace };

export function MerchantShell({ children }: { children: ReactNode }): ReactElement {
  return <MerchantLocaleProvider><MerchantShellContent>{children}</MerchantShellContent></MerchantLocaleProvider>;
}

function MerchantShellContent({ children }: { children: ReactNode }): ReactElement {
  const { t } = useCommerceI18n();
  const pathname = usePathname();
  const [state, setState] = useState<ShellState>({ status: 'loading' });
  const load = useCallback(async () => {
    setState({ status: 'loading' });
    const result = await getWorkspace();
    if (result.ok) setState({ status: 'ready', workspace: result.data });
    else if (result.condition === 'UNAUTHENTICATED') setState({ status: 'unauthenticated' });
    else setState({ status: 'error', condition: result.condition });
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (state.status === 'loading') return <p className="state__detail" data-testid="merchant-loading">{t('merchant.loading')}</p>;
  if (state.status === 'unauthenticated') return <MerchantLogin onSignedIn={() => void load()} />;
  if (state.status === 'error') return <MerchantNotice condition={state.condition} onRetry={() => void load()} />;
  const workspace = state.workspace;
  const granted = new Set<string>(workspace.permissions);
  const can = (permission: Permission) => granted.has(permission);
  return (
    <MerchantContext.Provider value={{ workspace, can }}>
      <div className="merchant grid grid-cols-12 gap-gutter-xl items-start" data-testid="merchant-shell" data-role={workspace.role}>
        <aside className="merchant-sidebar col-span-12 lg:col-span-3">
          <Link href="/" className="merchant-nav__brand"><MaisonMark /><span>VAARG</span></Link>
          <nav className="merchant-nav" aria-label={t('merchant.title')}>
          <p className="workspace-nav__eyebrow">{t('merchant.title')}</p>
          <ul>
            {NAV.filter((item) => can(item.permission)).map((item) => (
              <li key={item.href}>
                <Link href={item.href} aria-current={pathname === item.href || (item.href !== '/merchant' && pathname.startsWith(`${item.href}/`)) ? 'page' : undefined}><AtelierIcon name={merchantIcons[item.href] ?? 'atelier'} /><span>{t(item.key)}</span><AtelierIcon name="arrow" className="merchant-nav__arrow" /></Link>
              </li>
            ))}
          </ul>
          <span className="prefs__meta" data-testid="merchant-role">{t('merchant.role', { role: t(`merchant.role${workspace.role}` as MessageKey) })}</span>
          <button
            type="button"
            className="btn btn--ghost btn--small"
            data-testid="merchant-logout"
            onClick={() => void merchantLogout().then(() => setState({ status: 'unauthenticated' }))}
          >
            {t('merchant.logout')}
          </button>
          </nav>
        </aside>
        <div className="merchant__body col-span-12 lg:col-span-9"><div className="merchant-workspace-top"><span>VAARG · {t("merchant.title")}</span><div className="studio-top-actions"><LanguageSelector /><span><AtelierIcon name="shield" />{t("merchant.role", { role: t(`merchant.role${workspace.role}` as MessageKey) })}</span></div></div>{children}</div>
      </div>
    </MerchantContext.Provider>
  );
}

function LanguageSelector(): ReactElement {
  const { locale } = useCommerceI18n();
  const choice = useMerchantLocale();
  const label = locale === 'fr' ? 'Langue du studio' : locale === 'de' ? 'Studio-Sprache' : 'Studio language';
  return <label className="studio-language"><span className="sr-only">{label}</span><select aria-label={label} value={locale} onChange={event => choice?.choose(event.target.value as Locale)}><option value="en">EN</option><option value="fr">FR</option><option value="de">DE</option></select></label>;
}

function MerchantLogin({ onSignedIn }: { onSignedIn: () => void }): ReactElement {
  const { t } = useCommerceI18n();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(false);
    const result = await merchantLogin(email.trim(), password);
    setBusy(false);
    setPassword('');
    if (result.ok) onSignedIn();
    else setFailed(true);
  };
  return (
    <form className="prefs__card account-form merchant-login" onSubmit={(e) => void submit(e)} data-testid="merchant-login">
      <Link href="/" className="merchant-nav__brand"><MaisonMark /><span>VAARG</span></Link>
      <p className="workspace-nav__eyebrow">{t('merchant.title')}</p>
      <LanguageSelector />
      <h2>{t('merchant.login.title')}</h2>
      <label>
        {t('merchant.login.email')}
        <input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required maxLength={320} />
      </label>
      <label>
        {t('merchant.login.password')}
        <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} maxLength={200} />
      </label>
      {failed ? <p className="state__detail" role="alert">{t('merchant.login.failed')}</p> : null}
      <div className="prefs__actions">
        <button type="submit" className="btn" disabled={busy}>{busy ? t('merchant.loading') : t('merchant.login.submit')}</button>
      </div>
    </form>
  );
}

export function MerchantNotice({ condition, onRetry }: { condition: MerchantCondition; onRetry?: () => void }): ReactElement {
  const { t } = useCommerceI18n();
  const key: MessageKey =
    condition === 'FORBIDDEN' ? 'merchant.restricted'
      : condition === 'CONFLICT' ? 'merchant.conflict'
        : condition === 'INVALID' ? 'merchant.invalid'
          : condition === 'NOT_FOUND' ? 'merchant.empty'
            : 'merchant.error';
  return (
    <div role={condition === 'FORBIDDEN' ? 'status' : 'alert'} data-testid={`merchant-notice-${condition}`}>
      <p className={condition === 'FORBIDDEN' ? 'prefs__note' : 'state__detail'}>{t(key)}</p>
      {onRetry && condition !== 'FORBIDDEN' ? (
        <button type="button" className="btn btn--ghost btn--small" onClick={onRetry}>{t('merchant.retry')}</button>
      ) : null}
    </div>
  );
}

/** Stale-safe loader for merchant resources. */
export function useMerchantResource<T>(load: () => Promise<MerchantResult<T>>, deps: readonly unknown[]) {
  const [state, setState] = useState<{ status: 'loading' } | { status: 'ready'; data: T } | { status: 'error'; condition: MerchantCondition }>({ status: 'loading' });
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
    void reload();
  }, deps);
  return { state, reload, setState };
}

export function Restricted(): ReactElement {
  return <MerchantNotice condition="FORBIDDEN" />;
}
