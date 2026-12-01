'use client';

import { useState, type FormEvent, type ReactElement } from 'react';
import type { MemoryRecord } from '@vaarg/shared';
import { useCommerceI18n } from '../useCommerceI18n';
import { formatDateTime, type MessageKey } from '../../lib/i18n';
import {
  correctAccountMemory,
  declareAccountPreference,
  deleteAccountMemory,
  listAccountMemory,
  setAccountPersonalization,
  type AccountCondition,
  type AccountResult,
} from '../../lib/account-client';
import { AccountNotice, AccountPage, ResourceView, useAccountResource } from './AccountShell';
import { MemoryLedgerCard } from '../../design-system/concierge/MemoryLedgerCard';

const DECLARABLE_SCOPES = ['PREFERENCE', 'AVERSION', 'SIZE', 'BUDGET', 'STYLE', 'OCCASION'] as const;
const SUBJECTS = ['SELF', 'GIFT'] as const;
const POLARITIES = ['POSITIVE', 'NEGATIVE', 'NEUTRAL'] as const;
type Polarity = (typeof POLARITIES)[number];

export function AccountPreferences(): ReactElement {
  return (
    <AccountPage>
      <PreferencesBody />
    </AccountPage>
  );
}

type Feedback = { kind: 'ok'; key: MessageKey } | { kind: 'rejected'; reasons: string[] } | { kind: 'error'; condition: AccountCondition } | null;

function PreferencesBody(): ReactElement {
  const { t } = useCommerceI18n();
  const { state, reload } = useAccountResource(listAccountMemory);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  /** Every mutation re-reads the authoritative memory list (no optimistic private state). */
  const mutate = async <T extends object>(action: () => Promise<AccountResult<T>>, okKey: MessageKey) => {
    setBusy(true);
    setFeedback(null);
    const result = await action();
    setBusy(false);
    if (!result.ok) {
      setFeedback({ kind: 'error', condition: result.condition });
      return false;
    }
    const rejected = 'rejected' in result.data && Array.isArray(result.data.rejected) ? (result.data.rejected as string[]) : [];
    setFeedback(rejected.length ? { kind: 'rejected', reasons: rejected } : { kind: 'ok', key: okKey });
    await reload();
    return rejected.length === 0;
  };

  return (
    <ResourceView state={state} reload={() => void reload()} returnPath="/account/preferences">
      {(memory) => {
        const active = memory.records.filter((record) => record.status === 'ACTIVE');
        return (
          <div className="prefs" data-testid="account-preferences">
            <section className="prefs__card">
              <h2>{t('prefs.personalization')}</h2>
              <p className="prefs__note" data-testid="personalization-state">
                {memory.personalization ? t('prefs.personalizationOn') : t('prefs.personalizationOff')}
              </p>
              <div className="prefs__actions">
                <button
                  type="button"
                  className={memory.personalization ? 'btn btn--ghost' : 'btn'}
                  disabled={busy}
                  data-testid="personalization-toggle"
                  onClick={() => void mutate(() => setAccountPersonalization(!memory.personalization), 'prefs.saved')}
                >
                  {memory.personalization ? t('prefs.disable') : t('prefs.enable')}
                </button>
              </div>
              <DeclareForm busy={busy} onSubmit={(body) => mutate(() => declareAccountPreference(body), 'prefs.saved')} />
              <FeedbackLine feedback={feedback} />
            </section>
            <section className="prefs__card">
              <h2>{t('prefs.memory')}</h2>
              {active.length === 0 ? (
                <p className="prefs__note" data-testid="memory-empty">{t('prefs.memoryEmpty')}</p>
              ) : (
                <ul className="prefs__list" data-testid="memory-list">
                  {active.map((record) => (
                    <MemoryRow
                      key={record.memoryId}
                      record={record}
                      busy={busy}
                      onCorrect={(value, polarity) => mutate(() => correctAccountMemory(record.memoryId, { value, polarity }), 'prefs.saved')}
                      onDelete={() => mutate(() => deleteAccountMemory(record.memoryId), 'prefs.deleted')}
                    />
                  ))}
                </ul>
              )}
            </section>
          </div>
        );
      }}
    </ResourceView>
  );
}

function FeedbackLine({ feedback }: { feedback: Feedback }): ReactElement | null {
  const { t } = useCommerceI18n();
  if (!feedback) return null;
  if (feedback.kind === 'ok') return <p className="prefs__note" role="status" data-testid="prefs-feedback">{t(feedback.key)}</p>;
  if (feedback.kind === 'rejected') {
    return <p className="state__detail" role="alert" data-testid="prefs-rejected">{t('prefs.rejected', { reason: feedback.reasons.join(', ') })}</p>;
  }
  return <AccountNotice condition={feedback.condition} returnPath="/account/preferences" />;
}

