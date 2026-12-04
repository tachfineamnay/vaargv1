'use client';

import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { useCommerceI18n } from '../useCommerceI18n';
import {
  disconnectShopify,
  disconnectWooCommerce,
  getIntegration,
  getShopifyIntegration,
  installShopify,
  reconcileShopifyWebhooks,
  refreshShopifyToken,
  saveIntegration,
  saveShopifyCustomerAccount,
  saveShopifyStorefront,
  verifyShopify,
  verifyWooCommerce,
  wooBridgeDownloadUrl,
  type MerchantCondition,
} from '../../lib/merchant-client';
import { MerchantNotice, useMerchantResource } from './MerchantShell';
import type { MessageKey } from '../../lib/i18n';

type Provider = 'woocommerce';
type BridgeReadiness = 'READY' | 'OUTDATED' | 'INCOMPATIBLE' | 'ABSENT' | 'UNAUTHORIZED' | 'UNREACHABLE';
type PermissionState = 'READ' | 'FORBIDDEN' | 'UNAUTHORIZED' | 'NOT_FOUND' | 'UNKNOWN';

const bridgeLabel: Record<BridgeReadiness, MessageKey> = {
  READY: 'connections.bridge.ready',
  ABSENT: 'connections.bridge.absent',
  INCOMPATIBLE: 'connections.bridge.incompatible',
  OUTDATED: 'connections.bridge.outdated',
  UNAUTHORIZED: 'connections.bridge.unauthorized',
  UNREACHABLE: 'connections.bridge.unreachable',
};

const permissionLabel: Record<PermissionState, MessageKey> = {
  READ: 'connections.permission.read',
  FORBIDDEN: 'connections.permission.forbidden',
  UNAUTHORIZED: 'connections.permission.unauthorized',
  NOT_FOUND: 'connections.permission.not_found',
  UNKNOWN: 'connections.permission.unknown',
};
type ShopifyMessage = 'saved' | 'connected' | 'failed' | 'disconnected' | 'installed' | 'refreshed' | 'reconciled' | null;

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
      <ShopifyConnection writable={writable} />
      <Connection provider="woocommerce" writable={writable} />
    </div>
  </section>;
}

/**
 * Shopify connection panel: installation (OAuth), granted permissions, health
 * diagnostics, synchronization state, credential recovery and disconnection.
 * Every state comes from a verified backend read.
 */
