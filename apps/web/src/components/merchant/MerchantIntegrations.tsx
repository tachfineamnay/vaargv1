'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import { useCommerceI18n } from '../useCommerceI18n';
import { disconnectShopify, disconnectWooCommerce, getIntegration, saveIntegration, verifyIntegration, type MerchantCondition } from '../../lib/merchant-client';
import { MerchantNotice, useMerchantResource } from './MerchantShell';

type Provider = 'shopify' | 'woocommerce';

export function MerchantIntegrations({ writable }: { writable: boolean }): ReactElement {
  const { t, locale } = useCommerceI18n();
  return <section id="connections" className="prefs__card merchant-integrations" aria-labelledby="merchant-connections-title">
    <div className="merchant-integrations__intro">
      <p className="workspace-nav__eyebrow">VAARG · COMMERCE</p>
      <h2 id="merchant-connections-title">{t('connections.title')}</h2>
      <p className="prefs__note">{t('connections.intro')}</p>
      <p className="prefs__note">{locale === 'fr' ? 'Pour WordPress, connectez la boutique via WooCommerce.' : locale === 'de' ? 'Verbinden Sie WordPress-Shops über WooCommerce.' : 'For WordPress stores, connect through WooCommerce.'}</p>
    </div>
    <div className="merchant-integrations__grid">
      <Connection provider="shopify" writable={writable} />
      <Connection provider="woocommerce" writable={writable} />
    </div>
  </section>;
}

function Connection({ provider, writable }: { provider: Provider; writable: boolean }): ReactElement {
  const { t } = useCommerceI18n();
  const resource = useMerchantResource(() => getIntegration(provider), [provider]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<'saved' | 'connected' | 'failed' | 'disconnected' | null>(null);
  const [error, setError] = useState<MerchantCondition | null>(null);
  const data = resource.state.status === 'ready' ? resource.state.data : null;
  const configured = data?.status === 'CONFIGURED';
  const label = provider === 'shopify' ? 'Shopify' : 'WooCommerce';

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const body = provider === 'shopify'
      ? { domain: String(values.get('domain') ?? '').trim().toLowerCase(), storefrontTokenType: String(values.get('tokenType')), storefrontToken: String(values.get('token') ?? '') }
      : { website: String(values.get('website') ?? '').trim(), consumerKey: String(values.get('key') ?? '').trim(), consumerSecret: String(values.get('secret') ?? '').trim() };
    setBusy(true); setError(null); setMessage(null);
    const result = await saveIntegration(provider, body);
    setBusy(false);
    if (result.ok) { form.reset(); setMessage('saved'); void resource.reload(); }
    else setError(result.condition);
  }
  async function verify() {
    setBusy(true); setError(null); setMessage(null);
    const result = await verifyIntegration(provider);
    setBusy(false);
    if (!result.ok) setError(result.condition);
    else setMessage(result.data.status === 'CONNECTED' ? 'connected' : 'failed');
  }
  async function disconnect() {
    setBusy(true); setError(null); setMessage(null);
    const result = await (provider === 'shopify' ? disconnectShopify() : disconnectWooCommerce());
    setBusy(false);
    if (result.ok && result.data.status === 'DISCONNECTED') { setMessage('disconnected'); void resource.reload(); }
    else if (result.ok) { setMessage('failed'); void resource.reload(); }
    else setError(result.condition);
  }

  return <article className="merchant-connection" aria-labelledby={`${provider}-title`}>
    <div className="merchant-connection__head">
      <div><p className="merchant-connection__eyebrow">{t('connections.provider')}</p><h3 id={`${provider}-title`}>{label}</h3></div>
      {data ? <span className="merchant-connection__status">{data.status === 'CONFIGURED' ? t('connections.configured') : data.status === 'VAULT_NOT_CONFIGURED' ? t('connections.vaultUnavailable') : t('connections.notConfigured')}</span> : null}
    </div>
    {resource.state.status === 'loading' ? <p className="prefs__note" role="status">{t('merchant.loading')}</p> : null}
    {resource.state.status === 'error' ? <MerchantNotice condition={resource.state.condition} onRetry={() => void resource.reload()} /> : null}
    {data?.domain || data?.website ? <p className="merchant-connection__address">{data.domain ?? data.website}</p> : null}
    {configured && provider === 'shopify' && data?.storefrontTokenType === 'private' ? <p className="prefs__note">{t('connections.privateCart')}</p> : null}
    {message ? <p className="merchant-connection__message" role={message === 'failed' ? 'alert' : 'status'}>{t(`connections.${message}`)}</p> : null}
    {error ? <MerchantNotice condition={error} /> : null}
    {writable && data && data.status !== 'VAULT_NOT_CONFIGURED' ? <>
      <div className="prefs__actions merchant-connection__actions">
        {configured ? <button className="btn btn--small" type="button" disabled={busy} onClick={() => void verify()}>{busy ? t('merchant.loading') : t('connections.verify')}</button> : null}
        {configured ? <button className="btn btn--ghost btn--small" type="button" disabled={busy} onClick={() => void disconnect()}>{t('connections.disconnect')}</button> : null}
      </div>
      <details className="merchant-connection__details">
        <summary>{configured ? t('connections.replace') : t('connections.configure')}</summary>
        <form className="account-form" onSubmit={event => void save(event)}>
          {provider === 'shopify' ? <>
            <p className="prefs__note">{t('connections.shopifyHint')}</p>
            <label>{t('connections.shopDomain')}<input name="domain" type="text" defaultValue={data.domain ?? ''} pattern="[a-z0-9][a-z0-9-]*\.myshopify\.com" autoCapitalize="none" autoCorrect="off" required /></label>
            <label>{t('connections.tokenType')}<select name="tokenType" defaultValue={data.storefrontTokenType ?? 'public'}><option value="public">{t('connections.public')}</option><option value="private">{t('connections.private')}</option></select></label>
            <label>{t('connections.token')}<input name="token" type="password" autoComplete="off" maxLength={4096} required /></label>
          </> : <>
            <p className="prefs__note">{t('connections.wooHint')}</p>
            <label>{t('connections.website')}<input name="website" type="url" defaultValue={data.website ?? ''} placeholder="https://example.com" maxLength={2048} required /></label>
            <label>{t('connections.consumerKey')}<input name="key" type="password" autoComplete="off" maxLength={256} required /></label>
            <label>{t('connections.consumerSecret')}<input name="secret" type="password" autoComplete="off" maxLength={256} required /></label>
          </>}
          <p className="prefs__note">{t('connections.secrets')}</p>
          <div className="prefs__actions"><button className="btn btn--small" type="submit" disabled={busy}>{busy ? t('merchant.loading') : t('merchant.save')}</button></div>
        </form>
      </details>
    </> : null}
  </article>;
}
