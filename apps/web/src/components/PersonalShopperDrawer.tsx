'use client';

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from 'react';
import { A2UiSurfaceRenderer } from './A2UiSurfaceRenderer';
import { CartProposals } from './CartProposals';
import { ConversationThread } from '../design-system/conversational/ConversationThread';
import { useOptionalPersonalShopper } from './PersonalShopperProvider';
import { useOptionalSession } from './SessionProvider';
import { useCommerceI18n } from './useCommerceI18n';

export function PersonalShopperTrigger({ editorial = false }: { editorial?: boolean } = {}): ReactElement | null {
  const shopper = useOptionalPersonalShopper();
  const { t } = useCommerceI18n();
  if (!shopper) return null;

  return (
    <button
      type="button"
      className={`shopper-trigger ${editorial ? 'shopper-trigger--editorial' : ''} ${shopper.isOpen ? 'shopper-trigger--active' : ''}`}
      data-testid="shopper-trigger"
      aria-label={t('shopper.trigger')}
      aria-expanded={shopper.isOpen}
      aria-controls="vaarg-personal-shopper-drawer"
      onClick={() => shopper.toggle()}
    >
      <span className="shopper-trigger__dot" aria-hidden="true">{editorial ? "✧" : null}</span>
      <span>{t('shopper.trigger')}</span>
      {shopper.isStreaming ? (
        <span className="shopper-trigger__pulse" aria-hidden="true" />
      ) : null}
    </button>
  );
}

