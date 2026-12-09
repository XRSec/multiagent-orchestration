/**
 * Purpose: Accessible 36x20 binary Switch primitive following Cindy Focus Blue active-track styling.
 * Context: Used for routine enabled/silent toggles, conversation keepAlive, and theme toggles.
 * Exports/Usage: Import Switch and SwitchProps from './Switch.tsx' or './index.ts'.
 * Prerequisites: React 19 and src/styles/global.css switch classes.
 */
import { useId, type ReactNode } from 'react';

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: ReactNode;
  id?: string;
  ariaLabel?: string;
  'data-testid'?: string;
}

export function Switch({
  checked,
  onCheckedChange,
  disabled = false,
  label,
  id,
  ariaLabel,
  'data-testid': testId,
}: SwitchProps) {
  const generatedId = useId();
  const controlId = id ?? generatedId;

  const button = (
    <button
      id={controlId}
      type="button"
      role="switch"
      className="mbot-switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      data-testid={testId}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
    >
      <span className="mbot-switch__thumb" aria-hidden="true" />
    </button>
  );

  if (!label) return button;

  return (
    <label htmlFor={controlId} className="mbot-switch-row">
      {button}
      <span style={{ fontSize: 13 }}>{label}</span>
    </label>
  );
}
