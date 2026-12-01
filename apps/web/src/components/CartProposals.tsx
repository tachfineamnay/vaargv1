'use client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cartProposalViewSchema, cartViewSchema, checkoutResultSchema, type CartView } from '@vaarg/shared';
import { useOptionalCart } from './CartProvider';
import { useCommerceI18n } from './useCommerceI18n';

type Proposal = ReturnType<typeof cartProposalViewSchema.parse>;
const proposalCopy = {
  en: { ADD: 'Add a piece', CHANGE: 'Update your cart', CONFIGURE: 'Personalize a piece', CHECKOUT: 'Review checkout', ENGRAVING: 'Engraving', BUNDLE: 'Compose a set', product: 'Product reference', variant: 'Variant reference', price: 'Unit price', total: 'Total', action: 'Change', UPDATE: 'Update quantity', REMOVE: 'Remove item', CLEAR: 'Clear cart', selection: 'Selection', reference: 'Reference', empty: 'No proposals are available.' },
  fr: { ADD: 'Ajouter une pièce', CHANGE: 'Modifier votre panier', CONFIGURE: 'Personnaliser une pièce', CHECKOUT: 'Vérifier le paiement', ENGRAVING: 'Gravure', BUNDLE: 'Composer un coffret', product: 'Référence du produit', variant: 'Référence de la variante', price: 'Prix unitaire', total: 'Total', action: 'Modification', UPDATE: 'Modifier la quantité', REMOVE: 'Retirer la pièce', CLEAR: 'Vider le panier', selection: 'Sélection', reference: 'Référence', empty: 'Aucune proposition disponible.' },
  de: { ADD: 'Ein Stück hinzufügen', CHANGE: 'Warenkorb ändern', CONFIGURE: 'Ein Stück personalisieren', CHECKOUT: 'Bestellung prüfen', ENGRAVING: 'Gravur', BUNDLE: 'Set zusammenstellen', product: 'Produktreferenz', variant: 'Variantenreferenz', price: 'Stückpreis', total: 'Gesamt', action: 'Änderung', UPDATE: 'Menge ändern', REMOVE: 'Artikel entfernen', CLEAR: 'Warenkorb leeren', selection: 'Auswahl', reference: 'Referenz', empty: 'Keine Vorschläge verfügbar.' },
};

function ProposalTerms({ proposal, cart }: { proposal: Proposal; cart: CartView | undefined }) {
  const { locale, t, formatMoney } = useCommerceI18n();
  const copy = proposalCopy[locale];
  const command = proposal.payload.command;
  const rows: { label: string; value: ReactNode }[] = [];
  const add = (label: string, value: ReactNode) => rows.push({ label, value });

  if (command.type === 'ADD') {
    add(copy.product, command.input.productId);
    add(copy.variant, command.input.variantId);
    add(t('cart.quantity'), command.input.quantity);
    add(copy.price, formatMoney(command.input.expectedPrice));
  } else if (command.type === 'CHANGE') {
    add(copy.action, copy[command.input.action]);
    if (command.input.action !== 'CLEAR') {
      const lineRef = command.input.lineRef;
      const line = cart?.status === 'READY' ? cart.lines.find((item) => item.lineRef === lineRef) : undefined;
      add(copy.reference, line ? `${line.title} · ${line.variantTitle}` : lineRef);
      if (command.input.action === 'UPDATE') {
        add(t('cart.quantity'), command.input.quantity);
        add(copy.price, formatMoney(command.input.expectedPrice));
      }
    }
  } else if (command.type === 'CHECKOUT') {
    add(copy.total, formatMoney(command.input.expectedTotal));
  } else if (command.type === 'CONFIGURE') {
    add(copy.product, command.input.base.productId);
    add(copy.variant, command.input.base.variantId);
    add(t('cart.quantity'), command.input.base.quantity);
    add(copy.price, formatMoney(command.input.base.expectedPrice));
    for (const selection of command.input.selections) add(`${copy.selection} · ${selection.slotId}`, selection.variantId);
    if (command.input.engraving) {
      add(t('config.text'), command.input.engraving.text);
      if (command.input.engraving.font) add(t('config.font'), command.input.engraving.font);
      if (command.input.engraving.position) add(t('config.position'), command.input.engraving.position);
    }
    add(copy.reference, `${command.input.ruleId} · ${command.input.revision} · ${command.input.definition}`);
  } else if (command.type === 'ENGRAVING') {
    add(copy.product, command.productId);
    add(copy.variant, command.variantId);
    add(t('config.text'), command.text);
  } else {
    for (const variant of command.variantIds) add(copy.variant, variant);
  }

  return <dl className="cart-proposal__terms">{rows.map((row, index) => <div key={`${row.label}-${index}`}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>;
}

/** Server-persisted proposals only; rendering a proposal never executes it. */
export function CartProposals() {
  const { t, locale, formatMoney, statusText } = useCommerceI18n();
  const cart = useOptionalCart();
  const identity = cart?.identity ?? '';
  const owner = useRef(identity);
  owner.current = identity;
  const abort = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const [state, setState] = useState<{ identity: string; proposals: Proposal[]; loaded: boolean }>({
    identity: '',
    proposals: [],
    loaded: false,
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
    setState({ identity, proposals: [], loaded: false });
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
        setState({ identity, proposals, loaded: true });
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
    <section className="cart-proposals" aria-label={t('cart.proposals')}>
      <h2>{t('cart.proposals')}</h2>
      <button disabled={busy || !identity} onClick={() => void load()}>
        {t('cart.loadProposals')}
      </button>
      {state.identity === identity
        ? state.proposals.map((proposal) => (
            <article key={proposal.proposalId} className="rounded-xl border border-champagne/50 bg-ivory p-4 flex flex-col gap-3">
              <h3>{proposalCopy[locale][proposal.payload.command.type]}</h3>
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
              <ProposalTerms proposal={proposal} cart={cart?.cart} />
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
      {state.identity === identity && state.loaded && state.proposals.length === 0 && !busy ? <p>{proposalCopy[locale].empty}</p> : null}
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
