'use client';
import { useEffect, useRef, useState } from 'react';
import { cartProposalViewSchema, cartViewSchema, checkoutResultSchema } from '@vaarg/shared';
import { useOptionalCart } from './CartProvider';
import { useCommerceI18n } from './useCommerceI18n';

type Proposal = ReturnType<typeof cartProposalViewSchema.parse>;
/** Server-persisted proposals only; rendering a proposal never executes it. */
export function CartProposals() {
  const { t, formatMoney, statusText } = useCommerceI18n();
  const cart = useOptionalCart();
  const identity = cart?.identity ?? '';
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
      else
        setStatus(
          statusText(prepared.success ? prepared.data.status : cartViewSchema.parse(raw).status),
        );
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
    <section aria-label={t('cart.proposals')}>
      <h2>{t('cart.proposals')}</h2>
      <button disabled={busy || !identity} onClick={() => void load()}>
        {t('cart.loadProposals')}
      </button>
      {state.identity === identity
        ? state.proposals.map((proposal) => (
            <article key={proposal.proposalId} className="rounded-xl border border-champagne/50 bg-ivory p-4 flex flex-col gap-3">
              <h3>{proposal.payload.command.type}</h3>
              {proposal.payload.configurationQuote ? (
                <div>
                  <h4>{proposal.payload.configurationQuote.title}</h4>
                  <p>{t('config.independent')}</p>
                  <p>
                    {t('config.processing', {
                      min: proposal.payload.configurationQuote.processingDays.minimum,
                      max: proposal.payload.configurationQuote.processingDays.maximum,
                    })}
                  </p>
                  <ul>
                    {proposal.payload.configurationQuote.parts.map((part, i) => (
                      <li key={i}>
                        {part.label}: {part.quantity} × {formatMoney(part.unitPrice)}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <pre>{JSON.stringify(proposal.payload.command, null, 2)}</pre>
              <p>
                {t('cart.revision')} {proposal.payload.expectedVersion} · {proposal.payload.country}{' '}
                / {proposal.payload.currency} · {t('cart.expires')} {proposal.expiresAt}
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
                {t('cart.confirm')}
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
