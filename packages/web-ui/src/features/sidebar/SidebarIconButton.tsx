/**
 * Purpose: 36x36 circular Cindy icon button primitive for the 52px collapsed SidebarIconRail.
 * Context: Wraps Lucide 18px icons with right-aligned Tooltip, inverse active capsule, and corner attention indicators.
 * Exports/Usage: Export SidebarIconButton, SidebarIconButtonProps, and RailDotTone.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./sidebar.css.
 */
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Tooltip } from '../../components/ui/index.ts';

export type RailDotTone = 'thinking' | 'awaiting' | 'ok' | 'unread';

export interface SidebarIconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  dotTone?: RailDotTone | null;
  badge?: ReactNode;
  tooltipSide?: 'top' | 'bottom' | 'left' | 'right';
}

export function SidebarIconButton({
  icon: Icon,
  label,
  active = false,
  dotTone = null,
  badge,
  tooltipSide = 'right',
  className = '',
  disabled,
  ...rest
}: SidebarIconButtonProps) {
  const classes = [
    'mbot-rail-icon-btn',
    active ? 'mbot-rail-icon-btn--active' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  const dotClass = dotTone
    ? [
        'mbot-rail-icon-btn__dot',
        `mbot-rail-icon-btn__dot--${dotTone}`,
        dotTone === 'thinking' ? 'mbot-thinking-pulse' : '',
      ]
        .filter(Boolean)
        .join(' ')
    : '';

  return (
    <Tooltip content={label} side={tooltipSide}>
      <button
        type="button"
        aria-label={label}
        aria-current={active ? 'page' : undefined}
        disabled={disabled}
        className={classes}
        {...rest}
      >
        <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
        {badge ? <span className="mbot-rail-icon-btn__badge">{badge}</span> : null}
        {dotTone ? <span className={dotClass} aria-hidden="true" /> : null}
      </button>
    </Tooltip>
  );
}