function ShopifyConnection({ writable }: { writable: boolean }): ReactElement {
  const { t } = useCommerceI18n();
  const resource = useMerchantResource(() => getShopifyIntegration(), []);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<ShopifyMessage>(null);
  const [error, setError] = useState<MerchantCondition | null>(null);
  const [missingScopes, setMissingScopes] = useState<string[]>([]);
  const data = resource.state.status === 'ready' ? resource.state.data : null;

  useEffect(() => {
    const outcome = new URLSearchParams(window.location.search).get('shopify');
    if (!outcome) return;
    if (outcome === 'connected') setMessage('connected');
    else if (outcome === 'error') setMessage('failed');
    void resource.reload();
    // The redirect outcome is read once, right after the provider returns.
  }, []);

  async function install(domain: string | undefined) {
    setBusy(true); setError(null); setMessage(null);
    const result = await installShopify(domain);
    setBusy(false);
    if (!result.ok) { setError(result.condition); return; }
    window.location.href = result.data.url;
  }

  async function verify() {
    setBusy(true); setError(null); setMessage(null);
    const result = await verifyShopify();
    setBusy(false);
    if (!result.ok) { setError(result.condition); return; }
    setMissingScopes(result.data.admin.missingScopes);
    setMessage(result.data.status === 'CONNECTED' ? 'connected' : 'failed');
    void resource.reload();
  }

  async function refresh() {
    setBusy(true); setError(null); setMessage(null);
    const result = await refreshShopifyToken();
    setBusy(false);
    if (!result.ok) { setError(result.condition); return; }
    setMessage('refreshed');
    void resource.reload();
  }

  async function reconcile() {
    setBusy(true); setError(null); setMessage(null);
    const result = await reconcileShopifyWebhooks();
    setBusy(false);
    if (!result.ok) { setError(result.condition); return; }
    setMessage('reconciled');
    void resource.reload();
  }

  async function disconnect() {
    setBusy(true); setError(null); setMessage(null);
    const result = await disconnectShopify();
    setBusy(false);
    if (!result.ok) { setError(result.condition); return; }
    setMessage(result.data.status === 'DISCONNECTED' ? 'disconnected' : 'failed');
    void resource.reload();
  }

  async function saveStorefront(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    setBusy(true); setError(null); setMessage(null);
    const result = await saveShopifyStorefront({
      domain: String(values.get('domain') ?? '').trim().toLowerCase(),
      storefrontTokenType: String(values.get('tokenType')) === 'private' ? 'private' : 'public',
      storefrontToken: String(values.get('token') ?? '').trim(),
    });
    setBusy(false);
    if (!result.ok) { setError(result.condition); return; }
    form.reset();
    setMessage('saved');
    void resource.reload();
  }

  async function saveCustomerAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    setBusy(true); setError(null); setMessage(null);
    const result = await saveShopifyCustomerAccount({
      clientId: String(values.get('clientId') ?? '').trim(),
      clientSecret: String(values.get('clientSecret') ?? '').trim(),
    });
    setBusy(false);
    if (!result.ok) { setError(result.condition); return; }
    form.reset();
    setMessage('saved');
    void resource.reload();
  }

  const connected = data?.status === 'CONNECTED';
  const reauthRequired = data?.status === 'REAUTH_REQUIRED';
  const capabilities = data?.capabilities;

  return <article className="merchant-connection" aria-labelledby="shopify-title">
    <div className="merchant-connection__head">
      <div><p className="merchant-connection__eyebrow">{t('connections.provider')}</p><h3 id="shopify-title">Shopify</h3></div>
      {data ? <span className="merchant-connection__status">{statusLabel(t, data.status)}</span> : null}
    </div>
    {resource.state.status === 'loading' ? <p className="prefs__note" role="status">{t('merchant.loading')}</p> : null}
    {resource.state.status === 'error' ? <MerchantNotice condition={resource.state.condition} onRetry={() => void resource.reload()} /> : null}
    {data?.domain ? <p className="merchant-connection__address">{data.domain}</p> : null}
    {message ? <p className="merchant-connection__message" role={message === 'failed' ? 'alert' : 'status'}>{t(`connections.${message}`)}</p> : null}
    {error ? <MerchantNotice condition={error} /> : null}
    {reauthRequired ? <p className="prefs__note" role="alert">{t('connections.reauthRequired')}</p> : null}
    {missingScopes.length ? <p className="prefs__note" role="alert">{t('connections.missingScopes')}: {missingScopes.join(', ')}</p> : null}

    {capabilities ? <ul className="merchant-connection__capabilities">
      {(['catalog', 'cart', 'checkout', 'customers', 'orders', 'inventory', 'pricing', 'webhooks'] as const).map((capability) =>
        <li key={capability} data-state={capabilities[capability] ? 'ready' : 'unavailable'}>
          {t(`connections.capability.${capability}`)} · {capabilities[capability] ? t('connections.ready') : t('connections.unavailable')}
        </li>,
      )}
    </ul> : null}

    {data?.grantedScopes?.length ? <details className="merchant-connection__details">
      <summary>{t('connections.grantedScopes')} ({data.grantedScopes.length})</summary>
      <p className="prefs__note">{data.grantedScopes.join(', ')}</p>
    </details> : null}

    {data?.tokenExpiresAt ? <p className="prefs__note">{t('connections.tokenExpiry')}: {data.tokenExpiresAt}</p> : null}
    {data?.catalog ? <p className="prefs__note">{t('connections.catalogSync')}: {data.catalog.status}{data.catalog.completedAt ? ` · ${data.catalog.completedAt}` : ''}</p> : null}
    {data?.webhooks?.configured ? <p className="prefs__note">{t('connections.webhooks')}: {data.webhooks.count ?? data.webhooks.topics.length}</p> : null}

    {writable && data && data.status !== 'VAULT_NOT_CONFIGURED' ? <>
      <div className="prefs__actions merchant-connection__actions">
        {connected || reauthRequired ? <button className="btn btn--small" type="button" disabled={busy} onClick={() => void verify()}>{busy ? t('merchant.loading') : t('connections.verify')}</button> : null}
        {connected ? <button className="btn btn--ghost btn--small" type="button" disabled={busy} onClick={() => void refresh()}>{t('connections.refreshToken')}</button> : null}
        {connected ? <button className="btn btn--ghost btn--small" type="button" disabled={busy} onClick={() => void reconcile()}>{t('connections.reconcileWebhooks')}</button> : null}
        {connected || reauthRequired ? <button className="btn btn--ghost btn--small" type="button" disabled={busy} onClick={() => void disconnect()}>{t('connections.disconnect')}</button> : null}
      </div>
      <details className="merchant-connection__details" open={!connected}>
        <summary>{connected || reauthRequired ? t('connections.reconnect') : t('connections.install')}</summary>
        <p className="prefs__note">{t('connections.installHint')}</p>
        <form className="account-form" onSubmit={(event) => { event.preventDefault(); const value = new FormData(event.currentTarget).get('shopDomain'); void install(String(value ?? '').trim().toLowerCase() || undefined); }}>
          <label>{t('connections.shopDomain')}<input name="shopDomain" type="text" defaultValue={data.domain ?? ''} pattern="[a-z0-9][a-z0-9-]*\.myshopify\.com" autoCapitalize="none" autoCorrect="off" required /></label>
          <div className="prefs__actions"><button className="btn btn--small" type="submit" disabled={busy}>{busy ? t('merchant.loading') : t('connections.install')}</button></div>
        </form>
      </details>
      {connected ? <details className="merchant-connection__details">
        <summary>{t('connections.storefrontToken')}</summary>
        <form className="account-form" onSubmit={(event) => void saveStorefront(event)}>
          <label>{t('connections.shopDomain')}<input name="domain" type="text" defaultValue={data.domain ?? ''} pattern="[a-z0-9][a-z0-9-]*\.myshopify\.com" autoCapitalize="none" autoCorrect="off" required /></label>
          <label>{t('connections.tokenType')}<select name="tokenType" defaultValue={data.storefront.tokenType ?? 'public'}><option value="public">{t('connections.public')}</option><option value="private">{t('connections.private')}</option></select></label>
          <label>{t('connections.token')}<input name="token" type="password" autoComplete="off" maxLength={4096} required /></label>
          <p className="prefs__note">{t('connections.secrets')}</p>
          <div className="prefs__actions"><button className="btn btn--small" type="submit" disabled={busy}>{busy ? t('merchant.loading') : t('merchant.save')}</button></div>
        </form>
      </details> : null}
      {connected ? <details className="merchant-connection__details">
        <summary>{t('connections.customerAccount')}</summary>
        <form className="account-form" onSubmit={(event) => void saveCustomerAccount(event)}>
          <label>{t('connections.customerAccountClientId')}<input name="clientId" type="text" autoComplete="off" maxLength={200} required /></label>
          <label>{t('connections.customerAccountClientSecret')}<input name="clientSecret" type="password" autoComplete="off" maxLength={512} required /></label>
          <p className="prefs__note">{t('connections.secrets')}</p>
          <div className="prefs__actions"><button className="btn btn--small" type="submit" disabled={busy}>{busy ? t('merchant.loading') : t('merchant.save')}</button></div>
        </form>
      </details> : null}
      {connected ? <p className="prefs__note">{t('connections.disconnectWarning')}</p> : null}
    </> : null}
  </article>;
}

