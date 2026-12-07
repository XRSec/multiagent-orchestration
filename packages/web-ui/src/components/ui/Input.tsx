/**
 * Purpose: Atomic single-line pill Input and 8px-radius multiline Textarea primitives.
 * Context: Implements Cindy input geometry (9999px pill single-line vs 8px multiline) and Focus Blue focus ring.
 * Exports/Usage: Import Input, Textarea, InputProps, TextareaProps, and InputSize from './Input.tsx' or './index.ts'.
 * Prerequisites: React 19 and src/styles/global.css input classes.
 */
import type { InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react';

export type InputSize = 'sm' | 'md' | 'lg';

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: InputSize;
  leading?: ReactNode;
  trailing?: ReactNode;
  error?: boolean;
  wrapperClassName?: string;
}

export function Input({
  size = 'md',
  leading,
  trailing,
  error = false,
  disabled = false,
  wrapperClassName = '',
  className = '',
  ...rest
}: InputProps) {
  const wrapClasses = [
    'mbot-input-wrap',
    `mbot-input-wrap--${size}`,
    error ? 'mbot-input-wrap--error' : '',
    disabled ? 'mbot-input-wrap--disabled' : '',
    wrapperClassName,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={wrapClasses}>
      {leading ? <span aria-hidden="true">{leading}</span> : null}
      <input
        className={['mbot-input-field', className].filter(Boolean).join(' ')}
        disabled={disabled}
        aria-invalid={error || undefined}
        {...rest}
      />
      {trailing ?? null}
    </div>
  );
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  error?: boolean;
}

export function Textarea({ error = false, className = '', ...rest }: TextareaProps) {
  const classes = ['mbot-textarea', error ? 'mbot-textarea--error' : '', className]
    .filter(Boolean)
    .join(' ');

  return <textarea className={classes} aria-invalid={error || undefined} {...rest} />;
}
