'use client';

import { useState, type ReactElement } from 'react';
import {
  SEGMENT_LIMITS,
  segmentDefinitionSchema,
  type MarketingAudienceSummary,
  type SegmentCondition,
  type SegmentDetail,
  type SegmentGroup,
  type SegmentPreviewResponse,
} from '@vaarg/shared';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime, type MessageKey } from '../../lib/i18n';
import {
  archiveSegment,
  createSegment,
  evaluateSegment,
  getAudience,
  getSegment,
  listSegments,
  newIdempotencyKey,
  previewSegment,
  reviseSegment,
  type MerchantCondition,
} from '../../lib/merchant-client';
import { MerchantNotice, useMerchant, useMerchantResource } from './MerchantShell';

/**
 * FL10 segment workspace. The editor only produces the typed AST from the
 * shared contract (no free-form expressions); the client validates locally
 * for feedback and the server re-validates and compiles to parameterized SQL.
 */
const FIELDS = [
  'last_order_within_days', 'last_order_older_than_days', 'order_count', 'net_amount', 'rfm_score', 'purchased_product',
  'purchased_product_type', 'purchased_collection', 'language', 'market_country', 'order_currency', 'lifecycle',
  'preference', 'purchase_intent', 'permission',
] as const;
type Field = (typeof FIELDS)[number];

const DEFAULTS: Record<Field, SegmentCondition> = {
  last_order_within_days: { field: 'last_order_within_days', value: 30 },
  last_order_older_than_days: { field: 'last_order_older_than_days', value: 180 },
  order_count: { field: 'order_count', cmp: 'gte', value: 2 },
  net_amount: { field: 'net_amount', cmp: 'gte', value: '100', currency: 'EUR' },
  rfm_score: { field: 'rfm_score', dimension: 'R', cmp: 'gte', value: 4, currency: 'EUR' },
  purchased_product: { field: 'purchased_product', productGid: 'gid://shopify/Product/1' },
  purchased_product_type: { field: 'purchased_product_type', value: 'Shirt' },
  purchased_collection: { field: 'purchased_collection', handle: 'summer' },
  language: { field: 'language', value: 'fr' },
  market_country: { field: 'market_country', value: 'FR' },
  order_currency: { field: 'order_currency', value: 'EUR' },
  lifecycle: { field: 'lifecycle', value: 'ACTIVE' },
  preference: { field: 'preference', key: 'material', polarity: 'POSITIVE', provenance: 'DECLARED' },
  purchase_intent: { field: 'purchase_intent', kind: 'GIFT' },
  permission: { field: 'permission', purpose: 'marketing_email', granted: true },
};

const EMPTY: SegmentGroup = { op: 'AND', rules: [DEFAULTS.order_currency] };

export function SegmentWorkspace(): ReactElement {
  const { t } = useCommerceI18n();
  const { can } = useMerchant();
  const list = useMerchantResource(() => listSegments(), []);
  const [selected, setSelected] = useState<SegmentDetail | null>(null);
  const [editing, setEditing] = useState(false);
  const open = async (id: string) => {
    const result = await getSegment(id);
    if (result.ok) {
      setSelected(result.data);
      setEditing(true);
    }
  };
  return (
    <div className="merchant-split merchant-workspace-content merchant-segments" data-testid="segment-workspace">
      <section className="prefs__card">
        <h2>{t('merchant.nav.segments')}</h2>
        {can('segments:write') ? (
          <button type="button" className="btn btn--small" onClick={() => { setSelected(null); setEditing(true); }} data-testid="segment-new">{t('segments.new')}</button>
        ) : null}
        {list.state.status === 'loading' ? <p className="state__detail">{t('merchant.loading')}</p> : null}
        {list.state.status === 'error' ? <MerchantNotice condition={list.state.condition} onRetry={() => void list.reload()} /> : null}
        {list.state.status === 'ready' ? (
          list.state.data.segments.length === 0 ? <p className="prefs__note" data-testid="segments-empty">{t('merchant.empty')}</p> : (
            <ul className="prefs__list" data-testid="segment-list">
              {list.state.data.segments.map((s) => (
                <li key={s.segmentId} className={selected?.segmentId === s.segmentId ? "merchant-segment-selected" : undefined}>
                  <button type="button" className="link-button" onClick={() => void open(s.segmentId)}>{s.name}</button>
                  <span className="prefs__meta">{t('segments.revision', { revision: s.revision })}</span>
                  <span className="prefs__meta">{s.memberCount === null ? t('segments.notEvaluated') : t('segments.members', { count: s.memberCount })}</span>
                  {s.stale ? <span className="prefs__state">{t('c360.stale')}</span> : null}
                </li>
              ))}
            </ul>
          )
        ) : null}
      </section>
      {editing ? <SegmentEditor key={selected?.segmentId ?? 'new'} segment={selected} onSaved={(s) => { setSelected(s); void list.reload(); }} /> : null}
    </div>
  );
}

