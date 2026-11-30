'use client';

import { ReactNode } from 'react';
import { cn } from '../utils/cn';

export interface SuggestedPiecePill {
  id: string;
  name: string;
  priceLabel: string;
  onSelect: () => void;
}

export interface ThreadMessageItem {
  id: string;
  role: 'user' | 'assistant';
  kicker?: string;
  text: string;
  chips?: string[];
  suggestedPieces?: SuggestedPiecePill[];
  surfaceNode?: ReactNode;
  streaming?: boolean;
}

export interface ConversationThreadProps {
  id?: string;
  messages: ThreadMessageItem[];
  surface?: 'dark' | 'light';
  isGenerating?: boolean;
  generatingLabel?: string;
  className?: string;
}

export function ConversationThread({
  id,
  messages,
  surface = 'dark',
  isGenerating = false,
  generatingLabel = 'Le Personal Shopper compose votre sélection…',
  className,
}: ConversationThreadProps) {
  const isLight = surface === 'light';

  return (
    <ol id={id} data-testid="shopper-message-list" className={cn('flex flex-col gap-3 list-none p-0 m-0', className)}>
      {messages.map((msg) => {
        const isUser = msg.role === 'user';
        return (
          <li
            key={msg.id}
            data-testid={msg.streaming ? 'shopper-streaming-message' : `shopper-msg-${msg.role}`}
            className={cn(
              isUser
                ? isLight
                  ? 'self-end max-w-[88%] lg:max-w-[90%] rounded-xl rounded-tr-sm bg-espresso text-ivory p-3.5 lg:p-4 shadow-sm'
                  : 'self-end max-w-lg rounded-lg bg-espresso border border-champagne/40 px-4 py-2.5'
                : isLight
                ? 'self-start max-w-[94%] lg:max-w-[96%] rounded-xl rounded-tl-sm bg-light-surface-container-low lg:bg-ivory border border-light-outline-variant p-3.5 lg:p-4 flex flex-col gap-2.5 lg:gap-3'
                : 'self-start max-w-xl rounded-lg bg-dark-surface-container p-3.5 flex flex-col gap-2.5'
            )}
          >
            {msg.kicker && (
              <span
                className={cn(
                  'block font-label text-label-md uppercase tracking-wider mb-1',
                  isUser
                    ? 'hidden lg:block text-dark-secondary'
                    : isLight
                    ? 'text-light-on-surface-variant'
                    : 'text-dark-secondary'
                )}
              >
                {msg.kicker}
              </span>
            )}
            <p
              className={cn(
                'font-body text-body-md leading-relaxed text-pretty whitespace-pre-wrap break-words',
                isUser ? 'text-ivory' : isLight ? 'text-espresso' : 'text-ivory'
              )}
            >
              {msg.text}
            </p>
            {msg.chips && msg.chips.length > 0 && (
              <div className="hidden lg:flex flex-wrap gap-2 pt-0.5">
                {msg.chips.map((chip) => (
                  <span
                    key={chip}
                    className={cn(
                      'px-2.5 py-1 rounded-full font-mono text-mono-sm',
                      isLight
                        ? 'bg-light-surface-container-low text-espresso'
                        : 'bg-dark-surface-container-high text-dark-secondary'
                    )}
                  >
                    {chip}
                  </span>
                ))}
              </div>
            )}
            {msg.suggestedPieces && msg.suggestedPieces.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-0.5">
                {msg.suggestedPieces.map((piece) => (
                  <button
                    key={piece.id}
                    type="button"
                    onClick={piece.onSelect}
                    className={cn(
                      'px-3 py-1 rounded-full border font-label text-label-md transition-colors cursor-pointer',
                      isLight
                        ? 'bg-light-surface-container-low border-light-outline-variant text-espresso hover:border-espresso'
                        : 'bg-dark-surface-container-high border-champagne/35 text-ivory hover:border-champagne hover:text-dark-secondary'
                    )}
                  >
                    {piece.name} · {piece.priceLabel}
                  </button>
                ))}
              </div>
            )}
            {msg.surfaceNode && <div className="pt-1">{msg.surfaceNode}</div>}
          </li>
        );
      })}

      {isGenerating && (
        <li
          role="status"
          aria-live="polite"
          className={cn(
            'self-start rounded-xl px-4 py-3 flex items-center gap-3',
            isLight
              ? 'bg-light-surface-container-low border border-light-outline-variant text-espresso'
              : 'bg-dark-surface-container text-ivory border border-champagne/25'
          )}
        >
          <span className="flex items-center gap-1" aria-hidden="true">
            <span className="w-1.5 h-1.5 rounded-full bg-champagne animate-pulse" />
            <span className="w-1.5 h-1.5 rounded-full bg-champagne animate-pulse [animation-delay:150ms]" />
            <span className="w-1.5 h-1.5 rounded-full bg-champagne animate-pulse [animation-delay:300ms]" />
          </span>
          <span className="font-body text-body-md opacity-85">{generatingLabel}</span>
        </li>
      )}
    </ol>
  );
}
