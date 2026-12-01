'use client';

import { useEffect, useRef, useState, type ReactElement } from 'react';
import Link from 'next/link';
import type { CartAddRequest } from '@vaarg/shared';
import { useOptionalCart } from './CartProvider';
import { useCommerceI18n } from './useCommerceI18n';

export function AddToCart({
  input,
  disabled = false,
}: {
  input: CartAddRequest | null;
  disabled?: boolean;
}): ReactElement {
  const { t, statusText } = useCommerceI18n();
  const cart = useOptionalCart();
  const [quantity, setQuantity] = useState(1);
  return (
    <div className="cart-add">
      <label>
        {t('cart.quantity')}{' '}
        <input
          aria-label={t('cart.quantity')}
          type="number"
          min={1}
          max={999}
          value={quantity}
          onChange={(e) => setQuantity(Number(e.target.value))}
        />
      </label>
      <button
        type="button"
        className="btn"
        disabled={
          disabled ||
          !cart ||
          cart.busy ||
          !input ||
          !Number.isInteger(quantity) ||
          quantity < 1 ||
          quantity > 999
        }
        onClick={() => input && void cart?.add({ ...input, quantity })}
      >
        {t('cart.add')}
      </button>
      {cart?.error ? <p role="alert">{t('cart.network')}</p> : null}
      {cart?.cart.status === 'READY' ? (
        <Link href="/cart">{t('cart.view')}</Link>
      ) : cart && !['EMPTY', 'NOT_CONFIGURED'].includes(cart.cart.status) ? (
        <p role="status">{statusText(cart.cart.status)}</p>
      ) : null}
    </div>
  );
}