function SegmentEditor({ segment, onSaved }: { segment: SegmentDetail | null; onSaved: (s: SegmentDetail) => void }): ReactElement {
  const { t } = useCommerceI18n();
  const { can } = useMerchant();
  const [name, setName] = useState(segment?.name ?? '');
  const [description, setDescription] = useState(segment?.description ?? '');
  const [definition, setDefinition] = useState<SegmentGroup>(segment?.definition ?? EMPTY);
  const [preview, setPreview] = useState<SegmentPreviewResponse | null>(null);
  const [audience, setAudience] = useState<MarketingAudienceSummary | null>(null);
  const [notice, setNotice] = useState<MessageKey | null>(null);
  const [error, setError] = useState<MerchantCondition | null>(null);
  const [busy, setBusy] = useState(false);
  const [idempotencyKey] = useState(() => newIdempotencyKey('segment'));
  const valid = segmentDefinitionSchema.safeParse(definition).success;
  const run = async <T,>(action: () => Promise<{ ok: true; data: T } | { ok: false; condition: MerchantCondition }>, done: (data: T) => void) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await action();
    setBusy(false);
    if (result.ok) done(result.data);
    else setError(result.condition);
  };
  const writable = can('segments:write') && (segment === null || segment.status === 'ACTIVE');
  return (
    <section className="prefs__card merchant-segment-editor" data-testid="segment-editor">
      <h2>{segment ? segment.name : t('segments.new')}</h2>
      {segment ? (
        <p className="prefs__meta" data-testid="segment-freshness">
          {t('segments.revision', { revision: segment.revision })} · {segment.memberCount === null ? t('segments.notEvaluated') : t('segments.members', { count: segment.memberCount })} ·{' '}
          {segment.stale ? t('segments.stale') : t('segments.fresh')} {segment.evaluatedAt ? `(${formatDateTime(segment.evaluatedAt)})` : ''}
        </p>
      ) : null}
      <div className="account-form">
        <label>{t('segments.name')}<input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} required disabled={!writable} name="segment-name" /></label>
        <label>{t('segments.description')}<input value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} disabled={!writable} /></label>
      </div>
      <h3>{t('segments.rules')}</h3>
      <GroupEditor group={definition} depth={1} onChange={setDefinition} disabled={!writable} />
      {!valid ? <p className="state__detail" role="alert" data-testid="segment-invalid">{t('merchant.invalid')}</p> : null}
      <div className="prefs__actions">
        <button type="button" className="btn btn--ghost btn--small" disabled={busy || !valid} data-testid="segment-preview" onClick={() => void run(() => previewSegment(definition), setPreview)}>{t('segments.preview')}</button>
        {writable && !segment ? (
          <button type="button" className="btn btn--small" disabled={busy || !valid || !name.trim()} data-testid="segment-create"
            onClick={() => void run(() => createSegment({ name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}), definition, idempotencyKey }), (d) => { onSaved(d.segment); setNotice(d.evaluation.status === 'QUEUED' ? 'segments.queued' : 'segments.deferred'); })}>
            {t('segments.create')}
          </button>
        ) : null}
        {writable && segment ? (
          <>
            <button type="button" className="btn btn--small" disabled={busy || !valid} data-testid="segment-revise"
              onClick={() => void run(() => reviseSegment(segment.segmentId, { ...(name.trim() !== segment.name ? { name: name.trim() } : {}), ...(description.trim() ? { description: description.trim() } : {}), definition, expectedRevision: segment.revision }), (d) => { onSaved(d.segment); setNotice(d.evaluation.status === 'QUEUED' ? 'segments.queued' : 'segments.deferred'); })}>
              {t('segments.revise')}
            </button>
            <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => void run(() => evaluateSegment(segment.segmentId), (d) => setNotice(d.evaluation.status === 'QUEUED' ? 'segments.queued' : 'segments.deferred'))}>{t('segments.evaluate')}</button>
            <button type="button" className="btn btn--ghost btn--small" disabled={busy} onClick={() => void run(() => archiveSegment(segment.segmentId, segment.revision), onSaved)}>{t('segments.archive')}</button>
          </>
        ) : null}
        {segment && can('audience:marketing') ? (
          <button type="button" className="btn btn--ghost btn--small" disabled={busy} data-testid="segment-audience" onClick={() => void run(() => getAudience(segment.segmentId), setAudience)}>{t('segments.audience')}</button>
        ) : null}
      </div>
      {notice ? <p className="prefs__note" role="status">{t(notice)}</p> : null}
      {error ? <MerchantNotice condition={error} /> : null}
      {preview ? (
        <div data-testid="segment-preview-result">
          <p><strong>{t('segments.count', { count: preview.count.capped ? `${preview.count.value}+` : preview.count.value })}</strong></p>
          <ul className="prefs__list">
            {preview.sample.map((s) => <li key={s.customerId}><a href={`/merchant/customers/${s.customerId}`}>{s.customerId.slice(0, 8)}</a><span className="prefs__meta">{t(`lifecycle.${s.lifecycle}`)} · {s.orderCount}</span></li>)}
          </ul>
        </div>
      ) : null}
      {audience ? (
        <div className="prefs__card" data-testid="segment-audience-result">
          <h3>{t('segments.audience')}</h3>
          <p className="prefs__note">{t('segments.audienceNote')}</p>
          <p><strong>{t('segments.eligible', { count: audience.eligible })}</strong> / {t('segments.members', { count: audience.members })}</p>
          <p className="prefs__meta">{t('segments.excluded', { noPermission: audience.excluded.noPermission, withdrawn: audience.excluded.withdrawn, erased: audience.excluded.erased })}</p>
          {audience.membershipStale ? <p className="prefs__meta">{t('segments.stale')}</p> : null}
        </div>
      ) : null}
    </section>
  );
}

