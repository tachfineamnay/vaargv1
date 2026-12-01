'use client';

import { useState, type ReactElement } from 'react';
import { useRouter } from 'next/navigation';
import {
  campaignContentBlockSchema,
  type CampaignContentBlock,
  type CampaignDetail,
  type CampaignDraftVariation,
  type CampaignListResponse,
} from '@vaarg/shared';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime } from '../../lib/i18n';
import { campaigns, parseApprovalDraft, parseContentDraft, parseCreateDraft, parseTestSendDraft } from '../../lib/campaigns-client';
import { listSegments, newIdempotencyKey } from '../../lib/merchant-client';
import { MerchantNotice, useMerchantResource } from './MerchantShell';

/**
 * FL11 Campaign Studio (functional, not final design). The studio only
 * produces typed contracts; the API re-validates every field, approval is
 * bound to the exact revision content hash, and all AI flows degrade to
 * clearly-labeled manual editing when the assistant is unavailable.
 */

const OBJECTIVES = ['NEWSLETTER', 'REACTIVATION', 'NEW_COLLECTION', 'ACCESSORY_RECOMMENDATION', 'ANNOUNCEMENT'] as const;
const LANGUAGES = ['en', 'fr', 'de'] as const;
const MARKETS = ['FR', 'DE', 'AT', 'BE', 'NL', 'LU', 'US', 'MA'] as const;

type Feedback = { kind: 'info' | 'error'; message: string } | null;

function statusLabel(status: string): string {
  return status.replaceAll('_', ' ').toLowerCase();
}

function Exclusions({ snapshot }: { snapshot: CampaignDetail['audienceSnapshot'] }): ReactElement | null {
  if (!snapshot) return null;
  const entries = Object.entries(snapshot.exclusions).filter(([, v]) => v > 0);
  return (
    <div className="prefs__note" data-testid="campaign-exclusions">
      {entries.length === 0
        ? null
        : entries.map(([reason, count]) => (
            <span key={reason} style={{ marginRight: 12 }}>
              {reason.toLowerCase().replaceAll('_', ' ')}: {count}
            </span>
          ))}
    </div>
  );
}

