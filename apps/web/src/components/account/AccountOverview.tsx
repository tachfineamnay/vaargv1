'use client';

import { useState, type ReactElement } from 'react';
import Link from 'next/link';
import { useSession } from '../SessionProvider';
import { useCommerceI18n } from '../useCommerceI18n';
import { bindExperienceSession } from '../../lib/experience-client';
import { getAccountOverview, getAccountOrder, listAccountOrders, listAccountAddresses, listAccountMemory, orderIdFromRef, logoutAccount, type AccountCondition } from '../../lib/account-client';
import { AccountNav, AccountNotice, AccountPage, LoginButton, ResourceView, useAccountResource } from './AccountShell';
import { formatDateTime } from '../../lib/i18n';
import { MaisonMark } from '../../design-system/primitives/Navigation';
import { AtelierIcon, type AtelierIconName } from '../../design-system/primitives/AtelierIcon';
import { OrderTrackingTimeline } from '../../design-system/concierge/OrderTrackingTimeline';

export function AccountOverview(): ReactElement {
  return (
    <AccountPage showNavigation={false}>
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
                <div className="concierge-signin__mark"><MaisonMark /><span>{t('account.title')}</span></div>
                <p className="concierge-welcome__eyebrow">VAARG · {t('account.title')}</p>
                <div><h2>{t('account.privateSpace')}</h2><p>{t('account.privateIntro')}</p></div>
                <div className="concierge-signin__features">{([['order','account.orders'],['sparkles','prefs.memory'],['shield','account.privacy']] as const).map(([icon,key]) => <span key={key}><AtelierIcon name={icon} />{t(key)}</span>)}</div>
              </div>
              <div className="concierge-signin__access">
                <p className="studio-intro__eyebrow">VAARG · {t('account.title')}</p>
                <h2>{t('account.login')}</h2>
                <p className="prefs__note">{t('account.anonymous')}</p>
                <div className="prefs__actions concierge-signin__action"><LoginButton returnPath="/account" /></div>
                <div className="concierge-signin__security"><AtelierIcon name="shield" /><span>{t('account.secureAccess')}</span></div>
              </div>
            </section>
          );
        }
        if (overview.state === 'REAUTH_REQUIRED') return <AccountNotice condition="REAUTH_REQUIRED" returnPath="/account" />;
        const coverage = overview.ordersCoverage;
        return (
          <div className="concierge-overview">
          <section className="prefs__card account-overview concierge-welcome" data-testid="account-authenticated">
            <p className="concierge-welcome__eyebrow">VAARG · {t('account.title')}</p>
            <h2>{t('account.welcome')}{overview.customer?.displayName ? <> · <span data-testid="account-name">{overview.customer.displayName}</span></> : null}</h2>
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
            <div className="concierge-welcome__actions"><Link className="concierge-gold-action" href="/salon-prive">Salon Privé <AtelierIcon name="sparkles" /></Link><Link className="concierge-outline-action" href="/products">{t('home.explore')}</Link><LogoutButton /></div>
          </section>
          <AccountNav />
          <ConciergeDetails />
          </div>
        );
      }}
    </ResourceView>
  );
}