function GroupEditor({ group, depth, onChange, disabled }: { group: SegmentGroup; depth: number; onChange: (g: SegmentGroup) => void; disabled: boolean }): ReactElement {
  const { t } = useCommerceI18n();
  const update = (index: number, rule: SegmentGroup | SegmentCondition | null) =>
    onChange({ ...group, rules: rule === null ? group.rules.filter((_, i) => i !== index) : group.rules.map((r, i) => (i === index ? rule : r)) });
  return (
    <fieldset className="segment-group" data-depth={depth}>
      <legend>
        <label>
          {t('segments.match')}{' '}
          <select value={group.op} onChange={(e) => onChange({ ...group, op: e.target.value as 'AND' | 'OR' })} disabled={disabled} aria-label={t('segments.match')}>
            <option value="AND">{t('segments.opAND')}</option>
            <option value="OR">{t('segments.opOR')}</option>
          </select>
        </label>
      </legend>
      {group.rules.map((rule, index) => (
        <div key={index} className="segment-rule">
          {'op' in rule ? (
            <GroupEditor group={rule} depth={depth + 1} onChange={(g) => update(index, g)} disabled={disabled} />
          ) : (
            <ConditionEditor condition={rule} onChange={(c) => update(index, c)} disabled={disabled} />
          )}
          {!disabled && group.rules.length > 1 ? <button type="button" className="btn btn--ghost btn--small" onClick={() => update(index, null)}>{t('segments.remove')}</button> : null}
        </div>
      ))}
      {!disabled && group.rules.length < SEGMENT_LIMITS.maxChildren ? (
        <div className="prefs__actions">
          <button type="button" className="btn btn--ghost btn--small" onClick={() => onChange({ ...group, rules: [...group.rules, DEFAULTS.lifecycle] })} data-testid="segment-add-condition">{t('segments.addCondition')}</button>
          {depth < SEGMENT_LIMITS.maxDepth ? (
            <button type="button" className="btn btn--ghost btn--small" onClick={() => onChange({ ...group, rules: [...group.rules, { op: group.op === 'AND' ? 'OR' : 'AND', rules: [DEFAULTS.lifecycle] }] })}>{t('segments.addGroup')}</button>
          ) : null}
        </div>
      ) : null}
    </fieldset>
  );
}

