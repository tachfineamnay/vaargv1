'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import Link from 'next/link';
import { z } from 'zod';
import { get, post, type MerchantCondition } from '../../lib/merchant-client';
import { useCommerceI18n } from '../useCommerceI18n';
import { MerchantNotice, useMerchantResource } from './MerchantShell';

const invitationList = z.object({ invitations: z.array(z.object({ invitationId: z.uuid(), email: z.string(), role: z.enum(['marketing', 'support']), expiresAt: z.string() })) });

export function MerchantInvitations(): ReactElement {
  const { t } = useCommerceI18n();
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MerchantCondition | null>(null);
  const invitations = useMerchantResource(() => get('settings/team/invitations', raw => invitationList.parse(raw)), []);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true); setError(null); setLink('');
    const result = await post('settings/team/invitations', { email: data.get('email'), role: data.get('role') }, raw => z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expiresAt: z.string() }).parse(raw));
    setBusy(false);
    if (result.ok) { setLink(`${window.location.origin}/join#${result.data.token}`); void invitations.reload(); }
    else setError(result.condition);
  }
  async function revoke(id: string) {
    setBusy(true); setError(null);
    const result = await post(`settings/team/invitations/${encodeURIComponent(id)}/revoke`, {}, raw => z.object({ status: z.literal('revoked') }).parse(raw));
    setBusy(false);
    if (result.ok) { setLink(''); void invitations.reload(); } else setError(result.condition);
  }
  return <form className="account-form" onSubmit={event => void submit(event)}>
    <h3>{t('invite.title')}</h3>
    <label>{t('merchant.login.email')}<input name="email" type="email" autoComplete="off" required maxLength={320} /></label>
    <label>{t('invite.role')}<select name="role"><option value="marketing">{t('merchant.rolemarketing')}</option><option value="support">{t('merchant.rolesupport')}</option></select></label>
    {error ? <MerchantNotice condition={error} /> : null}
    <button type="submit" className="btn btn--small" disabled={busy}>{t('invite.create')}</button>
    {link ? <label>{t('invite.link')}<input value={link} readOnly onFocus={event => event.currentTarget.select()} /></label> : null}
    {invitations.state.status === 'error' ? <MerchantNotice condition={invitations.state.condition} onRetry={() => void invitations.reload()} /> : null}
    {invitations.state.status === 'ready' && invitations.state.data.invitations.length ? <><h4>{t('invite.pending')}</h4><ul className="prefs__list">{invitations.state.data.invitations.map(invitation => <li key={invitation.invitationId}>
      <span>{invitation.email}</span><button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => void revoke(invitation.invitationId)}>{t('settings.teamRevoke')}</button>
    </li>)}</ul></> : null}
  </form>;
}

export function AcceptMerchantInvitation(): ReactElement {
  const { t } = useCommerceI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [done, setDone] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = window.location.hash.slice(1);
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) { setError(true); return; }
    const data = new FormData(event.currentTarget);
    setBusy(true); setError(false);
    const result = await post('auth/invitations/accept', { token, displayName: data.get('name'), password: data.get('password') }, raw => z.object({ status: z.literal('accepted') }).parse(raw));
    setBusy(false);
    if (result.ok) { window.history.replaceState(null, '', window.location.pathname); setDone(true); }
    else setError(true);
  }
  return <div className="merchant-area"><section className="prefs__card account-form merchant-login">
    <h1>{t('invite.join')}</h1>
    {done ? <><p role="status">{t('invite.done')}</p><Link href="/merchant">{t('merchant.login.submit')}</Link></> : <form className="account-form" onSubmit={event => void submit(event)}>
      <label>{t('invite.name')}<input name="name" autoComplete="name" required maxLength={200} /></label>
      <label>{t('merchant.login.password')}<input name="password" type="password" autoComplete="new-password" minLength={8} maxLength={200} required /></label>
      {error ? <p role="alert">{t('invite.invalid')}</p> : null}
      <button type="submit" className="btn" disabled={busy}>{t('invite.accept')}</button>
    </form>}
  </section></div>;
}
