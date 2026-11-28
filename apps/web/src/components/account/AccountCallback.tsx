'use client';

import { useEffect, useRef, useState, type ReactElement } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useSession } from '../SessionProvider';
import { useCommerceI18n } from '../useCommerceI18n';
import { cancelExperience } from '../../lib/experience-client';
import { completeAccountLogin, safeReturnPath } from '../../lib/account-client';

/**
 * OAuth redirect target. Shopify returns `code` + `state` in the query; they
 * are read once, removed from the address bar/history immediately, and
 * relayed to the BFF exactly once (React StrictMode double effects, reloads
 * and back/forward cannot resubmit: in-memory guard + per-state
 * sessionStorage marker + stripped URL). The code is never logged, stored or
 * rendered. On success the API has already rotated the HttpOnly session
 * cookie; the Session provider is then refreshed, which rebinds the Cart and
 * Experience providers to the new verified session.
 */
export type CallbackPhase = 'working' | 'success' | 'failed' | 'denied' | 'missing';

const CONSUMED_KEY = 'vaarg.account.callback.consumed';

export function AccountCallback(): ReactElement {
  const { t } = useCommerceI18n();
  const session = useSession();
  const router = useRouter();
  const [phase, setPhase] = useState<CallbackPhase>('working');
  const started = useRef(false);
  const refreshRef = useRef(session.refresh);
  refreshRef.current = session.refresh;

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const state = params.get('state');
    const providerError = params.get('error');
    // Strip provider parameters before any network activity.
    window.history.replaceState(window.history.state, '', window.location.pathname);
    if (providerError) {
      setPhase('denied');
      return;
    }
    if (!code || !state) {
      setPhase('missing');
      return;
    }
    let consumed: string | null = null;
    try {
      consumed = window.sessionStorage.getItem(CONSUMED_KEY);
      window.sessionStorage.setItem(CONSUMED_KEY, state);
    } catch {
      // Storage unavailable: the in-memory guard + single-use server state still apply.
    }
    if (consumed === state) {
      setPhase('missing');
      return;
    }
    // Abort in-flight experience requests bound to the pre-login session.
    cancelExperience();
    void (async () => {
      const result = await completeAccountLogin(code, state);
      if (!result.ok) {
        setPhase('failed');
        await refreshRef.current();
        return;
      }
      setPhase('success');
      await refreshRef.current();
      router.replace(safeReturnPath(result.data.returnPath));
    })();
  }, [router]);

  return (
    <section className="prefs__card" data-testid="account-callback" data-phase={phase} aria-live="polite">
      {phase === 'working' ? <p className="state__detail">{t('callback.title')}</p> : null}
      {phase === 'success' ? <p className="state__detail">{t('callback.success')}</p> : null}
      {phase === 'denied' ? <p className="prefs__note">{t('callback.denied')}</p> : null}
      {phase === 'failed' ? <p className="state__detail" role="alert">{t('callback.failed')}</p> : null}
      {phase === 'missing' ? <p className="prefs__note">{t('callback.missing')}</p> : null}
      {phase === 'failed' || phase === 'denied' || phase === 'missing' ? (
        <div className="prefs__actions">
          <Link className="btn" href="/account">{t('account.back')}</Link>
        </div>
      ) : null}
    </section>
  );
}
