'use client';

import { ButtonHTMLAttributes } from 'react';
import { cn } from '../utils/cn';

export interface FilterTabOption<T extends string = string> {
  id: T;
  label: string;
}

export interface FilterTabGroupProps<T extends string = string> {
  ariaLabel: string;
  options: FilterTabOption<T>[];
  activeId: T;
  onSelect: (id: T) => void;
  className?: string;
}

export function FilterTabGroup<T extends string = string>({
  ariaLabel,
  options,
  activeId,
  onSelect,
  className,
}: FilterTabGroupProps<T>) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn('flex flex-wrap items-center gap-2', className)}
    >
      {options.map((option) => {
        const isSelected = activeId === option.id;
        return (
          <button
            key={option.id}
            type="button"
            role="tab"
            aria-selected={isSelected}
            onClick={() => onSelect(option.id)}
            className={cn(
              'px-4 py-2 rounded-full font-label text-label-md whitespace-nowrap shrink-0 transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-espresso cursor-pointer',
              isSelected
                ? 'bg-espresso text-ivory'
                : 'bg-light-surface-container-low text-light-on-surface-variant hover:text-espresso border border-light-outline-variant'
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export interface ToggleChipProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  pressed?: boolean;
  tone?: 'espresso' | 'burgundy';
}

export function ToggleChip({
  pressed = false,
  tone = 'espresso',
  className,
  children,
  ...props
}: ToggleChipProps) {
  const activeClass =
    tone === 'burgundy'
      ? 'bg-burgundy text-ivory border-burgundy'
      : 'bg-espresso text-ivory border-espresso';

  return (
    <button
      type="button"
      aria-pressed={pressed}
      className={cn(
        'px-3.5 py-1.5 rounded-full border font-label text-label-md whitespace-nowrap shrink-0 transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-espresso cursor-pointer',
        pressed
          ? activeClass
          : 'bg-ivory text-espresso border-light-outline-variant hover:border-espresso',
        className
      )}
      {...props}
    >
      {children}
    </button>
  );
}