function ConditionEditor({ condition, onChange, disabled }: { condition: SegmentCondition; onChange: (c: SegmentCondition) => void; disabled: boolean }): ReactElement {
  const { t } = useCommerceI18n();
  const c = condition as Record<string, unknown> & SegmentCondition;
  const set = (patch: Record<string, unknown>) => onChange({ ...c, ...patch } as SegmentCondition);
  const num = (key: string, min: number, max: number) => (
    <input type="number" min={min} max={max} value={Number(c[key] ?? 0)} disabled={disabled} onChange={(e) => set({ [key]: Number(e.target.value) })} aria-label={t('segments.value')} />
  );
  const text = (key: string, max: number, optional = false) => (
    <input value={String(c[key] ?? '')} maxLength={max} disabled={disabled} aria-label={t('segments.value')}
      onChange={(e) => set({ [key]: optional && e.target.value === '' ? undefined : e.target.value })} />
  );
  const select = (key: string, options: readonly string[], label: (o: string) => string = (o) => o) => (
    <select value={String(c[key])} disabled={disabled} onChange={(e) => set({ [key]: e.target.value })} aria-label={key}>
      {options.map((o) => <option key={o} value={o}>{label(o)}</option>)}
    </select>
  );
  const cmp = () => select('cmp', ['gte', 'lte', 'eq'], (o) => t(`segments.cmp${o}` as MessageKey));
  return (
    <div className="segment-condition" data-testid="segment-condition">
      <select value={condition.field} disabled={disabled} onChange={(e) => onChange(DEFAULTS[e.target.value as Field])} aria-label={t('segments.field')}>
        {FIELDS.map((f) => <option key={f} value={f}>{t(`segfield.${f}` as MessageKey)}</option>)}
      </select>
      {(() => {
        switch (condition.field) {
          case 'last_order_within_days':
          case 'last_order_older_than_days':
            return num('value', 0, 3650);
          case 'order_count':
            return <>{cmp()}{num('value', 0, 100000)}{text('currency', 3, true)}</>;
          case 'net_amount':
            return <>{cmp()}{text('value', 20)}{text('currency', 3)}</>;
          case 'rfm_score':
            return <>{select('dimension', ['R', 'F', 'M'])}{cmp()}{num('value', 1, 5)}{text('currency', 3)}</>;
          case 'purchased_product':
            return text('productGid', 60);
          case 'purchased_collection':
            return text('handle', 255);
          case 'lifecycle':
            return select('value', ['PROSPECT', 'NEW', 'ACTIVE', 'AT_RISK', 'LAPSED'], (o) => t(`lifecycle.${o}` as MessageKey));
          case 'preference':
            return <>{text('key', 64)}{text('value', 160, true)}{select('polarity', ['POSITIVE', 'NEGATIVE'])}{select('provenance', ['DECLARED', 'ANY'])}</>;
          case 'purchase_intent':
            return <>{select('kind', ['GIFT', 'OCCASION'])}{text('value', 160, true)}</>;
          case 'permission':
            return <>{select('purpose', ['marketing_email', 'marketing_push', 'personalization', 'analytics', 'data_retention'])}
              <select value={String(c.granted)} disabled={disabled} onChange={(e) => set({ granted: e.target.value === 'true' })} aria-label="granted">
                <option value="true">{t('c360.granted')}</option><option value="false">{t('c360.withdrawn')}</option>
              </select></>;
          default:
            return text('value', 160);
        }
      })()}
    </div>
  );
}
