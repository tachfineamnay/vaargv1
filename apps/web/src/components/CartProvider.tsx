'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  cartViewSchema,
  checkoutResultSchema,
  type CartAddRequest,
  type CartChangeRequest,
  type CartView,
} from '@vaarg/shared';
import { useSession } from './SessionProvider';
import { cancelExperience } from '../lib/experience-client';

type Pending = { path: string; body: unknown; key: string; identity: string };
type CartContextValue = {
  identity: string;
  cart: CartView;
  busy: boolean;
  error: boolean;
  canRetry: boolean;
  refresh(): Promise<void>;
  retry(): Promise<void>;
  recoverCreation(): Promise<void>;
  add(input: CartAddRequest): Promise<void>;
  change(input: CartChangeRequest): Promise<void>;
  checkout(): Promise<ReturnType<typeof checkoutResultSchema.parse> | null>;
};
const CartContext = createContext<CartContextValue | null>(null);
export const useOptionalCart = () => useContext(CartContext);
export function CartProvider({ children }: { children: ReactNode }) {
  const session = useSession();
  const identity =
    session.view === 'active' ? `${session.tenant?.storeId}:${session.session?.sessionId}` : '';
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const controller = useRef<AbortController | null>(null);
  const pending = useRef<Pending | null>(null);
  const inFlight = useRef(false);
  const [state, setState] = useState<{ identity: string; cart: CartView }>({
    identity: '',
    cart: { status: 'EMPTY' },
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const cart: CartView = state.identity === identity && identity ? state.cart : { status: 'EMPTY' };
  const request = useCallback(
    async (path: string, body?: unknown, retry = false, checkout = false) => {
      if (!identity || inFlight.current || (pending.current && !retry && path !== 'refresh'))
        return null;
      const task = retry ? pending.current : { path, body, key: crypto.randomUUID(), identity };
      if (!task || task.identity !== identity) return null;
      inFlight.current = true;
      setBusy(true);
      setError(false);
      const abort = new AbortController();
      controller.current = abort;
      if (task.body !== undefined && !checkout && task.path !== 'refresh') pending.current = task;
      try {
        const response = await fetch(`/api/cart${task.path ? `/${task.path}` : ''}`, {
          method: task.body === undefined ? 'GET' : 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          signal: abort.signal,
          headers: { 'content-type': 'application/json', 'idempotency-key': task.key },
          ...(task.body === undefined ? {} : { body: JSON.stringify(task.body) }),
        });
        if (!response.ok) throw new Error('CART_REQUEST_FAILED');
        const data: unknown = await response.json();
        if (abort.signal.aborted || identityRef.current !== identity) return null;
        if (checkout) return checkoutResultSchema.parse(data);
        const next = cartViewSchema.parse(data);
        if (next.status !== 'UNKNOWN' && next.status !== 'STALE') {
          pending.current = null;
          setCanRetry(false);
        }
        setState({ identity, cart: next });
        if (next.status === 'READY') cancelExperience(false, true);
        return null;
      } catch {
        if (!abort.signal.aborted && identityRef.current === identity) {
          setError(true);
          setCanRetry(Boolean(pending.current));
        }
        return null;
      } finally {
        if (controller.current === abort) {
          inFlight.current = false;
          setBusy(false);
        }
      }
    },
    [identity],
  );
  useEffect(() => {
    controller.current?.abort();
    controller.current = null;
    inFlight.current = false;
    pending.current = null;
    setCanRetry(false);
    setBusy(false);
    setError(false);
    setState({ identity, cart: { status: 'EMPTY' } });
    if (identity) void request('');
    return () => {
      controller.current?.abort();
    };
  }, [identity, request]);
  const value: CartContextValue = {
    identity,
    cart,
    busy,
    error,
    canRetry,
    refresh: async () => {
      await request('refresh', {});
    },
    retry: async () => {
      await request('', undefined, true);
    },
    recoverCreation: async () => {
      pending.current = null;
      await request('recover-creation', {});
    },
    add: async (input) => {
      await request('lines', input);
    },
    change: async (input) => {
      await request('change', input);
    },
    checkout: async () =>
      cart.status === 'READY'
        ? request(
            'checkout',
            { expectedVersion: cart.version, expectedTotal: cart.total },
            false,
            true,
          )
        : null,
  };
  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}
