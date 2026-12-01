'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import type { DashboardResponse, MetricValue } from '@vaarg/shared';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime, type MessageKey } from '../../lib/i18n';
import { getDashboard } from '../../lib/merchant-client';
import { MerchantNotice, Restricted, useMerchant, useMerchantResource } from './MerchantShell';

/**
 * FL10 business dashboard. Values come from the API exactly as computed
 * (exact decimal strings per currency); this view never adds currencies,
 * never computes conversions, and always shows status, definition, window
 * and coverage for each metric.
 */
const isoDay = (iso: string) => iso.slice(0, 10);

export function MerchantDashboard(): ReactElement {
  const { t } = useCommerceI18n();
  const { can } = useMerchant();
  const [filters, setFilters] = useState<{ from?: string; to?: string; currency?: string }>({});
  const [draft, setDraft] = useState({ from: '', to: '', currency: '' });
  const { state, reload } = useMerchantResource(() => getDashboard(filters), [filters.from, filters.to, filters.currency]);
  if (!can('metrics:read')) return <SupportLanding />;

  const apply = (event: FormEvent) => {
    event.preventDefault();
    setFilters({
      ...(draft.from ? { from: new Date(`${draft.from}T00:00:00Z`).toISOString() } : {}),
      ...(draft.to ? { to: new Date(`${draft.to}T23:59:59Z`).toISOString() } : {}),
      ...(draft.currency ? { currency: draft.currency.toUpperCase() } : {}),
    });
  };

  return (
    <div className="merchant-dashboard merchant-workspace-content" data-testid="merchant-dashboard">
      <form className="merchant-filters" onSubmit={apply} aria-label={t('merchant.apply')}>
        <label>{t('dashboard.from')} <input type="date" value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} /></label>
        <label>{t('dashboard.to')} <input type="date" value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} /></label>
        <label>
          {t('dashboard.currency')}{' '}
          <input value={draft.currency} onChange={(e) => setDraft({ ...draft, currency: e.target.value })} pattern="[A-Za-z]{3}" maxLength={3} placeholder="EUR" aria-describedby="currency-hint" />
        </label>
        <span id="currency-hint" className="prefs__meta">{t('dashboard.allCurrencies')}</span>
        <button type="submit" className="btn btn--small">{t('merchant.apply')}</button>
      </form>
      {state.status === 'loading' ? <p className="state__detail">{t('merchant.loading')}</p> : null}
      {state.status === 'error' ? <MerchantNotice condition={state.condition} onRetry={() => void reload()} /> : null}
      {state.status === 'ready' ? <DashboardBody data={state.data} /> : null}
    </div>
  );
}