export function PersonalShopperDrawer({ embedded = false }: { embedded?: boolean } = {}): ReactElement | null {
  const shopper = useOptionalPersonalShopper();
  const sessionState = useOptionalSession();
  const { t } = useCommerceI18n();
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);

  const isOpen = shopper?.isOpen ?? false;

  useEffect(() => {
    if (!isOpen || embedded) return;
    inputRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        shopper?.close();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, shopper, embedded]);

  useEffect(() => {
    if (!isOpen) return;
    feedEndRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'end' });
  }, [
    isOpen, embedded,
    shopper?.messages.length,
    shopper?.streamingText,
    shopper?.a2uiMessages.length,
  ]);

  if (!shopper) {
    return embedded ? <div className="shopper-banner" role="status"><p>{t('shopper.unavailableRuntime')}</p><a href="/products" className="btn btn--ghost">{t('nav.products')}</a></div> : null;
  }
  if (embedded ? isOpen : !isOpen) {
    return null;
  }

  const sessionId =
    sessionState?.view === 'active' ? (sessionState.session?.sessionId ?? '') : '';

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed || shopper.isStreaming || shopper.isStarting) return;
    setDraft('');
    void shopper.sendPrompt(trimmed);
  };

  const onTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      const trimmed = draft.trim();
      if (!trimmed || shopper.isStreaming || shopper.isStarting) return;
      setDraft('');
      void shopper.sendPrompt(trimmed);
    }
  };

  const compositionProposals = shopper.proposals.filter(
    (p) => p.proposalType === 'experience_composition',
  );

  return (
    <aside
      id={embedded ? undefined : "vaarg-personal-shopper-drawer"}
      className={embedded ? "shopper-drawer shopper-drawer--embedded" : "shopper-drawer"}
      data-testid="personal-shopper-drawer"
      role={embedded ? "region" : "dialog"}
      aria-modal={embedded ? undefined : "false"}
      aria-label={t('shopper.title')}
    >
      <header className="shopper-drawer__header">
        <div>
          <h2 className="shopper-drawer__title">{t('shopper.title')}</h2>
          <p className="shopper-drawer__subtitle">{t('shopper.subtitle')}</p>
        </div>
        <div className="shopper-drawer__header-actions">
          {sessionId ? (
            <button
              type="button"
              className="btn btn--ghost shopper-drawer__icon-btn"
              data-testid="shopper-new-conversation"
              disabled={shopper.isStarting}
              onClick={() => void shopper.startNewConversation()}
            >
              {t('shopper.newConversation')}
            </button>
          ) : null}
          {!embedded ? <button
            type="button"
            className="btn btn--ghost shopper-drawer__icon-btn"
            data-testid="shopper-close"
            aria-label={t('shopper.close')}
            onClick={() => shopper.close()}
          >
            ✕
          </button> : null}
        </div>
      </header>

      <div className="shopper-drawer__body" aria-live="polite">
        {!sessionId ? (
          <div className="shopper-banner" data-testid="shopper-session-required">
            <p>{t('shopper.sessionRequired')}</p>
            {sessionState ? (
              <button
                type="button"
                className="btn"
                onClick={() => void sessionState.bootstrap()}
              >
                {t('prefs.createSession')}
              </button>
            ) : null}
          </div>
        ) : (
          <>
            {shopper.messages.length === 0 && !shopper.isStreaming ? (
              <p className="shopper-empty" data-testid="shopper-empty-hint">
                {t('shopper.emptyHint')}
              </p>
            ) : null}

            <ConversationThread surface="light" messages={[
              ...shopper.messages.map((msg) => ({ id: `${msg.sequence}-${msg.messageId}`, role: msg.role, text: msg.content })),
              ...(shopper.streamingText ? [{ id: 'streaming', role: 'assistant' as const, text: shopper.streamingText, streaming: true }] : []),
            ]} />

            {shopper.activeSteps.length > 0 ? (
              <div className="shopper-steps" data-testid="shopper-active-steps">
                {shopper.activeSteps.map((step) => (
                  <span key={step} className="chip shopper-step-chip">
                    {step}
                  </span>
                ))}
              </div>
            ) : (shopper.isStreaming || shopper.isStarting) && !shopper.streamingText ? (
              <p className="shopper-status" data-testid="shopper-streaming-status">
                {t('shopper.streaming')}
              </p>
            ) : null}

            {shopper.isReconnecting ? (
              <p className="shopper-status" data-testid="shopper-reconnecting">
                {t('shopper.reconnecting')}
              </p>
            ) : null}

            {shopper.resyncedNotice ? (
              <p className="shopper-status" data-testid="shopper-resynced">
                {t('shopper.resynced')}
              </p>
            ) : null}

            {shopper.a2uiMessages.length > 0 ? (
              <div className="shopper-a2ui" data-testid="shopper-a2ui-container">
                <A2UiSurfaceRenderer
                  sessionId={sessionId}
                  messages={shopper.a2uiMessages}
                  compact
                  onAction={(env) => void shopper.handleA2UiAction(env)}
                />
              </div>
            ) : null}

            {compositionProposals.length > 0 ? (
              <div className="shopper-proposals" data-testid="shopper-proposals">
                {compositionProposals.map((prop) => (
                  <div key={prop.proposalId} className="shopper-proposal-card">
                    {prop.status === 'applied' ? (
                      <span className="badge badge--in">{t('shopper.publishedBadge')}</span>
                    ) : prop.status === 'stale' ? (
                      <span className="shopper-proposal-stale">
                        {t('shopper.staleProposal')}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn shopper-publish-btn"
                        data-testid="shopper-publish-proposal"
                        onClick={() =>
                          void shopper.publishProposal(
                            prop.runId,
                            prop.proposalId,
                            prop.contextVersion,
                          )
                        }
                      >
                        {t('shopper.publishProposal')}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ) : null}

            <details className="shopper-commercial">
              <summary>{t('cart.proposals')}</summary>
              <CartProposals />
            </details>

            {shopper.runtimeUnavailable ? (
              <div
                className="shopper-banner shopper-banner--muted"
                data-testid="shopper-runtime-unavailable"
              >
                {t('shopper.unavailableRuntime')}
              </div>
            ) : null}

            {shopper.actionNotice ? (
              <div className="shopper-banner shopper-banner--muted" data-testid="shopper-action-notice">
                {shopper.actionNotice}
              </div>
            ) : null}

            {shopper.errorBanner ? (
              <div className="shopper-banner shopper-banner--error" data-testid="shopper-error">
                {shopper.errorBanner}
              </div>
            ) : null}

            <div ref={feedEndRef} />
          </>
        )}
      </div>

      {sessionId ? (
        <form className="shopper-drawer__composer" onSubmit={onSubmit}>
          <label htmlFor={embedded ? "salon-prompt-input" : "shopper-prompt-input"} className="sr-only">
            {t('shopper.inputLabel')}
          </label>
          <textarea
            id={embedded ? "salon-prompt-input" : "shopper-prompt-input"}
            ref={inputRef}
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onTextareaKeyDown}
            placeholder={t('shopper.placeholder')}
            disabled={shopper.isStreaming || shopper.isStarting}
            data-testid="shopper-input"
          />
          <div className="shopper-drawer__composer-actions">
            {shopper.isStreaming ? (
              <button
                type="button"
                className="btn btn--ghost"
                data-testid="shopper-stop"
                onClick={() => void shopper.stopActiveRun()}
              >
                {t('shopper.stop')}
              </button>
            ) : (
              <button
                type="submit"
                className="btn"
                disabled={shopper.isStarting || !draft.trim()}
                data-testid="shopper-send"
              >
                {t('shopper.send')}
              </button>
            )}
          </div>
        </form>
      ) : null}
    </aside>
  );
}
