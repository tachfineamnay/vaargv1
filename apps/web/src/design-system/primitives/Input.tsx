'use client';

import {
  InputHTMLAttributes,
  ReactNode,
  SelectHTMLAttributes,
  TextareaHTMLAttributes,
  useId,
} from 'react';
import { cn } from '../utils/cn';

export interface AtelierInputProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  hint?: string;
  error?: string;
  leadingIcon?: ReactNode;
  showCharCount?: boolean;
  surface?: 'ivory' | 'sandstone';
}

export function AtelierInput({
  label,
  hint,
  error,
  leadingIcon,
  showCharCount = false,
  surface = 'ivory',
  maxLength,
  value,
  id,
  className,
  ...props
}: AtelierInputProps) {
  const autoId = useId();
  const inputId = id || autoId;
  const charCount = typeof value === 'string' ? value.length : 0;

  return (
    <div className="flex flex-col gap-1.5 w-full">
      {label && (
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={inputId}
            className="font-label text-label-md text-light-on-surface-variant"
          >
            {label}
          </label>
          {showCharCount && maxLength && (
            <span className="font-mono text-mono-sm text-light-outline tabular-nums">
              {charCount}/{maxLength}
            </span>
          )}
        </div>
      )}
      <div className="relative w-full">
        {leadingIcon && (
          <span
            className="absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none text-light-outline flex items-center"
            aria-hidden="true"
          >
            {typeof leadingIcon === 'string' ? (
              <span className="material-symbols-outlined text-title-md">{leadingIcon}</span>
            ) : (
              leadingIcon
            )}
          </span>
        )}
        <input
          id={inputId}
          value={value}
          maxLength={maxLength}
          aria-invalid={Boolean(error) || undefined}
          className={cn(
            'w-full py-2.5 px-4 rounded-full border text-espresso placeholder-light-outline font-body text-body-md transition-colors focus:outline-none focus:ring-1',
            surface === 'ivory' ? 'bg-ivory' : 'bg-light-surface-container-low',
            error
              ? 'border-light-error focus:border-light-error focus:ring-light-error'
              : 'border-light-outline-variant focus:border-espresso focus:ring-espresso',
            Boolean(leadingIcon) && 'pl-10',
            className
          )}
          {...props}
        />
      </div>
      {error ? (
        <p role="alert" className="font-label text-label-md text-light-error px-1">
          {error}
        </p>
      ) : (
        hint && <p className="font-label text-label-md text-light-on-surface-variant px-1">{hint}</p>
      )}
    </div>
  );
}

export interface AtelierTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: string;
  error?: string;
}

export function AtelierTextarea({
  label,
  error,
  id,
  className,
  ...props
}: AtelierTextareaProps) {
  const autoId = useId();
  const areaId = id || autoId;

  return (
    <div className="flex flex-col gap-1.5 w-full">
      {label && (
        <label htmlFor={areaId} className="font-label text-label-md text-light-on-surface-variant">
          {label}
        </label>
      )}
      <textarea
        id={areaId}
        aria-invalid={Boolean(error) || undefined}
        className={cn(
          'w-full rounded-xl bg-light-surface-container-low border text-espresso font-body text-body-md p-3.5 placeholder-light-outline focus:outline-none focus:ring-1',
          error
            ? 'border-light-error focus:border-light-error focus:ring-light-error'
            : 'border-light-outline-variant focus:border-espresso focus:ring-espresso',
          className
        )}
        {...props}
      />
      {error && (
        <p role="alert" className="font-label text-label-md text-light-error px-1">
          {error}
        </p>
      )}
    </div>
  );
}

export interface AtelierSelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  label?: string;
}

export function AtelierSelect({ label, id, className, children, ...props }: AtelierSelectProps) {
  const autoId = useId();
  const selectId = id || autoId;

  return (
    <label
      htmlFor={selectId}
      className="inline-flex items-center gap-2 font-label text-label-md text-light-on-surface-variant"
    >
      {label && <span className="whitespace-nowrap">{label}</span>}
      <select
        id={selectId}
        className={cn(
          'px-3.5 py-2 rounded-full bg-light-surface-container-low border border-light-outline-variant text-espresso font-label text-label-md focus:border-espresso focus:outline-none cursor-pointer',
          className
        )}
        {...props}
      >
        {children}
      </select>
    </label>
  );
}

export interface AtelierChoiceControlProps {
  id?: string;
  type?: 'checkbox' | 'radio';
  name?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  sublabel?: string;
  trailingLabel?: string;
  compact?: boolean;
  className?: string;
}

export function AtelierChoiceControl({
  id,
  type = 'checkbox',
  name,
  checked,
  onChange,
  label,
  sublabel,
  trailingLabel,
  compact = false,
  className,
}: AtelierChoiceControlProps) {
  return (
    <label
      className={cn(
        'flex items-center justify-between gap-2 rounded-xl bg-ivory border cursor-pointer transition-colors',
        compact ? 'p-2.5 rounded-lg' : 'p-3.5',
        checked ? 'border-espresso' : 'border-light-outline-variant hover:border-champagne',
        className
      )}
    >
      <span className="flex items-center gap-2.5 min-w-0">
        <input
          id={id}
          type={type}
          name={name}
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          className={cn(
            'w-4 h-4 text-espresso border-light-outline-variant focus:ring-espresso shrink-0',
            type === 'checkbox' ? 'rounded' : ''
          )}
        />
        <span className="min-w-0">
          <span className="font-body text-body-md text-espresso block leading-snug">{label}</span>
          {sublabel && (
            <span className="font-label text-label-md text-light-on-surface-variant block truncate">
              {sublabel}
            </span>
          )}
        </span>
      </span>
      {trailingLabel && (
        <span className="font-mono text-mono-sm text-espresso tabular-nums shrink-0">
          {trailingLabel}
        </span>
      )}
    </label>
  );
}
