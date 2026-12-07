/**
 * Purpose: Lightweight hover and keyboard-focus Tooltip wrapper.
 * Context: Surfaces accessible labels for icon-only actions and truncated metadata.
 * Exports/Usage: Import Tooltip and TooltipProps from './Tooltip.tsx' or './index.ts'.
 * Prerequisites: React 19 and src/styles/global.css tooltip classes.
 */
import { useId, useState, type ReactNode } from 'react';

export interface TooltipProps {
  content: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  children: ReactNode;
}

export function Tooltip({ content, side = 'top', children }: TooltipProps) {
  const [visible, setVisible] = useState(false);
  const tooltipId = useId();

  return (
    <span
      className="mbot-tooltip-anchor"
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => setVisible(false)}
      onFocus={() => setVisible(true)}
      onBlur={() => setVisible(false)}
      aria-describedby={visible ? tooltipId : undefined}
    >
      {children}
      {visible ? (
        <span id={tooltipId} role="tooltip" className={`mbot-tooltip-bubble mbot-tooltip-bubble--${side}`}>
          {content}
        </span>
      ) : null}
    </span>
  );
}