/** Authenticated overview only. Each panel reads its authoritative, session-scoped resource. */
function ConciergeDetails(): ReactElement {
  const { t } = useCommerceI18n();
  const orders = useAccountResource(() => listAccountOrders());
  const addresses = useAccountResource(listAccountAddresses);
  const memory = useAccountResource(listAccountMemory);
  return <div className="concierge-detail-grid">
    <section className="concierge-panel concierge-panel--orders">
      <PanelTitle icon="order" title={t('account.orders')} href="/account/orders" action={t('common.viewAll')} />
      <ResourceView state={orders.state} reload={() => void orders.reload()} returnPath="/account/orders">
        {data => {
          if (data.status === 'NOT_CONFIGURED' || data.status === 'LIMITED_SCOPE') return <AccountNotice condition={data.status} />;
          const first = data.orders[0];
          if (!first) return <p className="prefs__note">{t('orders.empty')}</p>;
          const id = orderIdFromRef(first.orderRef);
          return <><p className="concierge-order-name">{first.name} <span>{formatDateTime(first.processedAt)}</span></p>{id ? <RecentTracking key={id} orderId={id} /> : <p>{first.cancelled ? t('orders.cancelled') : first.fulfillmentStatus}</p>}<ul className="concierge-preview-list">{data.orders.slice(0, 3).map(order => {
            const orderId = orderIdFromRef(order.orderRef);
            return <li key={order.orderRef}>{orderId ? <Link href={`/account/orders/${orderId}`}>{order.name}</Link> : order.name}<span>{order.cancelled ? t('orders.cancelled') : order.fulfillmentStatus}</span></li>;
          })}</ul></>;
        }}
      </ResourceView>
    </section>
    <section className="concierge-panel concierge-panel--address">
      <PanelTitle icon="location" title={t('account.addresses')} href="/account/addresses" action={t('common.viewAll')} />
      <ResourceView state={addresses.state} reload={() => void addresses.reload()} returnPath="/account/addresses">
        {data => {
          if (data.status === 'NOT_CONFIGURED' || data.status === 'LIMITED_SCOPE') return <AccountNotice condition={data.status} />;
          const address = data.addresses.find(item => item.isDefault) ?? data.addresses[0];
          return address ? <address className="concierge-address">{address.isDefault ? <small>{t('addresses.default')}</small> : null}{address.lines.map((line,index) => <span key={index}>{line}</span>)}</address> : <p className="prefs__note">{t('addresses.empty')}</p>;
        }}
      </ResourceView>
      <div className="concierge-panel__actions"><Link href="/account/privacy">{t('account.privacy')} <AtelierIcon name="shield" /></Link></div>
    </section>
    <section className="concierge-panel concierge-panel--memory">
      <PanelTitle icon="sparkles" title={t('prefs.memory')} href="/account/preferences" action={t('common.viewAll')} />
      <ResourceView state={memory.state} reload={() => void memory.reload()} returnPath="/account/preferences">
        {data => {
          const records = data.records.filter(record => record.status === 'ACTIVE').slice(0, 3);
          return records.length ? <ul className="concierge-memory-preview">{records.map(record => <li key={record.memoryId}><small>{t(`prefs.scope${record.scope}`)}</small><strong>{record.value}</strong><span>{record.key}</span></li>)}</ul> : <p className="prefs__note">{t('prefs.memoryEmpty')}</p>;
        }}
      </ResourceView>
    </section>
    <section className="concierge-panel concierge-panel--support"><PanelTitle icon="support" title={t('merchant.nav.support')} href="/account/support" action={t('common.viewAll')} /><p>{t('account.privateIntro')}</p><Link className="atelier-secondary" href="/account/support">{t('merchant.nav.support')} <AtelierIcon name="arrow" /></Link></section>
  </div>;
}
function PanelTitle({ icon, title, href, action }: { icon: AtelierIconName; title: string; href: string; action: string }): ReactElement {
  return <header className="concierge-panel__head"><div><AtelierIcon name={icon} /><h3>{title}</h3></div><Link href={href}>{action} <AtelierIcon name="arrow" /></Link></header>;
}
function RecentTracking({ orderId }: { orderId: string }): ReactElement {
  const { t } = useCommerceI18n();
  const { state, reload } = useAccountResource(() => getAccountOrder(orderId));
  return <ResourceView state={state} reload={() => void reload()} returnPath={`/account/orders/${orderId}`}>
    {order => <OrderTrackingTimeline orderNumber={order.name} statusLabel={order.cancelled ? t('orders.cancelled') : order.fulfillmentStatus} heading={t('order.tracking')} stages={order.fulfillments.length ? order.fulfillments.map((f,index) => ({ id: `${f.status}-${index}`, label: f.status, ...(f.updatedAt ? {timestamp:formatDateTime(f.updatedAt)} : {}), ...(f.carrier ? {detail:f.carrier} : {}) })) : [{ id:'order', label: order.cancelled ? t('orders.cancelled') : order.fulfillmentStatus, detail:t('order.noTracking') }]} />}
  </ResourceView>;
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
