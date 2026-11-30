'use client';

import { RefObject, useState } from 'react';
import { cn } from '../utils/cn';

export interface StarterPromptOption {
  label: string;
  prompt: string;
}

export interface StickyShopperDockProps {
  isScrolled: boolean;
  isWorkspaceOpen: boolean;
  onToggleWorkspace: () => void;
  onSendMessage: (text: string) => void;
  starterPrompts: StarterPromptOption[];
  inputRef?: RefObject<HTMLInputElement | null>;
  placeholder?: string;
  fixed?: boolean;
  className?: string;
  inputLabel: string;
  toggleLabel: string;
  sendLabel: string;
  disabled?: boolean;
}

export function StickyShopperDock({
  isScrolled,
  isWorkspaceOpen,
  onToggleWorkspace,
  onSendMessage,
  starterPrompts,
  inputRef,
  placeholder = "Parlez-moi de la personne, de l'occasion ou de votre budget…",
  fixed = true,
  className,
  inputLabel, toggleLabel, sendLabel, disabled = false,
}: StickyShopperDockProps) {
  const [draft, setDraft] = useState('');
  const [isFocused, setIsFocused] = useState(false);

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (disabled) return;
    const trimmed = draft.trim();
    if (!trimmed) {
      if (!isWorkspaceOpen) onToggleWorkspace();
      return;
    }
    onSendMessage(trimmed);
    setDraft('');
  };

  const showSuggestions = isFocused || isWorkspaceOpen;
  const isAttenuated = isScrolled && !isFocused && !isWorkspaceOpen;

  return (
    <aside
      aria-label="Personal Shopper"
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsFocused(false);
        }
      }}
      className={cn(
        fixed
          ? 'fixed inset-x-0 bottom-3 sm:bottom-4 z-40 pointer-events-none px-4'
          : 'relative pointer-events-auto w-full',
        className
      )}
    >
      <div className="max-w-3xl mx-auto flex flex-col items-center gap-1.5">
        <div
          aria-hidden="true"
          className={cn(
            'hidden sm:flex items-center gap-3 w-56 justify-center transition-opacity duration-surface-enter',
            isAttenuated ? 'opacity-60' : 'opacity-100'
          )}
        >
          <span className="h-px flex-1 bg-champagne/60" />
          <svg className="w-3.5 h-3.5 text-champagne" viewBox="0 0 16 16" fill="currentColor">
            <path d="M8 0L10.2 5.8L16 8L10.2 10.2L8 16L5.8 10.2L0 8L5.8 5.8Z" />
          </svg>
          <span className="h-px flex-1 bg-champagne/60" />
        </div>

        <form
          onSubmit={handleSubmit}
          className={cn(
            'pointer-events-auto w-full rounded-xl bg-espresso/92 backdrop-blur-2xl border border-champagne/40 shadow-2xl p-2 sm:p-3 flex flex-col gap-2.5 transition-opacity duration-surface-enter hover:opacity-100 focus-within:opacity-100',
            isAttenuated ? 'opacity-82' : 'opacity-100'
          )}
        >
          <div className="flex items-center gap-2.5 sm:gap-3">
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-dark-surface-container-high border border-champagne/40 flex items-center justify-center shrink-0">
              <span
                className="material-symbols-outlined text-title-md text-dark-secondary"
                aria-hidden="true"
              >
                ✦
              </span>
            </div>
            <input
              ref={inputRef}
              id={fixed ? 'composer-input' : undefined}
              type="text"
              value={draft}
              onFocus={() => setIsFocused(true)}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={placeholder}
              aria-label={inputLabel}
              className="flex-1 bg-transparent border-none text-ivory placeholder-dark-outline font-body text-body-md sm:text-body-lg focus:ring-0 focus:outline-none min-w-0"
            />
            <button
              type="button"
              id={fixed ? 'toggle-workspace' : undefined}
              onClick={onToggleWorkspace}
              aria-label={toggleLabel}
              className="w-9 h-9 rounded-full bg-dark-surface-container-high text-dark-on-surface-variant hover:text-ivory flex items-center justify-center shrink-0 transition-colors duration-state-change cursor-pointer"
            >
              <span className="material-symbols-outlined text-title-md" aria-hidden="true">
                {isWorkspaceOpen ? '−' : '+'}
              </span>
            </button>
            <button
              type="submit"
              id={fixed ? 'send-prompt' : undefined}
              aria-label={sendLabel}
              disabled={disabled}
              className="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-champagne text-espresso hover:bg-ivory flex items-center justify-center shrink-0 transition-colors duration-state-change cursor-pointer"
            >
              <span className="material-symbols-outlined text-title-md" aria-hidden="true">
                ↑
              </span>
            </button>
          </div>

          {showSuggestions && starterPrompts.length > 0 && (
            <div className="hidden sm:flex flex-wrap items-center gap-2 pl-12">
              {starterPrompts.map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  onClick={() => {
                    setDraft(starter.prompt);
                    if (!isWorkspaceOpen) onToggleWorkspace();
                    inputRef?.current?.focus();
                  }}
                  className="px-3 py-1 rounded-full bg-dark-surface-container-high text-dark-on-surface-variant hover:text-dark-secondary font-label text-label-md transition-colors duration-state-change whitespace-nowrap cursor-pointer"
                >
                  {starter.label}
                </button>
              ))}
            </div>
          )}
        </form>
      </div>
    </aside>
  );
}