export function CampaignList(): ReactElement {
  const { t } = useCommerceI18n();
  const router = useRouter();
  const { state, reload } = useMerchantResource<CampaignListResponse>(() => campaigns.list(), []);
  if (state.status === 'loading') return <p className="state__detail">{t('merchant.loading')}</p>;
  if (state.status === 'error') return <MerchantNotice condition={state.condition} onRetry={() => void reload()} />;
  const list = state.data.campaigns;
  return (
    <div>
      <p>
        <button type="button" className="btn btn--primary" onClick={() => router.push('/merchant/campaigns/new')} data-testid="campaign-new">
          {t('campaign.new')}
        </button>
      </p>
      {list.length === 0 ? (
        <p className="state__detail">{t('merchant.empty')}</p>
      ) : (
        <table className="table" data-testid="campaign-list">
          <thead>
            <tr>
              <th>{t('campaign.content.subject')}</th>
              <th>{t('campaign.objective')}</th>
              <th>{t('campaign.list.status')}</th>
              <th>{t('campaign.eligibility')}</th>
              <th>{t('campaign.list.updated')}</th>
              <th aria-label="open" />
            </tr>
          </thead>
          <tbody>
            {list.map((c) => (
              <tr key={c.campaignId}>
                <td>{c.name}</td>
                <td>{t(`campaign.objective.${c.objective}` as never)}</td>
                <td>
                  <span className="merchant-status-chip" data-testid={`campaign-status-${c.status}`}>{statusLabel(c.status)}</span>
                </td>
                <td>{c.audienceEligible ?? '—'}</td>
                <td>{formatDateTime(c.updatedAt)}</td>
                <td>
                  <button type="button" className="btn btn--ghost btn--small" onClick={() => router.push(`/merchant/campaigns/${c.campaignId}`)}>
                    {t('campaign.open')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function CampaignCreateForm(): ReactElement {
  const { t } = useCommerceI18n();
  const router = useRouter();
  const { state } = useMerchantResource(() => listSegments(), []);
  const [objective, setObjective] = useState<(typeof OBJECTIVES)[number]>('NEWSLETTER');
  const [name, setName] = useState('');
  const [brief, setBrief] = useState('');
  const [segmentId, setSegmentId] = useState('');
  const [language, setLanguage] = useState<(typeof LANGUAGES)[number]>('en');
  const [market, setMarket] = useState<(typeof MARKETS)[number]>('FR');
  const [individualVariations, setIndividualVariations] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const segments = state.status === 'ready' ? state.data.segments.filter((s) => s.status === 'ACTIVE') : [];

  async function submit(): Promise<void> {
    if (!segmentId) {
      setFeedback({ kind: 'error', message: t('campaign.segment') });
      return;
    }
    const payload = { name, objective, brief, segmentId, language, market, individualVariations, idempotencyKey: newIdempotencyKey('campaign') };
    const parsed = parseCreateDraft(payload);
    if (!parsed.ok) {
      setFeedback({ kind: 'error', message: parsed.message });
      return;
    }
    setBusy(true);
    const result = await campaigns.create(payload);
    setBusy(false);
    if (result.ok) router.push(`/merchant/campaigns/${result.data.campaignId}`);
    else setFeedback({ kind: 'error', message: result.error.message });
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      data-testid="campaign-create-form"
    >
      <label>
        {t('campaign.content.subject')}
        <input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} required data-testid="campaign-name-input" />
      </label>
      <label>
        {t('campaign.objective')}
        <select value={objective} onChange={(e) => setObjective(e.target.value as (typeof OBJECTIVES)[number])}>
          {OBJECTIVES.map((o) => (
            <option key={o} value={o}>
              {t(`campaign.objective.${o}` as never)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('campaign.brief')}
        <textarea value={brief} maxLength={4000} rows={5} onChange={(e) => setBrief(e.target.value)} required data-testid="campaign-brief-input" />
      </label>
      <label>
        {t('campaign.segment')}
        <select value={segmentId} onChange={(e) => setSegmentId(e.target.value)} required data-testid="campaign-segment-select">
          <option value="">—</option>
          {segments.map((s) => (
            <option key={s.segmentId} value={s.segmentId}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('campaign.language')}
        <select value={language} onChange={(e) => setLanguage(e.target.value as (typeof LANGUAGES)[number])}>
          {LANGUAGES.map((l) => (
            <option key={l} value={l}>
              {l.toUpperCase()}
            </option>
          ))}
        </select>
      </label>
      <label>
        Market
        <select value={market} onChange={(e) => setMarket(e.target.value as (typeof MARKETS)[number])}>
          {MARKETS.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
      <label style={{ display: 'block' }}>
        <input type="checkbox" checked={individualVariations} onChange={(e) => setIndividualVariations(e.target.checked)} data-testid="campaign-individual-variations" />{' '}
        {t('campaign.individualVariations')}
      </label>
      {feedback ? <p role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.message}</p> : null}
      <button type="submit" className="btn btn--primary" disabled={busy || name.length < 3 || brief.length < 10 || !segmentId} data-testid="campaign-create-submit">
        {t('merchant.save')}
      </button>
    </form>
  );
}

function VariationList({ variations }: { variations: CampaignDraftVariation[] }): ReactElement {
  const shown = variations.slice(0, 6);
  return (
    <ul data-testid="campaign-variations">
      {shown.map((v) => (
        <li key={v.variationId}>
          <code>{v.scope.toLowerCase()}</code> — {v.subject}
          {v.profileKey ? ` — ${v.profileKey}` : null}
        </li>
      ))}
      {variations.length > shown.length ? <li>… {variations.length - shown.length}</li> : null}
    </ul>
  );
}

function ContentEditor({ detail, onSaved }: { detail: CampaignDetail; onSaved: () => void }): ReactElement {
  const { t } = useCommerceI18n();
  const revision = detail.revision;
  const [subject, setSubject] = useState(revision?.content.subject ?? '');
  const [preheader, setPreheader] = useState(revision?.content.preheader ?? '');
  const [blocks, setBlocks] = useState<CampaignContentBlock[]>(revision?.content.blocks ?? []);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const editable = ['DRAFT', 'READY_FOR_REVIEW', 'PREPARING'].includes(detail.status) && !!revision;

  function updateBlock(index: number, patch: Partial<CampaignContentBlock>): void {
    setBlocks((current) => current.map((b, i) => (i === index ? ({ ...b, ...patch } as CampaignContentBlock) : b)));
  }

  async function save(): Promise<void> {
    if (!revision) return;
    const content = { subject, preheader, blocks };
    const parsed = parseContentDraft({ expectedRevision: revision.revision, content });
    if (!parsed.ok) {
      setFeedback({ kind: 'error', message: parsed.message });
      return;
    }
    setBusy(true);
    const result = await campaigns.saveContent(detail.campaignId, { expectedRevision: revision.revision, content });
    setBusy(false);
    if (result.ok) {
      setFeedback({ kind: 'info', message: `#${String((result.data as { revision: number }).revision)}` });
      onSaved();
    } else {
      setFeedback({ kind: 'error', message: result.error.message });
    }
  }

  return (
    <section data-testid="campaign-content-editor">
      <h3>{t('campaign.content.blocks')}</h3>
      {!editable ? <p className="prefs__note">{statusLabel(detail.status)}</p> : null}
      <label>
        {t('campaign.content.subject')}
        <input value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} disabled={!editable} data-testid="campaign-subject-input" />
      </label>
      <label>
        {t('campaign.content.preheader')}
        <input value={preheader} maxLength={300} onChange={(e) => setPreheader(e.target.value)} disabled={!editable} />
      </label>
      {blocks.map((block, index) => (
        <fieldset key={index}>
          <legend>{block.kind}</legend>
          {block.kind === 'productList' ? (
            <p className="prefs__note">{block.productGids.length} verified product(s)</p>
          ) : 'text' in block ? (
            <textarea value={block.text} maxLength={block.kind === 'heading' ? 160 : 600} rows={2} onChange={(e) => updateBlock(index, { text: e.target.value })} disabled={!editable} />
          ) : (
            <>
              <input value={block.label} maxLength={60} onChange={(e) => updateBlock(index, { label: e.target.value })} disabled={!editable} />
              <input value={block.path} onChange={(e) => updateBlock(index, { path: e.target.value })} disabled={!editable} />
            </>
          )}
          <button type="button" className="btn btn--ghost btn--small" onClick={() => setBlocks((c) => c.filter((_, i) => i !== index))} disabled={!editable}>
            ×
          </button>
        </fieldset>
      ))}
      <p>
        {(['paragraph', 'heading'] as const).map((kind) => (
          <button
            key={kind}
            type="button"
            className="btn btn--ghost btn--small"
            disabled={!editable || blocks.length >= 24}
            onClick={() =>
              setBlocks((c) => {
                const parsed = campaignContentBlockSchema.safeParse(kind === 'heading' ? { kind, text: '' } : { kind, text: '' });
                return parsed.success ? [...c, parsed.data] : c;
              })
            }
          >
            + {kind}
          </button>
        ))}
        <button
          type="button"
          className="btn btn--ghost btn--small"
          disabled={!editable || blocks.length >= 24 || !detail.productGids.length}
          onClick={() =>
            setBlocks((c) => [
              ...c,
              { kind: 'productList', productGids: detail.productGids.slice(0, 6) } as CampaignContentBlock,
            ])
          }
        >
          + productList
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--small"
          disabled={!editable || blocks.length >= 24}
          onClick={() => setBlocks((c) => [...c, { kind: 'cta', label: 'Discover', path: '/collections/new' } as CampaignContentBlock])}
        >
          + cta
        </button>
      </p>
      {feedback ? <p role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.message}</p> : null}
      <button type="button" className="btn btn--primary" onClick={() => void save()} disabled={!editable || busy} data-testid="campaign-content-save">
        {t('merchant.save')}
      </button>
    </section>
  );
}

function PreviewPane({ campaignId, revision }: { campaignId: string; revision: number }): ReactElement {
  const { t } = useCommerceI18n();
  const { state } = useMerchantResource(() => campaigns.preview(campaignId, revision), [campaignId, revision]);
  if (state.status === 'loading') return <p className="state__detail">{t('merchant.loading')}</p>;
  if (state.status === 'error') return <MerchantNotice condition={state.condition} />;
  return (
    <div className="merchant-campaign-preview" data-testid="campaign-preview">
      <p>
        <strong>{state.data.subject}</strong>
      </p>
      {/* Sandbox without scripts; the email HTML is generated server-side from verified claims only. */}
      <iframe title="email preview" sandbox="" srcDoc={state.data.html} style={{ width: '100%', minHeight: 320, border: '1px solid #e5e7eb' }} />
      <details>
        <summary>text/plain</summary>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{state.data.text}</pre>
      </details>
    </div>
  );
}

function ApprovalPanel({ detail, onSaved }: { detail: CampaignDetail; onSaved: () => void }): ReactElement {
  const { t } = useCommerceI18n();
  const revision = detail.revision;
  const [maxRecipients, setMaxRecipients] = useState(String(Math.max(detail.audienceSnapshot?.eligibleCount ?? 1, 1)));
  const [costCeiling, setCostCeiling] = useState('2000');
  const [scheduleAt, setScheduleAt] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [testEmail, setTestEmail] = useState('');

  if (!revision) return <p className="state__detail">{t('merchant.empty')}</p>;
  if (detail.segmentStale) {
    return (
      <p className="prefs__note" role="status" data-testid="campaign-stale-warning">
        {t('campaign.audienceStale')}
      </p>
    );
  }
  const approvable = ['READY_FOR_REVIEW', 'APPROVED'].includes(detail.status);

  async function approve(): Promise<void> {
    const payload = {
      revision: revision!.revision,
      contentHash: revision!.contentHash,
      maxRecipients: Number.parseInt(maxRecipients, 10),
      costCeiling: { amount: costCeiling, currency: 'EUR' },
      scheduleAt: scheduleAt ? new Date(scheduleAt).toISOString() : null,
      ...(note ? { note } : {}),
    };
    const parsed = parseApprovalDraft(payload);
    if (!parsed.ok) {
      setFeedback({ kind: 'error', message: parsed.message });
      return;
    }
    setBusy(true);
    const result = await campaigns.approve(detail.campaignId, payload);
    setBusy(false);
    if (result.ok) onSaved();
    else setFeedback({ kind: 'error', message: result.error.message });
  }

  async function testSend(): Promise<void> {
    const payload = { revision: revision!.revision, recipientEmail: testEmail };
    const parsed = parseTestSendDraft(payload);
    if (!parsed.ok) {
      setFeedback({ kind: 'error', message: parsed.message });
      return;
    }
    setBusy(true);
    const result = await campaigns.testSend(detail.campaignId, payload);
    setBusy(false);
    if (result.ok) setFeedback({ kind: 'info', message: `${result.data.status}: ${result.data.detail}` });
    else setFeedback({ kind: 'error', message: result.error.message });
  }

  return (
    <section data-testid="campaign-approval-panel">
      <h3>{t('campaign.approve')}</h3>
      <p className="prefs__note">
        {t('campaign.engine')}: {t(`campaign.engine.${revision.draftEngine}` as never)} · #{revision.revision} · <code>{revision.contentHash.slice(0, 16)}…</code>
      </p>
      <label>
        {t('campaign.approve.maxRecipients')}
        <input type="number" min={1} max={200000} value={maxRecipients} onChange={(e) => setMaxRecipients(e.target.value)} data-testid="campaign-max-recipients" />
      </label>
      <label>
        {t('campaign.approve.costCeiling')}
        <input value={costCeiling} onChange={(e) => setCostCeiling(e.target.value)} data-testid="campaign-cost-ceiling" />
      </label>
      <label>
        {t('campaign.schedule')}
        <input type="datetime-local" value={scheduleAt} onChange={(e) => setScheduleAt(e.target.value)} data-testid="campaign-schedule-at" />
      </label>
      <label>
        note
        <input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      </label>
      {feedback ? <p role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.message}</p> : null}
      <p>
        <button type="button" className="btn btn--primary" onClick={() => void approve()} disabled={busy || !approvable} data-testid="campaign-approve-button">
          {t('campaign.approve')}
        </button>
      </p>
      {detail.approval ? (
        <p className="prefs__note" data-testid="campaign-approval-signature">
          {t('campaign.approve.signature')}: <code>{detail.approval.approvalSignature.slice(0, 24)}…</code>
        </p>
      ) : null}
      <h4>{t('campaign.testSend')}</h4>
      <label>
        {t('campaign.testSend.email')}
        <input type="email" value={testEmail} onChange={(e) => setTestEmail(e.target.value)} data-testid="campaign-test-email" />
      </label>
      <button type="button" className="btn btn--ghost" onClick={() => void testSend()} disabled={busy || testEmail.length < 5}>
        {t('campaign.testSend')}
      </button>
    </section>
  );
}

export function CampaignDetailView({ campaignId }: { campaignId: string }): ReactElement {
  const { t } = useCommerceI18n();
  const router = useRouter();
  const { state, reload } = useMerchantResource<CampaignDetail>(() => campaigns.detail(campaignId), [campaignId]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [brief, setBrief] = useState<string | null>(null);

  if (state.status === 'loading') return <p className="state__detail">{t('merchant.loading')}</p>;
  if (state.status === 'error') return <MerchantNotice condition={state.condition} onRetry={() => void reload()} />;
  const detail = state.data;
  const snapshot = detail.audienceSnapshot;

  async function action(run: () => Promise<{ ok: true; data: unknown } | { ok: false; error: { message: string } }>): Promise<void> {
    setBusy(true);
    const result = await run();
    setBusy(false);
    if (result.ok) await reload();
    else setFeedback({ kind: 'error', message: result.error.message });
  }

  return (
    <div className="merchant-workspace-content merchant-campaign-detail" data-testid="campaign-detail">
      <p>
        <button type="button" className="btn btn--ghost btn--small" onClick={() => router.push('/merchant/campaigns')}>
          {t('merchant.back')}
        </button>{' '}
        <span data-testid="campaign-detail-status">{statusLabel(detail.status)}</span> · {t(`campaign.objective.${detail.objective}` as never)} ·{' '}
        {detail.language.toUpperCase()} · {detail.market}
      </p>
      {detail.failureReason ? <p role="alert">{detail.failureReason}</p> : null}
      <section>
        <h3>{t('campaign.brief')}</h3>
        <textarea value={brief ?? detail.brief} maxLength={4000} rows={4} onChange={(e) => setBrief(e.target.value)} disabled={!['DRAFT', 'READY_FOR_REVIEW', 'PREPARING'].includes(detail.status)} />
        <button
          type="button"
          className="btn btn--primary"
          disabled={busy}
          onClick={() => void action(() => campaigns.update(campaignId, { expectedRevision: detail.currentRevision ?? 1, brief: brief ?? detail.brief }))}
        >
          {t('merchant.save')}
        </button>{' '}
        <button
          type="button"
          className="btn btn--ghost"
          disabled={busy}
          onClick={() =>
            void action(async () => {
              const result = await campaigns.prepare(campaignId);
              if (result.ok) setFeedback({ kind: 'info', message: t(`campaign.prepare.${result.data.status}` as never) });
              return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
            })
          }
          data-testid="campaign-prepare-button"
        >
          {t('campaign.prepare')}
        </button>
      </section>
      {feedback ? <p role={feedback.kind === 'error' ? 'alert' : 'status'}>{feedback.message}</p> : null}
      <section>
        <h3>{t('campaign.eligibility')}</h3>
        <p data-testid="campaign-eligible">
          {snapshot ? `${snapshot.eligibleCount}` : '—'} · bound: {snapshot ? String(snapshot.boundRecipients) : '—'}
        </p>
        <Exclusions snapshot={snapshot} />
        {snapshot ? <p className="prefs__note">{snapshot.membershipStale ? 'snapshot stale' : 'snapshot fresh'}</p> : null}
      </section>
      <ContentEditor detail={detail} onSaved={() => void reload()} />
      {detail.revision ? (
        <section>
          <h3>{t('campaign.variations')}</h3>
          <VariationList variations={detail.revision.variations} />
        </section>
      ) : null}
      <section>
        <h3>{t('campaign.preview')}</h3>
        {detail.revision ? <PreviewPane campaignId={campaignId} revision={detail.revision.revision} /> : <p className="state__detail">{t('merchant.empty')}</p>}
      </section>
      <ApprovalPanel detail={detail} onSaved={() => void reload()} />
      <section>
        <h3>{t('campaign.metrics')}</h3>
        {detail.metrics ? (
          <ul data-testid="campaign-metrics">
            {['PENDING', 'EXECUTING', 'ACCEPTED', 'DELIVERED', 'SUPPRESSED', 'FAILED', 'UNKNOWN', 'RECONCILIATION_REQUIRED'].map((state) => (
              <li key={state}>
                {state}: {detail.metrics!.byState[state] ?? 0}
              </li>
            ))}
            <li>total: {detail.metrics.totalRecipients}</li>
            <li>cost spent: {detail.metrics.costSpent.amount} {detail.metrics.costSpent.currency}</li>
          </ul>
        ) : (
          <p className="state__detail">{t('merchant.empty')}</p>
        )}
      </section>
      {detail.status === 'APPROVED' || detail.status === 'SCHEDULED' ? (
        <section>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy}
            onClick={() =>
              void action(async () => {
                const result = await campaigns.dispatch(campaignId);
                return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
              })
            }
            data-testid="campaign-dispatch-button"
          >
            {t('campaign.dispatch')}
          </button>
          {detail.status === 'APPROVED' && detail.approval ? (
            <button
              type="button"
              className="btn btn--ghost"
              disabled={busy}
              onClick={() =>
                void action(async () => {
                  const result = await campaigns.schedule(campaignId, {
                    expectedApprovalRevision: detail.approval!.revision,
                    scheduleAt: new Date(Date.now() + 3_600_000).toISOString(),
                  });
                  return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
                })
              }
            >
              {t('campaign.schedule')} +1h
            </button>
          ) : null}{' '}
          <button
            type="button"
            className="btn btn--ghost"
            disabled={busy}
            onClick={() =>
              void action(async () => {
                const result = await campaigns.cancel(campaignId, 'cancelled from campaign studio');
                return result.ok ? { ok: true, data: result.data } : { ok: false, error: result.error };
              })
            }
            data-testid="campaign-cancel-button"
          >
            {t('campaign.cancel')}
          </button>
        </section>
      ) : null}
      <p className="prefs__note">
        {t('campaign.list.updated')}: {formatDateTime(detail.updatedAt)}
      </p>
    </div>
  );
}
