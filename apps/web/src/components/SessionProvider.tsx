'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { usePathname } from 'next/navigation';
import { bindExperienceSession, cancelExperience } from '../lib/experience-client';
import type { SessionEnvelope } from '@vaarg/shared';
import type { StorefrontError } from '../lib/errors';
import { bootstrapSession, getSession, revokeSession, rotateSession } from '../lib/session-client';
import { DEFAULT_LOCALE, resolveLocale, type Locale } from '../lib/i18n';

/**
 * Visitor session lifecycle (FL04): bootstrap on first load, current-session
 * retrieval, expiry handling with automatic recovery, rotate and revoke.
 * Only non-sensitive session metadata is held in React state — the session
 * token itself lives in the HttpOnly cookie and never reaches JavaScript.
 */
export type SessionView = 'loading' | 'active' | 'anonymous' | 'expired' | 'error';

export interface SessionState {
  view: SessionView;
  session: SessionEnvelope['session'] | null;
  tenant: SessionEnvelope['tenant'] | null;
  error: StorefrontError | null;
}

export interface SessionContextValue extends SessionState {
  bootstrap(fromExpired?: boolean): Promise<void>;
  refresh(): Promise<void>;
  rotate(): Promise<void>;
  revoke(): Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

function sessionExpired(envelope: SessionEnvelope): boolean {
  const expiresAt = Date.parse(envelope.session.expiresAt);
  return !Number.isFinite(expiresAt) || expiresAt <= Date.now();
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}

/** Null-tolerant accessor for optional integrations (e.g. adaptive boundary). */
export function useOptionalSession(): SessionContextValue | null {
  return useContext(SessionContext);
}

export function SessionProvider({ children, fallbackLocale = DEFAULT_LOCALE }: { children: ReactNode; fallbackLocale?: Locale }): ReactElement {
  const [state, setState] = useState<SessionState>({ view: 'loading', session: null, tenant: null, error: null });
  const pathname = usePathname();
  useEffect(() => { cancelExperience(false, true); }, [pathname]);
  useEffect(() => {
    document.documentElement.lang = state.tenant?.language ? resolveLocale(state.tenant.language) : fallbackLocale;
  }, [fallbackLocale, state.tenant?.language]);
  const startedRef = useRef(false);
  const lifecycleRef = useRef(0);

  const applyEnvelope = useCallback((envelope: SessionEnvelope) => {
    if (sessionExpired(envelope)) {
      bindExperienceSession(null);
      setState({ view: 'expired', session: null, tenant: envelope.tenant, error: null });
      return;
    }
    bindExperienceSession(envelope.session.sessionId);
    setState({ view: 'active', session: envelope.session, tenant: envelope.tenant, error: null });
  }, []);

  const bootstrap = useCallback(
    async (fromExpired = false) => {
      const lifecycle = ++lifecycleRef.current;
      const result = await bootstrapSession();
      if (lifecycle !== lifecycleRef.current) return;
      if (result.ok) {
        applyEnvelope(result.data);
        return;
      }
      setState((current) => ({
        ...current,
        view: fromExpired && current.view === 'expired' ? 'expired' : 'error',
        error: result.error,
      }));
    },
    [applyEnvelope],
  );

  const refresh = useCallback(async () => {
    const lifecycle = ++lifecycleRef.current;
    const result = await getSession();
    if (lifecycle !== lifecycleRef.current) return;
    if (result.ok) {
      if (sessionExpired(result.data)) {
        applyEnvelope(result.data);
        await bootstrap(true);
        return;
      }
      applyEnvelope(result.data);
      return;
    }
    if (result.error.kind === 'unauthorized') {
      await bootstrap();
      return;
    }
    bindExperienceSession(null);
    setState({ view: 'error', session: null, tenant: null, error: result.error });
  }, [applyEnvelope, bootstrap]);

  const rotate = useCallback(async () => {
    const lifecycle = ++lifecycleRef.current;
    bindExperienceSession(null);
    const result = await rotateSession();
    if (lifecycle !== lifecycleRef.current) return;
    if (result.ok) {
      if (sessionExpired(result.data)) {
        applyEnvelope(result.data);
        await bootstrap(true);
        return;
      }
      applyEnvelope(result.data);
      return;
    }
    if (result.error.kind === 'unauthorized') {
      await bootstrap();
      return;
    }
    setState((current) => ({ ...current, error: result.error }));
  }, [applyEnvelope, bootstrap]);

  const revoke = useCallback(async () => {
    const lifecycle = ++lifecycleRef.current;
    bindExperienceSession(null);
    const result = await revokeSession();
    if (lifecycle !== lifecycleRef.current) return;
    if (result.ok || result.error.kind === 'unauthorized') {
      setState({ view: 'anonymous', session: null, tenant: null, error: null });
      return;
    }
    setState((current) => ({ ...current, error: result.error }));
  }, []);

  // Bootstrap once on mount (GET current → POST when anonymous).
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void refresh();
  }, [refresh]);

  // Expiration handling: flip to `expired` at expiresAt and attempt recovery.
  useEffect(() => {
    const session = state.session;
    if (state.view !== 'active' || !session) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      const remaining = Date.parse(session.expiresAt) - Date.now();
      if (remaining <= 0) {
        if (cancelled) return;
        bindExperienceSession(null);
        setState((current) => (current.view === 'active' ? { ...current, view: 'expired' } : current));
        void bootstrap(true);
        return;
      }
      timer = setTimeout(schedule, Math.min(remaining, 2_000_000_000));
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [state.view, state.session, bootstrap]);

  const value: SessionContextValue = { ...state, bootstrap, refresh, rotate, revoke };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
