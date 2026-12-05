'use client';

import { useCallback, useState, type FormEvent, type ReactElement } from 'react';
import { MerchantNotice, Restricted, useMerchant, useMerchantResource } from './MerchantShell';
import { getMerchantDiagnostics, getMerchantLimits, reconcileMerchantJobs, saveMerchantLimits } from '../../lib/merchant-client';
import { useCommerceI18n } from '../useCommerceI18n';

/**
 * Operations panel: what is broken in this store, what the merchant can do
 * about it, and the limits this tenant is subject to. Every value comes from
 * the tenant-scoped API; nothing is inferred in the browser.
 */
export function MerchantOperations(): ReactElement {
  const { t } = useCommerceI18n();
  const { can } = useMerchant();
  const diagnostics = useMerchantResource(() => getMerchantDiagnostics(), []);
  const limits = useMerchantResource(() => getMerchantLimits(), []);
  const [saved, setSaved] = useState(false);
  const [reconciled, setReconciled] = useState<number | null>(null);

  const submit = useCallback(async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const requestsPerMinute = Number(form.get('requestsPerMinute') ?? '');
    const monthlyLimitUsd = String(form.get('monthlyLimitUsd') ?? '').trim();
    const monthlyCallLimit = Number(form.get('monthlyCallLimit') ?? '');
    await saveMerchantLimits({
      rateLimits: [{ provider: 'shopify', requestsPerMinute, burst: Number(form.get('burst') ?? 1) }],
      aiBudget: monthlyLimitUsd ? { monthlyLimitUsd, monthlyCallLimit } : null,
    });
    setSaved(true);
    limits.reload();
  }, [limits]);

  if (!can('operations:read')) {
    return <Restricted />;
  }

  return (
    <section id="operations" className="prefs__card" aria-labelledby="operations-title">
      <h2 id="operations-title">{t('operations.title')}</h2>
      {diagnostics.state.status === 'loading' ? (
        <p className="prefs__note" role="status">{t('operations.loading')}</p>
      ) : diagnostics.state.status === 'error' ? (
        <MerchantNotice condition={diagnostics.state.condition} onRetry={() => diagnostics.reload()} />
      ) : diagnostics.state.status === 'ready' ? (
        diagnostics.state.data.actions.length === 0 ? (
          <p className="prefs__note" data-testid="operations-healthy">{t('operations.healthy')}</p>
        ) : (
          <ul className="prefs__list" data-testid="operations-actions">
            {diagnostics.state.data.actions.map((action) => (
              <li key={action.code} data-severity={action.severity}>
                <strong>{action.summary}</strong>
                {action.remedy ? <span> — {action.remedy}</span> : null}
              </li>
            ))}
          </ul>
        )
      ) : null}

      <p className="prefs__note">
        <button
          type="button"
          className="btn btn--ghost btn--small"
          onClick={() => void reconcileMerchantJobs().then((result) => {
            if (result.ok) {
              setReconciled(result.data.reconciled);
              diagnostics.reload();
            }
          })}
          data-testid="operations-reconcile"
        >
          {t('operations.reconcile')}
        </button>
        {reconciled !== null ? <span role="status" data-testid="operations-reconciled">{t('operations.reconciled', { count: reconciled })}</span> : null}
      </p>

      {can('settings:write') ? (
        <form className="account-form" onSubmit={(event) => void submit(event)} data-testid="operations-limits">
          <h3>{t('operations.limits')}</h3>
          {limits.state.status === 'ready' ? (
            <>
              <label>
                {t('operations.requestsPerMinute')}
                <input
                  name="requestsPerMinute"
                  type="number"
                  min={1}
                  max={600}
                  defaultValue={limits.state.data.rateLimits.find((item) => item.provider === 'shopify')?.requestsPerMinute ?? 60}
                />
              </label>
              <label>
                {t('operations.burst')}
                <input
                  name="burst"
                  type="number"
                  min={1}
                  max={50}
                  defaultValue={limits.state.data.rateLimits.find((item) => item.provider === 'shopify')?.burst ?? 1}
                />
              </label>
              <label>
                {t('operations.aiBudgetUsd')}
                <input
                  name="monthlyLimitUsd"
                  type="number"
                  min={0}
                  step="0.01"
                  defaultValue={limits.state.data.aiBudget?.monthlyLimitUsd ?? ''}
                />
              </label>
              <label>
                {t('operations.aiCallLimit')}
                <input
                  name="monthlyCallLimit"
                  type="number"
                  min={1}
                  defaultValue={limits.state.data.aiBudget?.monthlyCallLimit ?? 1000}
                />
              </label>
            </>
          ) : null}
          <button type="submit" className="btn btn--small">{t('operations.save')}</button>
          {saved ? <p role="status" data-testid="operations-saved">{t('operations.saved')}</p> : null}
        </form>
      ) : null}
    </section>
  );
}
