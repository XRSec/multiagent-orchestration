/** Purpose: Anchor desktop UnifiedModelSelector popovers outside clipped panels and clamp to viewport.
 * Context: Measures trigger bounds on mount, resize, and capture scroll so drawer/card portals never clip.
 * Exports/Usage: Export computeDesktopPopoverPosition and useAnchoredModelPopover. */
import { useLayoutEffect, type RefObject } from 'react';

type ElementRef = RefObject<HTMLDivElement | null>;

export interface DesktopPopoverAnchorRect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

export interface DesktopPopoverPosition {
  readonly left: number;
  readonly top: number | 'auto';
  readonly bottom: number | 'auto';
  readonly maxHeight: number;
}

export function computeDesktopPopoverPosition(input: {
  readonly anchorRect: DesktopPopoverAnchorRect;
  readonly popupWidth: number;
  readonly placement: 'top' | 'bottom';
  readonly align: 'left' | 'right';
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly marginPx?: number;
  readonly gapPx?: number;
  readonly flipThresholdPx?: number;
}): DesktopPopoverPosition {
  const margin = input.marginPx ?? 8;
  const gap = input.gapPx ?? 8;
  const flipThreshold = input.flipThresholdPx ?? 260;
  const vw = Math.max(240, input.viewportWidth);
  const vh = Math.max(240, input.viewportHeight);
  const width = Math.min(input.popupWidth > 0 ? input.popupWidth : 448, Math.max(200, vw - margin * 2));
  const desiredLeft = input.align === 'right' ? input.anchorRect.right - width : input.anchorRect.left;
  const left = Math.round(Math.max(margin, Math.min(vw - margin - width, desiredLeft)));
  const spaceAbove = Math.max(0, input.anchorRect.top - margin - gap);
  const spaceBelow = Math.max(0, vh - input.anchorRect.bottom - margin - gap);
  const preferTop =
    input.placement === 'top'
      ? spaceAbove >= flipThreshold || spaceAbove >= spaceBelow
      : spaceBelow < flipThreshold && spaceAbove > spaceBelow;

  if (preferTop) {
    return {
      left,
      top: 'auto',
      bottom: Math.max(margin, Math.round(vh - input.anchorRect.top + gap)),
      maxHeight: Math.max(180, Math.floor(spaceAbove)),
    };
  }
  return {
    left,
    top: Math.max(margin, Math.round(input.anchorRect.bottom + gap)),
    bottom: 'auto',
    maxHeight: Math.max(180, Math.floor(spaceBelow)),
  };
}

export function useAnchoredModelPopover(
  enabled: boolean,
  anchor: ElementRef,
  panel: ElementRef,
  placement: 'top' | 'bottom' = 'top',
  align: 'left' | 'right' = 'right',
) {
  useLayoutEffect(() => {
    const trigger = anchor.current;
    const popup = panel.current;
    if (!enabled || !trigger || !popup) return;
    const place = () => {
      const pos = computeDesktopPopoverPosition({
        anchorRect: trigger.getBoundingClientRect(),
        popupWidth: popup.offsetWidth,
        placement,
        align,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      });
      Object.assign(popup.style, {
        position: 'fixed',
        left: `${pos.left}px`,
        right: 'auto',
        top: pos.top === 'auto' ? 'auto' : `${pos.top}px`,
        bottom: pos.bottom === 'auto' ? 'auto' : `${pos.bottom}px`,
        maxHeight: `${pos.maxHeight}px`,
        overflowY: 'auto',
        zIndex: 'calc(var(--z-modal) + 10)',
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(trigger);
    observer.observe(popup);
    const footer = trigger.closest('.mbot-composer-box');
    if (footer) observer.observe(footer);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      popup.removeAttribute('style');
    };
  }, [enabled, anchor, panel, placement, align]);
}
