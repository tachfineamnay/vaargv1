'use client';

import { ButtonHTMLAttributes, ReactNode } from 'react';
import { cn } from '../utils/cn';

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'sandstone'
  | 'champagne'
  | 'burgundy'
  | 'ghost'
  | 'icon-ivory'
  | 'icon-dark'
  | 'icon-outline';

export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg' | 'icon-sm' | 'icon-md' | 'icon-lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  fullWidth?: boolean;
  isLoading?: boolean;
  leadingIcon?: ReactNode;
  trailingIcon?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'bg-espresso text-ivory hover:bg-light-secondary focus-visible:ring-espresso',
  secondary:
    'bg-ivory text-espresso border border-light-outline-variant hover:border-espresso focus-visible:ring-espresso',
  sandstone:
    'bg-light-surface-container-low text-espresso border border-light-outline-variant hover:border-champagne focus-visible:ring-espresso',
  champagne:
    'bg-champagne text-espresso hover:bg-ivory font-semibold focus-visible:ring-champagne',
  burgundy:
    'bg-burgundy text-ivory hover:bg-espresso focus-visible:ring-burgundy',
  ghost:
    'bg-transparent text-light-on-surface-variant hover:text-espresso hover:bg-light-surface-container-low focus-visible:ring-espresso',
  'icon-ivory':
    'bg-ivory text-espresso hover:bg-champagne shadow-md focus-visible:ring-champagne',
  'icon-dark':
    'bg-dark-surface-container-high text-dark-on-surface-variant hover:text-ivory focus-visible:ring-champagne',
  'icon-outline':
    'bg-light-surface-container-low border border-light-outline-variant text-espresso hover:border-espresso focus-visible:ring-espresso',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'px-3 py-1 text-label-md',
  sm: 'px-4 py-1.5 text-label-md',
  md: 'px-5 py-2.5 text-label-md',
  lg: 'px-6 py-3.5 text-label-lg',
  'icon-sm': 'w-8 h-8 p-0',
  'icon-md': 'w-9 h-9 p-0',
  'icon-lg': 'w-11 h-11 p-0',
};

export function Button({
  variant = 'primary',
  size = 'md',
  fullWidth = false,
  isLoading = false,
  leadingIcon,
  trailingIcon,
  disabled,
  className,
  children,
  type = 'button',
  ...props
}: ButtonProps) {
  const isDisabled = Boolean(disabled || isLoading);

  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={isLoading || undefined}
      className={cn(
        'inline-flex items-center justify-center gap-2 rounded-full font-label whitespace-nowrap shrink-0 transition-colors duration-state-change focus-visible:outline-none focus-visible:ring-2 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed',
        VARIANT_CLASSES[variant],
        SIZE_CLASSES[size],
        fullWidth && 'w-full',
        className
      )}
      {...props}
    >
      {isLoading ? (
        <span
          className="w-3.5 h-3.5 rounded-full border-2 border-current border-t-transparent animate-spin"
          aria-hidden="true"
        />
      ) : (
        leadingIcon
      )}
      {children}
      {!isLoading && trailingIcon}
    </button>
  );
}