export function CartContents({ layout = 'drawer' }: { layout?: 'drawer' | 'checkout' } = {}): ReactElement {
  const { t, formatMoney, statusText } = useCommerceI18n();
  const context = useOptionalCart();
  const [checkout, setCheckout] = useState<{
    url: string;
    version: number;
    preparedAt: number;
    identity: string;
  } | null>(null);
  const [checkoutStatus, setCheckoutStatus] = useState('');
  if (!context) return <p>{t('cart.unavailable')}</p>;
  const { cart, busy } = context;
  const checkoutCurrent =
    checkout &&
    cart.status === 'READY' &&
    checkout.identity === context.identity &&
    checkout.version === cart.version &&
    Date.now() - checkout.preparedAt < 240000;
  return (
    <section className={`cart-contents cart-contents--${layout}`} aria-label={t('cart.title')} aria-busy={busy}>
      {context.error ? <p role="alert">{t('cart.network')}</p> : null}
      {context.canRetry ? (
        <button disabled={busy} onClick={() => void context.retry()}>
          {t('cart.retry')}
        </button>
      ) : null}
      <button
        disabled={busy}
        onClick={() => {
          setCheckout(null);
          void context.refresh();
        }}
      >
        {t('cart.refresh')}
      </button>
      {cart.status === 'UNKNOWN' ? (
        <>
          <p role="alert">{t('cart.unknown')}</p>
          <button disabled={busy} onClick={() => void context.recoverCreation()}>
            {t('cart.recoverCreation')}
          </button>
        </>
      ) : null}
      {cart.status === 'EMPTY' || (cart.status === 'READY' && !cart.lines.length) ? (
        <p>{t('cart.empty')}</p>
      ) : null}
      {cart.status !== 'READY' && cart.status !== 'EMPTY' ? (
        <p role="status">{statusText(cart.status)}</p>
      ) : null}
      {cart.status === 'READY' ? (
        <div className={layout === 'checkout' ? 'grid grid-cols-12 gap-gutter-xl items-start' : 'flex flex-col gap-4'}>
          <div className={layout === 'checkout' ? 'col-span-12 lg:col-span-7 flex flex-col gap-4' : ''}>
          <ul className="flex flex-col gap-4 list-none p-0 m-0">
            {cart.lines.map((line) => (
              <li key={line.lineRef} className="rounded-xl bg-light-surface-container-low border border-light-outline-variant p-4 flex flex-col gap-3">
                <Link className="font-headline text-title-lg text-espresso"
                  href={`/products/${line.handle}?variant=${encodeURIComponent(line.variantId)}`}
                >
                  {line.title} — {line.variantTitle}
                </Link>
                <p>
                  {formatMoney(line.unitPrice)} × {line.quantity} = {formatMoney(line.total)}
                </p>
                {line.configuration ? (
                  <p>
                    {line.configuration.valid
                      ? `${line.configuration.title} · ${t('config.processing', { min: line.configuration.processingDays.minimum, max: line.configuration.processingDays.maximum })}`
                      : t('config.invalid')}
                  </p>
                ) : null}
                {!line.available ? <p role="alert">{t('cart.stock')}</p> : null}
                <label>
                  {t('cart.quantity')}{' '}
                  <select
                    aria-label={`${t('cart.quantity')}: ${line.title}`}
                    disabled={
                      busy ||
                      Boolean(
                        line.configuration &&
                        (!line.configuration.valid || line.configuration.role !== 'base'),
                      )
                    }
                    value={line.quantity}
                    onChange={(e) => {
                      setCheckout(null);
                      void context.change({
                        action: 'UPDATE',
                        lineRef: line.lineRef,
                        quantity: Number(e.target.value),
                        expectedVersion: cart.version,
                        expectedPrice: line.unitPrice,
                      });
                    }}
                  >
                    {[...new Set([...Array.from({ length: 20 }, (_, i) => i + 1), line.quantity])]
                      .sort((a, b) => a - b)
                      .map((q) => (
                        <option key={q}>{q}</option>
                      ))}
                  </select>
                </label>
                <button
                  disabled={busy}
                  onClick={() => {
                    setCheckout(null);
                    void context.change({
                      action: 'REMOVE',
                      lineRef: line.lineRef,
                      expectedVersion: cart.version,
                    });
                  }}
                >
                  {line.configuration ? t('config.remove') : t('cart.remove')}
                </button>
              </li>
            ))}
          </ul>
          </div>
          <div className={layout === 'checkout' ? 'col-span-12 lg:col-span-5 rounded-xl bg-light-surface-container-low border border-light-outline-variant p-gutter-xl flex flex-col gap-4' : 'flex flex-col gap-4'}>
          <p>
            {t('cart.subtotal')}: {formatMoney(cart.subtotal)}
          </p>
          <p>
            {t('cart.total')}: {formatMoney(cart.total)}
          </p>
          {cart.warnings.map((w) => (
            <p role="alert" key={w}>
              {w === 'STOCK_CHANGED'
                ? t('cart.stock')
                : w === 'PRICE_CHANGED'
                  ? t('cart.price')
                  : t('cart.warning')}
            </p>
          ))}
          <p>{t('cart.checkoutNote')}</p>
          <button
            disabled={busy || !cart.lines.length}
            onClick={() => {
              setCheckout(null);
              void context.change({ action: 'CLEAR', expectedVersion: cart.version });
            }}
          >
            {t('cart.clear')}
          </button>
          <button
            disabled={busy || !cart.lines.length}
            onClick={() => {
              setCheckout(null);
              void context.checkout().then((result) => {
                if (result?.status === 'PREPARED') {
                  setCheckout({
                    url: result.checkoutUrl,
                    version: result.version,
                    preparedAt: Date.now(),
                    identity: context.identity,
                  });
                  setCheckoutStatus('');
                } else setCheckoutStatus(result ? statusText(result.status) : t('cart.network'));
              });
            }}
          >
            {t('cart.prepareCheckout')}
          </button>
          {checkoutStatus ? <p role="status">{checkoutStatus}</p> : null}
          {checkoutCurrent ? (
            <a
              href={checkout.url}
              rel="noreferrer"
              onClick={(e) => {
                if (Date.now() - checkout.preparedAt >= 240000) {
                  e.preventDefault();
                  setCheckout(null);
                }
              }}
            >
              {t('cart.continueCheckout')}
            </a>
          ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function CartTrigger(): ReactElement | null {
  const { t } = useCommerceI18n();
  const context = useOptionalCart();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
      trigger.current?.focus();
    };
  }, [open]);
  if (!context) return null;
  const count =
    context.cart.status === 'READY'
      ? context.cart.lines.reduce((sum, line) => sum + line.quantity, 0)
      : 0;
  return (
    <>
      <button ref={trigger} aria-haspopup="dialog" aria-label={`${t('cart.title')} (${count})`} onClick={() => setOpen(true)}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M4 8h16l-1 12H5L4 8Z" /><path d="M8 9V7a4 4 0 0 1 8 0v2" /></svg>
        <span className="header-action__label">{t('cart.title')}</span><span>({count})</span>
      </button>
      {open ? (
        <dialog
          className="atelier-cart-drawer"
          ref={dialog}
          aria-label={t('cart.title')}
          onCancel={() => setOpen(false)}
          onClose={() => setOpen(false)}
        >
          <div className="w-full bg-ivory text-espresso h-full flex flex-col">
            <div className="p-6 border-b border-light-outline-variant flex items-center justify-between">
              <h2 className="font-display text-headline-lg font-semibold text-espresso">{t('cart.title')}</h2>
              <button type="button" aria-label={t('cart.close')} className="w-10 h-10 rounded-full bg-light-surface-container-low border border-light-outline-variant text-espresso flex items-center justify-center" onClick={() => { dialog.current?.close(); setOpen(false); }}>×</button>
            </div>
            <div className="flex-1 overflow-y-auto p-6 flex flex-col gap-4"><CartContents /></div>
            <div className="p-6 border-t border-light-outline-variant bg-light-surface-container-low"><Link href="/cart" onClick={() => setOpen(false)}>{t('cart.view')}</Link></div>
          </div>
        </dialog>
      ) : null}
    </>
  );
}

/** Adaptive content can show a verified revision, never own or replace cart state. */
export function CartSurfaceSummary({ revision }: { revision: number }): ReactElement {
  const { t, formatMoney } = useCommerceI18n();
  const context = useOptionalCart();
  const cart = context?.cart;
  return (
    <section>
      <h3>{t('cart.title')}</h3>
      {cart?.status === 'READY' && cart.version === revision ? (
        <p>
          {cart.lines.reduce((sum, line) => sum + line.quantity, 0)} · {formatMoney(cart.total)}
        </p>
      ) : (
        <p>{t('cart.refresh')}</p>
      )}
      <Link href="/cart">{t('cart.view')}</Link>
    </section>
  );
}