function DeclareForm({ busy, onSubmit }: { busy: boolean; onSubmit: (body: Parameters<typeof declareAccountPreference>[0]) => Promise<boolean> }): ReactElement {
  const { t } = useCommerceI18n();
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [scope, setScope] = useState<(typeof DECLARABLE_SCOPES)[number]>('PREFERENCE');
  const [subject, setSubject] = useState<(typeof SUBJECTS)[number]>('SELF');
  const [days, setDays] = useState(30);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await onSubmit({
      key: key.trim().toLowerCase().replace(/\s+/g, '_'),
      value: value.trim(),
      scope,
      subject,
      ...(scope === 'BUDGET' ? { expiresInDays: Math.min(30, Math.max(1, days)) } : {}),
    });
    if (ok) {
      setKey('');
      setValue('');
    }
  };
  return (
    <form className="account-form" onSubmit={(event) => void submit(event)} data-testid="declare-form">
      <h3>{t('prefs.declare')}</h3>
      <label>
        {t('prefs.key')}
        <input value={key} onChange={(e) => setKey(e.target.value)} required maxLength={64} name="key" />
      </label>
      <label>
        {t('prefs.value')}
        <input value={value} onChange={(e) => setValue(e.target.value)} required maxLength={200} name="value" />
      </label>
      <label>
        {t('prefs.scope')}
        <select value={scope} onChange={(e) => setScope(e.target.value as typeof scope)} name="scope">
          {DECLARABLE_SCOPES.map((s) => <option key={s} value={s}>{t(`prefs.scope${s}`)}</option>)}
        </select>
      </label>
      <label>
        {t('prefs.subject')}
        <select value={subject} onChange={(e) => setSubject(e.target.value as typeof subject)} name="subject">
          {SUBJECTS.map((s) => <option key={s} value={s}>{t(`prefs.subject${s}`)}</option>)}
        </select>
      </label>
      {scope === 'BUDGET' ? (
        <label>
          {t('prefs.budgetDays')}
          <input type="number" min={1} max={30} value={days} onChange={(e) => setDays(Number(e.target.value))} name="expiresInDays" />
        </label>
      ) : null}
      <div className="prefs__actions">
        <button type="submit" className="btn" disabled={busy}>{t('prefs.save')}</button>
      </div>
    </form>
  );
}

function MemoryRow({
  record,
  busy,
  onCorrect,
  onDelete,
}: {
  record: MemoryRecord;
  busy: boolean;
  onCorrect: (value: string, polarity: Polarity) => Promise<boolean>;
  onDelete: () => Promise<boolean>;
}): ReactElement {
  const { t } = useCommerceI18n();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(record.value);
  const [polarity, setPolarity] = useState<Polarity>(record.polarity);
  return (
    <MemoryLedgerCard id={record.memoryId} category={t(`prefs.scope${record.scope}`)}
      source={<>{t('prefs.provenance')}: {record.provenance}{record.expiresAt ? <> · {t('prefs.expires')}: {formatDateTime(record.expiresAt)}</> : null}</>}
      actions={!editing ? <>
        <button type="button" className="btn btn--small" disabled={busy} onClick={() => setEditing(true)} data-testid="memory-correct">{t('prefs.correct')}</button>
        <button type="button" className="btn btn--small btn--ghost" disabled={busy} onClick={() => void onDelete()} data-testid="memory-delete">{t('prefs.delete')}</button>
      </> : null}>
      <p className="prefs__purpose">{record.key}: <strong>{record.value}</strong> <span className="prefs__meta">· {t(`prefs.subject${record.subject}`)}</span></p>
      {editing ? (
        <form
          className="account-form account-form--inline"
          onSubmit={(event) => {
            event.preventDefault();
            void onCorrect(value.trim(), polarity).then((ok) => ok && setEditing(false));
          }}
        >
          <input value={value} onChange={(e) => setValue(e.target.value)} required maxLength={200} aria-label={t('prefs.value')} />
          <select value={polarity} onChange={(e) => setPolarity(e.target.value as Polarity)} aria-label={t('prefs.polarity')}>
            {POLARITIES.map((p) => <option key={p} value={p}>{t(`prefs.polarity${p}`)}</option>)}
          </select>
          <button type="submit" className="btn btn--small" disabled={busy}>{t('prefs.save')}</button>
          <button type="button" className="btn btn--small btn--ghost" onClick={() => setEditing(false)}>{t('prefs.cancel')}</button>
        </form>
      ) : null}
    </MemoryLedgerCard>
  );
}
