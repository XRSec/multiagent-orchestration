/**
 * Purpose: Lightweight hover and keyboard-focus Tooltip wrapper rendered via body Portal to avoid overflow clipping.
 * Context: Surfaces accessible labels for icon-only actions and truncated metadata without being clipped by scroll/overflow containers.
 * Exports/Usage: Import Tooltip and TooltipProps from './Tooltip.tsx' or './index.ts'.
 * Prerequisites: React 19, react-dom, and src/styles/global.css tooltip classes.
 */
import { useId, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface TooltipProps {
  content: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'center' | 'start' | 'end';
  children: ReactNode;
}

const GAP_PX = 6;

function buildPortalStyle(
  rect: DOMRect,
  side: NonNullable<TooltipProps['side']>,
  align: NonNullable<TooltipProps['align']>,
): CSSProperties {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  let effSide = side;
  if (side === 'top' && rect.top < 40) effSide = 'bottom';
  else if (side === 'bottom' && rect.bottom > vh - 40) effSide = 'top';
  else if (side === 'right' && rect.right > vw - 160) effSide = 'left';

  if (effSide === 'top' || effSide === 'bottom') {
    const top = effSide === 'top' ? rect.top - GAP_PX : rect.bottom + GAP_PX;
    const ty = effSide === 'top' ? '-100%' : '0%';
    const effAlign = align === 'center' && rect.left < 72 ? 'start' : align === 'center' && rect.right > vw - 72 ? 'end' : align;
    const left = effAlign === 'start' ? rect.left : effAlign === 'end' ? rect.right : rect.left + rect.width / 2;
    const tx = effAlign === 'start' ? '0%' : effAlign === 'end' ? '-100%' : '-50%';
    return { position: 'fixed', top, left, transform: `translate(${tx}, ${ty})`, bottom: 'auto', right: 'auto' };
  }
  const left = effSide === 'left' ? rect.left - GAP_PX : rect.right + GAP_PX;
  const tx = effSide === 'left' ? '-100%' : '0%';
  const top = align === 'start' ? rect.top : align === 'end' ? rect.bottom : rect.top + rect.height / 2;
  const ty = align === 'start' ? '0%' : align === 'end' ? '-100%' : '-50%';
  return { position: 'fixed', top, left, transform: `translate(${tx}, ${ty})`, bottom: 'auto', right: 'auto' };
}

export function Tooltip({ content, side = 'top', align = 'center', children }: TooltipProps) {
  const [visible, setVisible] = useState(false);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const tooltipId = useId();
  const alignClass = align !== 'center' ? ` mbot-tooltip-bubble--${side}-${align}` : '';

  const showFromElement = (el: EventTarget & HTMLSpanElement): void => {
    if (typeof el.getBoundingClientRect === 'function') setAnchorRect(el.getBoundingClientRect());
    setVisible(true);
  };

  const canPortal = typeof document !== 'undefined' && anchorRect !== null;
  const bubble = visible ? (
    <span
      id={tooltipId}
      role="tooltip"
      className={`mbot-tooltip-bubble mbot-tooltip-bubble--${side}${alignClass}`}
      style={canPortal ? buildPortalStyle(anchorRect, side, align) : undefined}
    >
      {content}
    </span>
  ) : null;

  return (
    <span
      className="mbot-tooltip-anchor"
      onMouseEnter={(e) => showFromElement(e.currentTarget)}
      onMouseLeave={() => setVisible(false)}
      onFocus={(e) => showFromElement(e.currentTarget)}
      onBlur={() => setVisible(false)}
      aria-describedby={visible ? tooltipId : undefined}
    >
      {children}
      {bubble && canPortal ? createPortal(bubble, document.body) : bubble}
    </span>
  );
}
