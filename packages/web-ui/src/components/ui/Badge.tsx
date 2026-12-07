/**
 * Purpose: Non-interactive Badge and tabular CountBadge components matching Cindy pill geometry.
 * Context: Displays partner harness tags, runtime status pills, and unread message counters.
 * Exports/Usage: Import Badge, CountBadge, BadgeProps, CountBadgeProps, BadgeTone, and BadgeSize.
 * Prerequisites: React 19 and src/styles/global.css badge classes.
 */
import type { HTMLAttributes, ReactNode } from 'react';

export type BadgeTone =
  | 'neutral'
  | 'outline'
  | 'accent'
  | 'ok'
  | 'warn'
  | 'danger'
  | 'thinking'
  | 'info';

export type BadgeSize = 'xs' | 'sm' | 'md';

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
  size?: BadgeSize;
  mono?: boolean;
  children: ReactNode;
}

export function Badge({
  tone = 'neutral',
  size = 'sm',
  mono = false,
  className = '',
  children,
  ...rest
}: BadgeProps) {
  const classes = [
    'mbot-badge',
    `mbot-badge--${tone}`,
    `mbot-badge--${size}`,
    mono ? 'mbot-badge--mono' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes} {...rest}>
      {children}
    </span>
  );
}

export interface CountBadgeProps {
  count: number;
  max?: number;
  tone?: 'neutral' | 'unread';
  label: string;
  className?: string;
}

export function CountBadge({
  count,
  max = 99,
  tone = 'neutral',
  label,
  className = '',
}: CountBadgeProps) {
  if (count <= 0) return null;
  const display = count > max ? `${max}+` : String(count);
  const classes = [
    'mbot-count-badge',
    tone === 'unread' ? 'mbot-count-badge--unread' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes} title={label} aria-label={label}>
      <span aria-hidden="true">{display}</span>
    </span>
  );
}