type Translation = (key: MessageKey) => string;

function statusLabel(t: Translation, status: string): string {
  if (status === 'CONNECTED') return t('connections.connectedLabel');
  if (status === 'REAUTH_REQUIRED') return t('connections.reauthRequired');
  if (status === 'DISCONNECTED') return t('connections.disconnected');
  if (status === 'STOREFRONT_ONLY') return t('connections.storefrontOnly');
  if (status === 'VAULT_NOT_CONFIGURED') return t('connections.vaultUnavailable');
  return t('connections.notConfigured');
}

function Connection({ provider, writable }: { provider: Provider; writable: boolean }): ReactElement {
  const { t } = useCommerceI18n();
  const resource = useMerchantResource(() => getIntegration(provider), [provider]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<'saved' | 'connected' | 'failed' | 'disconnected' | null>(null);
  const [error, setError] = useState<MerchantCondition | null>(null);
  const [diagnostics, setDiagnostics] = useState<{
    bridge: { readiness: BridgeReadiness; bridgeVersion: string | null; wooCommerceVersion: string | null; detail: string | null } | null;
    permissions: { resources: Record<string, PermissionState>; writable: 'UNKNOWN' | 'LIKELY' | 'NO' } | null;
  } | null>(null);
  const data = resource.state.status === 'ready' ? resource.state.data : null;
  const configured = data?.status === 'CONFIGURED';
  const label = 'WooCommerce';
  const bridge = diagnostics?.bridge ?? (data?.bridge ? { readiness: data.bridge.readiness, bridgeVersion: data.bridge.bridgeVersion, wooCommerceVersion: data.bridge.wooCommerceVersion, detail: data.bridge.detail } : null);
  const permissions = diagnostics?.permissions ?? (data?.permissions ? { resources: data.permissions.resources, writable: data.permissions.writable } : null);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const body = { website: String(values.get('website') ?? '').trim(), consumerKey: String(values.get('key') ?? '').trim(), consumerSecret: String(values.get('secret') ?? '').trim() };
    setBusy(true); setError(null); setMessage(null);
    const result = await saveIntegration(provider, body);
    setBusy(false);
    if (result.ok) { form.reset(); setMessage('saved'); void resource.reload(); }
    else setError(result.condition);
  }
  async function verify() {
    setBusy(true); setError(null); setMessage(null);
    const result = await verifyWooCommerce();
    setBusy(false);
    if (!result.ok) { setError(result.condition); return; }
    setDiagnostics({ bridge: result.data.bridge, permissions: result.data.permissions });
    setMessage(result.data.status === 'CONNECTED' ? 'connected' : 'failed');
    void resource.reload();
  }
  async function disconnect() {
    setBusy(true); setError(null); setMessage(null);
    const result = await disconnectWooCommerce();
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
    {bridge ? <p className="prefs__note">{t('connections.bridge')}: {t(bridgeLabel[bridge.readiness])}{bridge.wooCommerceVersion ? ` · WooCommerce ${bridge.wooCommerceVersion}` : ''}</p> : null}
    {bridge && bridge.readiness !== 'READY' ? <p className="prefs__note">{t('connections.bridgeHint')}</p> : null}
    {permissions ? <ul className="merchant-connection__capabilities">
      {Object.entries(permissions.resources).map(([resource, state]) =>
        <li key={resource} data-state={state === 'READ' ? 'ready' : 'unavailable'}>
          {resource} · {t(permissionLabel[state])}
        </li>,
      )}
    </ul> : null}
    {message ? <p className="merchant-connection__message" role={message === 'failed' ? 'alert' : 'status'}>{t(`connections.${message}`)}</p> : null}
    {error ? <MerchantNotice condition={error} /> : null}
    {writable && data && data.status !== 'VAULT_NOT_CONFIGURED' ? <>
      <div className="prefs__actions merchant-connection__actions">
        {configured ? <button className="btn btn--small" type="button" disabled={busy} onClick={() => void verify()}>{busy ? t('merchant.loading') : t('connections.verify')}</button> : null}
        {configured ? <button className="btn btn--ghost btn--small" type="button" disabled={busy} onClick={() => void disconnect()}>{t('connections.disconnect')}</button> : null}
        {configured && bridge && bridge.readiness !== 'READY' ? <a className="btn btn--ghost btn--small" href={wooBridgeDownloadUrl} download>{t('connections.downloadPlugin')}</a> : null}
      </div>
      <details className="merchant-connection__details">
        <summary>{configured ? t('connections.replace') : t('connections.configure')}</summary>
        <form className="account-form" onSubmit={event => void save(event)}>
          <p className="prefs__note">{t('connections.wooHint')}</p>
          <label>{t('connections.website')}<input name="website" type="url" defaultValue={data.website ?? ''} placeholder="https://example.com" maxLength={2048} required /></label>
          <label>{t('connections.consumerKey')}<input name="key" type="password" autoComplete="off" maxLength={256} required /></label>
          <label>{t('connections.consumerSecret')}<input name="secret" type="password" autoComplete="off" maxLength={256} required /></label>
          <p className="prefs__note">{t('connections.secrets')}</p>
          <div className="prefs__actions"><button className="btn btn--small" type="submit" disabled={busy}>{busy ? t('merchant.loading') : t('merchant.save')}</button></div>
        </form>
      </details>
    </> : null}
  </article>;
}
