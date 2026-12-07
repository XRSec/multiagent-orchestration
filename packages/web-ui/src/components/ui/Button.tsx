/**
 * Purpose: Pill-shaped atomic Button component aligned with Cindy button hierarchy.
 * Context: Provides primary, secondary, cta, ghost, and danger variants plus icon-only square and loading states.
 * Exports/Usage: Import Button, ButtonProps, ButtonVariant, and ButtonSize from './Button.tsx' or './index.ts'.
 * Prerequisites: React 19 and src/styles/global.css button classes.
 */
import type { ButtonHTMLAttributes, ReactNode } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'cta' | 'ghost' | 'danger';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  iconOnly?: boolean;
  loading?: boolean;
  children?: ReactNode;
}

export function Button({
  variant = 'primary',
  size = 'md',
  iconOnly = false,
  loading = false,
  disabled = false,
  type = 'button',
  className = '',
  children,
  ...rest
}: ButtonProps) {
  const classes = [
    'mbot-btn',
    `mbot-btn--${variant}`,
    `mbot-btn--${size}`,
    iconOnly ? 'mbot-btn--icon' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type={type}
      className={classes}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <span className="mbot-spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}
