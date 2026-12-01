'use client';

import { useState, type ReactElement } from 'react';
import Link from 'next/link';
import type { AccountOrderSummary } from '@vaarg/shared';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime } from '../../lib/i18n';
import {
  getAccountOrder,
  listAccountAddresses,
  listAccountOrders,
  orderIdFromRef,
  type AccountCondition,
} from '../../lib/account-client';
import { AccountNotice, AccountPage, ResourceView, useAccountResource } from './AccountShell';
import { OrderTrackingTimeline } from '../../design-system/concierge/OrderTrackingTimeline';

export function AccountOrders(): ReactElement {
  return (
    <AccountPage>
      <OrdersBody />
    </AccountPage>
  );
}

/** Cursor pagination: pages are appended; the cursor is opaque and server-issued. */
function OrdersBody(): ReactElement {
  const { t, formatMoney } = useCommerceI18n();
  const { state, reload } = useAccountResource(() => listAccountOrders());
  const [extra, setExtra] = useState<AccountOrderSummary[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<AccountCondition | null>(null);

  const loadMore = async (after: string) => {
    setLoadingMore(true);
    setMoreError(null);
    const result = await listAccountOrders(after);
    setLoadingMore(false);
    if (!result.ok) {
      setMoreError(result.condition);
      return;
    }
    setExtra((current) => [...current, ...result.data.orders]);
    setCursor(result.data.nextCursor);
  };

  return (
    <ResourceView state={state} reload={() => { setExtra([]); setCursor(undefined); void reload(); }} returnPath="/account/orders">
      {(first) => {
        if (first.status === 'NOT_CONFIGURED') return <AccountNotice condition="NOT_CONFIGURED" />;
        if (first.status === 'LIMITED_SCOPE') return <AccountNotice condition="LIMITED_SCOPE" />;
        const orders = [...first.orders, ...extra];
        const next = cursor === undefined ? first.nextCursor : cursor;
        if (orders.length === 0) return <p className="prefs__note" data-testid="orders-empty">{t('orders.empty')}</p>;
        return (
          <section className="prefs__card concierge-panel" data-testid="orders-list">
            <h2>{t('account.orders')}</h2>
            <ul className="prefs__list">
              {orders.map((order) => {
                const id = orderIdFromRef(order.orderRef);
                return (
                  <li key={order.orderRef} data-testid="order-row">
                    <span className="prefs__purpose">
                      {id ? <Link href={`/account/orders/${id}`}>{order.name}</Link> : order.name}
                    </span>
                    <span className="prefs__meta">{t('orders.placed')} {formatDateTime(order.processedAt)}</span>
                    <span>{formatMoney(order.total)}</span>
                    <span className="prefs__state">
                      {order.cancelled ? t('orders.cancelled') : `${t('orders.fulfillment')}: ${order.fulfillmentStatus}`}
                    </span>
                  </li>
                );
              })}
            </ul>
            {moreError ? <AccountNotice condition={moreError} returnPath="/account/orders" /> : null}
            {next ? (
              <div className="prefs__actions">
                <button type="button" className="btn btn--ghost" disabled={loadingMore} onClick={() => void loadMore(next)} data-testid="orders-more">
                  {loadingMore ? t('account.working') : t('orders.more')}
                </button>
              </div>
            ) : null}
          </section>
        );
      }}
    </ResourceView>
  );
}

export function AccountOrderDetail({ orderId }: { orderId: string }): ReactElement {
  return (
    <AccountPage>
      <OrderDetailBody orderId={orderId} />
    </AccountPage>
  );
}

function OrderDetailBody({ orderId }: { orderId: string }): ReactElement {
  const { t, formatMoney } = useCommerceI18n();
  const { state, reload } = useAccountResource(() => getAccountOrder(orderId));
  return (
    <>
      <p><Link href="/account/orders">{t('orders.back')}</Link></p>
      <ResourceView state={state} reload={() => void reload()} returnPath={`/account/orders/${orderId}`}>
        {(order) => (
          <section className="prefs__card concierge-panel" data-testid="order-detail">
            <h2>{order.name}</h2>
            <p className="prefs__meta">{t('orders.placed')} {formatDateTime(order.processedAt)}</p>
            <p className="prefs__meta">
              {t('orders.status')}: {order.cancelled ? t('orders.cancelled') : order.fulfillmentStatus}
              {order.financialStatus ? ` · ${order.financialStatus}` : ''}
            </p>
            <p>{t('orders.total')}: {formatMoney(order.total)}</p>
            {Number(order.totalRefunded.amount) > 0 ? <p>{t('orders.refunded')}: {formatMoney(order.totalRefunded)}</p> : null}

            <h3>{t('order.items')}</h3>
            <ul className="prefs__list" data-testid="order-lines">
              {order.lines.map((line, index) => (
                <li key={`${line.title}-${index}`}>
                  <span className="prefs__purpose">{line.title}{line.variantTitle ? ` — ${line.variantTitle}` : ''}</span>
                  <span className="prefs__meta">{t('orders.quantity', { quantity: line.quantity })}</span>
                  <span>{formatMoney(line.total)}</span>
                </li>
              ))}
            </ul>

            {order.fulfillments.length === 0 ? (
              <><h3>{t('order.tracking')}</h3><p className="prefs__note">{t('order.noTracking')}</p></>
            ) : (
              <div data-testid="order-fulfillments">
                <OrderTrackingTimeline orderNumber={order.name} statusLabel={order.cancelled ? t('orders.cancelled') : order.fulfillmentStatus} heading={t('order.tracking')}
                  stages={order.fulfillments.map((f, index) => ({
                    id: `${f.status}-${index}`,
                    label: f.status,
                    ...(f.updatedAt ? { timestamp: formatDateTime(f.updatedAt) } : {}),
                    detail: <>
                      {f.carrier ? <span>{t('order.carrier')}: {f.carrier}</span> : null}
                      {f.trackingNumber ? <span>{t('order.trackingNumber')}: {f.trackingUrl ? <a href={f.trackingUrl} rel="noopener noreferrer" target="_blank">{f.trackingNumber}</a> : f.trackingNumber}</span> : null}
                      {f.estimatedDeliveryAt ? <span>{t('order.eta')}: {formatDateTime(f.estimatedDeliveryAt)}</span> : null}
                    </>,
                  }))} />
              </div>
            )}

            {order.refunds.length > 0 ? (
              <>
                <h3>{t('order.refunds')}</h3>
                <ul className="prefs__list">
                  {order.refunds.map((refund, index) => (
                    <li key={`${refund.createdAt}-${index}`}>
                      <span className="prefs__purpose">{formatDateTime(refund.createdAt)}</span>
                      <span>{formatMoney(refund.amount)}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {order.statusPageUrl ? (
              <div className="prefs__actions">
                <a className="btn btn--ghost" href={order.statusPageUrl} rel="noopener noreferrer" target="_blank">{t('order.statusPage')}</a>
              </div>
            ) : null}
          </section>
        )}
      </ResourceView>
    </>
  );
}

export function AccountAddresses(): ReactElement {
  return (
    <AccountPage>
      <AddressesBody />
    </AccountPage>
  );
}

function AddressesBody(): ReactElement {
  const { t } = useCommerceI18n();
  const { state, reload } = useAccountResource(listAccountAddresses);
  return (
    <ResourceView state={state} reload={() => void reload()} returnPath="/account/addresses">
      {(data) => {
        if (data.status === 'NOT_CONFIGURED') return <AccountNotice condition="NOT_CONFIGURED" />;
        if (data.status === 'LIMITED_SCOPE') return <AccountNotice condition="LIMITED_SCOPE" />;
        if (data.addresses.length === 0) return <p className="prefs__note" data-testid="addresses-empty">{t('addresses.empty')}</p>;
        return (
          <section className="prefs__card concierge-panel" data-testid="addresses-list">
            <h2>{t('account.addresses')}</h2>
            <ul className="prefs__list">
              {data.addresses.map((address) => (
                <li key={address.addressRef}>
                  <address className="prefs__purpose">
                    {address.lines.map((line, index) => <span key={index}>{line}<br /></span>)}
                  </address>
                  {address.isDefault ? <span className="prefs__state prefs__state--granted">{t('addresses.default')}</span> : null}
                </li>
              ))}
            </ul>
          </section>
        );
      }}
    </ResourceView>
  );
}
