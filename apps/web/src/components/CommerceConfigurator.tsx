'use client';
import { useEffect, useId, useRef, useState } from 'react';
import {
  configurationOptionsSchema,
  configurationRequestSchema,
  type ConfigurationRequest,
} from '@vaarg/shared';
import { useOptionalCart } from './CartProvider';
import { useCommerceI18n } from './useCommerceI18n';

type Options = ReturnType<typeof configurationOptionsSchema.parse>;
type Rule = Options['rules'][number];
type Surface = { surfaceId: string; componentId: string };
/** Conventional and A2UI use the same verified lookup and explicit review form.
 * A2UI confirmations dispatch the controlled UI action, never a model tool. */
export function CommerceConfigurator({
  productId,
  variantId,
  kind,
  surface,
}: {
  productId: string;
  variantId?: string | undefined;
  kind?: Rule['kind'] | undefined;
  surface?: Surface | undefined;
}) {
  const cart = useOptionalCart();
  const { t } = useCommerceI18n();
  const binding = `${cart?.identity}:${productId}:${variantId}:${kind}`;
  const current = useRef(binding);
  current.current = binding;
  const abort = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const [state, setState] = useState<{ binding: string; options: Options } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    abort.current?.abort();
    locked.current = false;
    setBusy(false);
    setError(false);
    setState(null);
    return () => abort.current?.abort();
  }, [binding]);
  async function load() {
    if (!cart || !variantId || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError(false);
    const controller = new AbortController();
    abort.current = controller;
    try {
      const response = await fetch('/api/cart/configuration-options', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify({ productId, variantId }),
      });
      if (!response.ok) throw new Error('unavailable');
      const options = configurationOptionsSchema.parse(await response.json());
      if (!controller.signal.aborted && current.current === binding) setState({ binding, options });
    } catch {
      if (!controller.signal.aborted && current.current === binding) setError(true);
    } finally {
      if (abort.current === controller) {
        locked.current = false;
        setBusy(false);
      }
    }
  }
  const options = state?.binding === binding ? state.options : null;
  const rules = options?.rules.filter((r) => !kind || r.kind === kind) ?? [];
  return (
    <section className="atelier-configurator" aria-label={kind ? t(`config.${kind}`) : t('config.title')}>
      <h3>{kind ? t(`config.${kind}`) : t('config.title')}</h3>
      <button
        type="button"
        disabled={!cart || !variantId || busy || cart.busy}
        onClick={() => void load()}
      >
        {t('config.load')}
      </button>
      {error ? <p role="alert">{t('cart.network')}</p> : null}
      {options && !rules.length ? <p role="status">{t('config.unavailable')}</p> : null}
      {cart?.cart.status === 'EMPTY' ? (
        <button type="button" disabled={cart.busy} onClick={() => void cart.initialize()}>
          {t('config.initialize')}
        </button>
      ) : null}
      {options?.base && cart
        ? rules.map((rule) => (
            <RuleForm
              key={`${binding}:${rule.definition}:${JSON.stringify(rule.slots)}:${options.base!.price.amount}`}
              rule={rule}
              base={options.base!}
              {...(surface ? { surface } : {})}
            />
          ))
        : null}
    </section>
  );
}
function RuleForm({
  rule,
  base,
  surface,
}: {
  rule: Rule;
  base: NonNullable<Options['base']>;
  surface?: Surface;
}) {
  const cart = useOptionalCart()!;
  const { t, formatMoney } = useCommerceI18n();
  const slotPrefix = useId();
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [text, setText] = useState('');
  const [font, setFont] = useState('');
  const [position, setPosition] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [review, setReview] = useState<ConfigurationRequest | null>(null);
  const currentVersion = cart.cart.status === 'READY' ? cart.cart.version : -1;
  const expired = Date.parse(rule.verification.expiresAt) <= Date.now();
  const engraving = rule.engraving;
  const validText =
    !engraving ||
    ([...text].length >= engraving.minimumLength &&
      [...text].length <= engraving.maximumLength &&
      [...text].every((c) => engraving.allowedCharacters.includes(c)) &&
      (!engraving.fontRequired || Boolean(font)) &&
      (!engraving.positionRequired || Boolean(position)));
  const valid =
    currentVersion >= 0 &&
    !expired &&
    validText &&
    Number.isInteger(quantity) &&
    quantity >= 1 &&
    quantity <= 99 &&
    Object.values(selection).some(Boolean) &&
    rule.slots.every((s) => !s.required || Boolean(selection[s.id]));
  function reset(action: () => void) {
    action();
    setReview(null);
  }
  return (
    <fieldset disabled={cart.busy}>
      <legend>{rule.title}</legend>
      <p>{t('config.independent')}</p>
      <p>
        {t('config.processing', {
          min: rule.processingDays.minimum,
          max: rule.processingDays.maximum,
        })}
      </p>
      <p>
        {t('cart.expires')}: {rule.verification.expiresAt} · {rule.id}/{rule.revision}
      </p>
      <p>{t('config.basePrice')}: {formatMoney(base.price)}</p>
      <label>
        {t('cart.quantity')}
        <input
          type="number"
          min={1}
          max={99}
          value={quantity}
          onChange={(e) => reset(() => setQuantity(Number(e.target.value)))}
        />
      </label>
      {rule.kind === 'BUNDLE' ? (
        <div className="atelier-composer">
          <div className="atelier-composer__header">
            <span>{t('config.BUNDLE')}</span>
            <strong>{rule.title}</strong>
            <span>{t('config.basePrice')} · {formatMoney(base.price)}</span>
          </div>
          <div className="atelier-composer__slots">
            {rule.slots.map((slot) => (
              <fieldset className="atelier-composer__slot" key={slot.id}>
                <legend>{slot.label} · {slot.required ? t('config.required') : t('config.optional')}</legend>
                {!slot.required ? <label className="atelier-composer__choice">
                  <input type="radio" name={`${slotPrefix}-${slot.id}`} value="" checked={!selection[slot.id]} onChange={() => reset(() => setSelection({ ...selection, [slot.id]: '' }))} />
                  <span>{t('config.none')}</span>
                </label> : null}
                {slot.choices.map((choice) => <label className="atelier-composer__choice" key={choice.variantId}>
                  <input type="radio" name={`${slotPrefix}-${slot.id}`} value={choice.variantId} checked={selection[slot.id] === choice.variantId} onChange={() => reset(() => setSelection({ ...selection, [slot.id]: choice.variantId }))} />
                  <span>{choice.label}</span>
                  <span>{choice.units} × {formatMoney(choice.price)}</span>
                </label>)}
              </fieldset>
            ))}
          </div>
        </div>
      ) : rule.slots.map((slot) => (
        <label key={slot.id}>
          {slot.label} ({slot.required ? t('config.required') : t('config.optional')})
          <select
            value={selection[slot.id] ?? ''}
            onChange={(e) => reset(() => setSelection({ ...selection, [slot.id]: e.target.value }))}
          >
            <option value="">{t('config.choose')}</option>
            {slot.choices.map((choice) => (
              <option key={choice.variantId} value={choice.variantId}>
                {choice.label} · {choice.units} × {formatMoney(choice.price)}
              </option>
            ))}
          </select>
        </label>
      ))}
      {engraving ? (
        <>
          <div className="atelier-engraving-preview" aria-label={t('config.ENGRAVING')}>
            <span>{t('config.ENGRAVING')}</span>
            <strong>{text || t('config.text')}</strong>
            {font || position ? <small>{[font, position].filter(Boolean).join(' · ')}</small> : null}
          </div>
          <p>
            {t('config.characters', {
              characters: engraving.allowedCharacters,
              min: engraving.minimumLength,
              max: engraving.maximumLength,
            })}
          </p>
          <label>
            {t('config.text')}
            <input
              value={text}
              maxLength={engraving.maximumLength * 2}
              onChange={(e) => reset(() => setText(e.target.value))}
            />
          </label>
          {engraving.fonts.length ? (
            <label>
              {t('config.font')}
              <select value={font} onChange={(e) => reset(() => setFont(e.target.value))}>
                <option value="">{t('config.choose')}</option>
                {engraving.fonts.map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </select>
            </label>
          ) : null}
          {engraving.positions.length ? (
            <label>
              {t('config.position')}
              <select value={position} onChange={(e) => reset(() => setPosition(e.target.value))}>
                <option value="">{t('config.choose')}</option>
                {engraving.positions.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
          ) : null}
        </>
      ) : null}
      <button
        type="button"
        disabled={!valid}
        onClick={() =>
          setReview(
            configurationRequestSchema.parse({
              ruleId: rule.id,
              revision: rule.revision,
              definition: rule.definition,
              expectedVersion: currentVersion,
              base: {
                productId: base.productId,
                variantId: base.variantId,
                quantity,
                expectedPrice: base.price,
              },
              selections: Object.entries(selection)
                .filter(([, v]) => v)
                .map(([slotId, variantId]) => ({ slotId, variantId })),
              ...(engraving
                ? {
                    engraving: {
                      text,
                      ...(font ? { font } : {}),
                      ...(position ? { position } : {}),
                    },
                  }
                : {}),
            }),
          )
        }
      >
        {t('config.review')}
      </button>
      {review ? (
        <div>
          <p>
            {quantity} × {formatMoney(base.price)}
            {engraving ? ` · ${text} · ${font} · ${position}` : ''}
          </p>
          <ul>
            {rule.slots.flatMap((s) =>
              s.choices
                .filter((c) => selection[s.id] === c.variantId)
                .map((c) => (
                  <li key={s.id}>
                    {s.label}: {c.label} · {quantity * c.units} × {formatMoney(c.price)}
                  </li>
                )),
            )}
          </ul>
          {currentVersion !== review.expectedVersion || expired ? (
            <p role="alert">{t('config.stale')}</p>
          ) : null}
          <button
            type="button"
            disabled={!valid || review.expectedVersion !== currentVersion}
            onClick={() => {
              void cart.configure(review, surface);
              setReview(null);
            }}
          >
            {t('config.confirm')}
          </button>
        </div>
      ) : null}
      {cart.error ? <p role="alert">{t('cart.network')}</p> : null}
      {cart.cart.status !== 'READY' && cart.cart.status !== 'EMPTY' ? (
        <p role="status">{t('config.stale')}</p>
      ) : null}
    </fieldset>
  );
}
export function EngravingConfigurator(
  props: Omit<Parameters<typeof CommerceConfigurator>[0], 'kind'>,
) {
  return <CommerceConfigurator {...props} kind="ENGRAVING" />;
}
export function BundleBuilder(props: Omit<Parameters<typeof CommerceConfigurator>[0], 'kind'>) {
  return <CommerceConfigurator {...props} kind="BUNDLE" />;
}
export function CompatibleAccessories(
  props: Omit<Parameters<typeof CommerceConfigurator>[0], 'kind'>,
) {
  return <CommerceConfigurator {...props} kind="ACCESSORY" />;
}
