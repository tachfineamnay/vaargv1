'use client';
import { useEffect, useRef, useState } from 'react';
import { cartProposalViewSchema, cartViewSchema, checkoutResultSchema } from '@vaarg/shared';
import { useSession } from './SessionProvider';
import { useOptionalCart } from './CartProvider';
import { t } from '../lib/i18n';

type Proposal = ReturnType<typeof cartProposalViewSchema.parse>;
/** Server-persisted proposals only; rendering a proposal never executes it. */
export function CartProposals() {
  const session = useSession();
  const cart = useOptionalCart();
  const identity =
    session.view === 'active' ? `${session.tenant?.storeId}:${session.session?.sessionId}` : '';
  const owner = useRef(identity);
  owner.current = identity;
  const abort = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const [state, setState] = useState<{ identity: string; proposals: Proposal[] }>({
    identity: '',
    proposals: [],
  });
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [checkout, setCheckout] = useState<{
    url: string;
    identity: string;
    version: number;
    expires: number;
  } | null>(null);
  useEffect(() => {
    abort.current?.abort();
    locked.current = false;
    setBusy(false);
    setStatus('');
    setCheckout(null);
    setState({ identity, proposals: [] });
    return () => abort.current?.abort();
  }, [identity]);
  async function load() {
    if (!identity || locked.current) return;
    locked.current = true;
    setBusy(true);
    const controller = new AbortController();
    abort.current = controller;
    try {
      const response = await fetch('/api/cart/proposals', {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('failed');
      const raw = (await response.json()) as { proposals: unknown[] };
      const proposals = raw.proposals.map((p) => cartProposalViewSchema.parse(p));
      if (owner.current === identity && !controller.signal.aborted)
        setState({ identity, proposals });
    } catch {
      if (owner.current === identity && !controller.signal.aborted) setStatus(t('cart.network'));
    } finally {
      if (abort.current === controller) {
        locked.current = false;
        setBusy(false);
      }
    }
  }
  async function confirm(proposal: Proposal) {
    if (locked.current || !identity || state.identity !== identity) return;
    locked.current = true;
    setBusy(true);
    setCheckout(null);
    const controller = new AbortController();
    abort.current = controller;
    try {
      const response = await fetch('/api/cart/confirm-proposal', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `proposal:${proposal.proposalId}`,
        },
        body: JSON.stringify({
          proposalId: proposal.proposalId,
          confirmed: true,
          payload: proposal.payload,
        }),
      });
      if (!response.ok) throw new Error('failed');
      const raw: unknown = await response.json();
      if (owner.current !== identity || controller.signal.aborted) return;
      const prepared = checkoutResultSchema.safeParse(raw);
      if (prepared.success && prepared.data.status === 'PREPARED')
        setCheckout({
          url: prepared.data.checkoutUrl,
          identity,
          version: prepared.data.version,
          expires: Date.now() + 240000,
        });
      else setStatus(prepared.success ? prepared.data.status : cartViewSchema.parse(raw).status);
      await cart?.refresh();
    } catch {
      if (owner.current === identity && !controller.signal.aborted) setStatus(t('cart.network'));
    } finally {
      if (abort.current === controller) {
        locked.current = false;
        setBusy(false);
      }
    }
  }
  return (
    <section aria-label="Commercial proposals">
      <h2>Commercial proposals</h2>
      <button disabled={busy || !identity} onClick={() => void load()}>
        Load proposals
      </button>
      {state.identity === identity
        ? state.proposals.map((proposal) => (
            <article key={proposal.proposalId}>
              <h3>{proposal.payload.command.type}</h3>
              <pre>{JSON.stringify(proposal.payload.command, null, 2)}</pre>
              <p>
                Cart revision {proposal.payload.expectedVersion} · {proposal.payload.country} /{' '}
                {proposal.payload.currency} · Expires {proposal.expiresAt}
              </p>
              <button
                disabled={
                  busy ||
                  Date.parse(proposal.expiresAt) <= Date.now() ||
                  cart?.cart.status !== 'READY' ||
                  cart.cart.version !== proposal.payload.expectedVersion
                }
                onClick={() => void confirm(proposal)}
              >
                I confirm these exact commercial terms
              </button>
            </article>
          ))
        : null}
      <p role="status">{status}</p>
      {checkout &&
      checkout.identity === identity &&
      cart?.cart.status === 'READY' &&
      checkout.version === cart.cart.version &&
      checkout.expires > Date.now() ? (
        <a
          href={checkout.url}
          rel="noreferrer"
          onClick={(e) => {
            if (checkout.expires <= Date.now()) {
              e.preventDefault();
              setCheckout(null);
            }
          }}
        >
          {t('cart.continueCheckout')}
        </a>
      ) : null}
    </section>
  );
}
