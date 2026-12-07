/**
 * Purpose: Accessible pill-track SegmentedControl for compact mode, filter, and navigation switching.
 * Context: Mirrors Cindy v8/v9 segmented-control geometry with keyboard Left/Right navigation.
 * Exports/Usage: Import SegmentedControl, SegmentedOption, and SegmentedControlProps from './SegmentedControl.tsx'.
 * Prerequisites: React 19 and src/styles/global.css segmented classes.
 */
import type { KeyboardEvent, ReactNode } from 'react';

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

export interface SegmentedControlProps<T extends string> {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (nextValue: T) => void;
  size?: 'xs' | 'sm' | 'md';
  fullWidth?: boolean;
  ariaLabel?: string;
  className?: string;
}

function stepSegmentedOption<T extends string>(
  options: readonly SegmentedOption<T>[],
  index: number,
  key: string,
): T | null {
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return null;
  const enabled = options.filter((opt) => !opt.disabled);
  if (enabled.length === 0) return null;
  const currentEnabledIndex = enabled.findIndex((opt) => opt.value === options[index]?.value);
  const delta = key === 'ArrowRight' ? 1 : -1;
  const nextIndex = (currentEnabledIndex + delta + enabled.length) % enabled.length;
  return enabled[nextIndex]!.value;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = 'sm',
  fullWidth = false,
  ariaLabel,
  className = '',
}: SegmentedControlProps<T>) {
  const containerClasses = ['mbot-segmented', `mbot-segmented--${size}`, fullWidth ? 'mbot-segmented--full' : '', className]
    .filter(Boolean)
    .join(' ');

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const next = stepSegmentedOption(options, index, event.key);
    if (next !== null) {
      event.preventDefault();
      onChange(next);
    }
  };

  return (
    <div className={containerClasses} role="tablist" aria-label={ariaLabel}>
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            className="mbot-segmented__item"
            aria-selected={selected}
            disabled={option.disabled}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
