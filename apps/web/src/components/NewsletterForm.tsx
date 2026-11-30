'use client';

import { useRef, useState, type FormEvent, type ReactElement } from 'react';
import { newsletterOptInResultSchema } from '@vaarg/shared';
import { useCommerceI18n } from './useCommerceI18n';

const copy = {
  en: { title: 'News from the atelier', email: 'Email address', consent: 'I agree to receive the newsletter.', submit: 'Subscribe', pending: 'Please check your email to confirm your subscription.', already: 'A confirmation is already pending.', error: 'Subscription is unavailable. Please try again.', sending: 'Sending…' },
  fr: { title: 'Les nouvelles de l’atelier', email: 'Adresse e-mail', consent: 'J’accepte de recevoir la newsletter.', submit: 'S’inscrire', pending: 'Consultez votre e-mail pour confirmer votre inscription.', already: 'Une confirmation est déjà en attente.', error: 'L’inscription est indisponible. Veuillez réessayer.', sending: 'Envoi…' },
  de: { title: 'Neuigkeiten aus dem Atelier', email: 'E-Mail-Adresse', consent: 'Ich möchte den Newsletter erhalten.', submit: 'Anmelden', pending: 'Bitte bestätigen Sie Ihre Anmeldung über Ihre E-Mail.', already: 'Eine Bestätigung steht bereits aus.', error: 'Die Anmeldung ist nicht verfügbar. Bitte versuchen Sie es erneut.', sending: 'Wird gesendet…' },
};

export function NewsletterForm(): ReactElement {
  const { locale } = useCommerceI18n();
  const text = copy[locale];
  const [email, setEmail] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<'pending' | 'already' | 'error' | null>(null);
  const key = useRef<string | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!consent || !email.trim() || busy) return;
    key.current ??= crypto.randomUUID();
    setBusy(true);
    setStatus(null);
    try {
      const response = await fetch('/api/marketing/optin', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), explicitConsent: true, locale, idempotencyKey: key.current }),
      });
      const result = newsletterOptInResultSchema.safeParse(await response.json());
      if (!response.ok || !result.success || result.data.status === 'CONFLICT' || (result.data.status === 'PENDING_CONFIRMATION' && !result.data.confirmationIssued)) throw new Error('Opt-in unavailable');
      setStatus(result.data.status === 'ALREADY_PENDING' ? 'already' : 'pending');
    } catch { setStatus('error'); } finally { setBusy(false); }
  }
  return (
    <form className="newsletter" onSubmit={(event) => void submit(event)}>
      <h2>{text.title}</h2>
      <label>{text.email}<input type="email" required maxLength={320} value={email} onChange={(event) => { setEmail(event.target.value); key.current = null; setStatus(null); }} /></label>
      <label className="newsletter__consent"><input type="checkbox" required checked={consent} onChange={(event) => setConsent(event.target.checked)} />{text.consent}</label>
      <button type="submit" disabled={busy}>{busy ? text.sending : text.submit}</button>
      {status ? <p role={status === 'error' ? 'alert' : 'status'}>{text[status]}</p> : null}
    </form>
  );
}