function DashboardBody({ data }: { data: DashboardResponse }): ReactElement {
  const { t } = useCommerceI18n();
  const groups = [...data.currencies.map((c) => ({ key: c, label: c })), { key: '', label: '—' }];
  return (
    <>
      <p className="prefs__meta" data-testid="dashboard-window">
        {t('dashboard.window')}: {isoDay(data.window.from)} → {isoDay(data.window.to)}
      </p>
      {data.currencies.length === 0 ? <section className="merchant-empty-panel" data-testid="dashboard-no-orders"><span className="merchant-empty-panel__mark" aria-hidden="true">◇</span><h2>{t("merchant.nav.dashboard")}</h2><p>{t("dashboard.noOrders")}</p></section> : null}
      {groups.map((group) => {
        const metrics = data.metrics.filter((m) => (m.currency ?? '') === group.key);
        if (metrics.length === 0) return null;
        return (
          <section key={group.key || 'counts'} className="merchant-section" data-testid={`dashboard-group-${group.key || 'counts'}`}>
            {group.key ? <h2>{group.label}</h2> : null}
            <div className="merchant-cards">
              {metrics.map((metric) => <MetricCard key={`${metric.key}-${metric.currency ?? ''}`} metric={metric} />)}
            </div>
          </section>
        );
      })}
      <section className="merchant-section">
        <h2>{t('dashboard.operations')}</h2>
        <div className="merchant-cards">
          <article className="prefs__card" data-testid="dashboard-sync">
            <h3>{t('dashboard.sync')}</h3>
            {data.sync.access === 'RESTRICTED' ? <Restricted /> : data.sync.data.length === 0 ? <p className="prefs__note">{t('merchant.empty')}</p> : (
              <ul className="prefs__list">
                {data.sync.data.map((s) => (
                  <li key={s.key}>
                    <span className="prefs__purpose">{s.key}</span>
                    <span className="prefs__state">{s.status}</span>
                    <span className="prefs__meta">{s.windowDays ? `${s.windowDays}d` : ''}{s.readAllOrders ? ' · all orders' : ''} · {formatDateTime(s.syncedAt)}</span>
                    {s.lastErrorCode ? <span className="prefs__meta">{s.lastErrorCode}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </article>
          <article className="prefs__card" data-testid="dashboard-webhooks">
            <h3>{t('dashboard.webhooks')}</h3>
            {data.webhooks.access === 'RESTRICTED' ? <Restricted /> : (
              <>
                <dl className="merchant-dl">
                  <dt>received</dt><dd>{data.webhooks.data.received}</dd>
                  <dt>processed</dt><dd>{data.webhooks.data.processed}</dd>
                  <dt>retry</dt><dd>{data.webhooks.data.retryScheduled}</dd>
                  <dt>dead letter</dt><dd>{data.webhooks.data.deadLettered}</dd>
                  <dt>in flight</dt><dd>{data.webhooks.data.inFlight}</dd>
                  <dt>expired leases</dt><dd>{data.webhooks.data.expiredLeases}</dd>
                </dl>
                <p className="prefs__meta">{data.webhooks.data.definition}</p>
              </>
            )}
          </article>
          <article className="prefs__card" data-testid="dashboard-ai">
            <h3>{t('dashboard.ai')}</h3>
            {data.ai.access === 'RESTRICTED' ? <Restricted /> : (
              <>
                <p className="prefs__note">{data.ai.data.hermesEnabled ? t('dashboard.hermesEnabled') : t('dashboard.hermesDisabled')}</p>
                <p className="prefs__state">{t(`dashboard.status${data.ai.data.status}` as MessageKey)}{data.ai.data.reason ? ` · ${data.ai.data.reason}` : ''}</p>
                <ul className="prefs__list">
                  {data.ai.data.providers.map((p) => (
                    <li key={p.provider}>
                      <span className="prefs__purpose">{p.provider}</span>
                      <span className="prefs__meta">USD {p.spentUsd ?? '0'} / {p.limitUsd ?? '—'} (reserved {p.reservedUsd ?? '0'}) · {p.calls} calls</span>
                    </li>
                  ))}
                </ul>
                <p className="prefs__meta">{data.ai.data.definition}</p>
              </>
            )}
          </article>
        </div>
      </section>
    </>
  );
}

function MetricCard({ metric }: { metric: MetricValue }): ReactElement {
  const { t, formatMoney } = useCommerceI18n();
  const value =
    metric.value === null ? '—'
      : metric.unit === 'MONEY' && metric.currency ? formatMoney({ amount: metric.value, currencyCode: metric.currency })
        : metric.unit === 'RATIO' ? `${(Number(metric.value) * 100).toFixed(1)} %`
          : metric.value;
  return (
    <article className={`prefs__card metric metric--${metric.status}`} data-testid={`metric-${metric.key}${metric.currency ? `-${metric.currency}` : ''}`} data-status={metric.status}>
      <h3>{t(`metric.${metric.key}` as MessageKey)}</h3>
      <p className="metric__value">{value}</p>
      <p className="prefs__state">{t(`dashboard.status${metric.status}` as MessageKey)}{metric.reason ? ` · ${metric.reason}` : ''}</p>
      <details>
        <summary>{t('dashboard.definition')}</summary>
        <p className="prefs__meta">{metric.definition}</p>
        <p className="prefs__meta">{t('dashboard.coverage')}: {metric.coverage}</p>
      </details>
    </article>
  );
}

/** Support operators do not see business metrics (no COMMERCIAL_ANALYTICS purpose). */
function SupportLanding(): ReactElement {
  const { t } = useCommerceI18n();
  const { can } = useMerchant();
  return (
    <div className="prefs__card" data-testid="merchant-landing">
      <p className="prefs__note">{t('merchant.restricted')}</p>
      <div className="prefs__actions">
        {can('support:read') ? <a className="btn" href="/merchant/support">{t('support.inbox')}</a> : null}
        {can('customers:read') ? <a className="btn btn--ghost" href="/merchant/customers">{t('merchant.nav.customers')}</a> : null}
      </div>
    </div>
  );
}
