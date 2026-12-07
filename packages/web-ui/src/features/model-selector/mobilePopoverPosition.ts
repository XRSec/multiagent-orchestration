/**
 * Purpose: Pure viewport-clamping helper for mobile (<= 640px) UnifiedModelSelector popover positioning.
 * Context: Prevents left/right edge clipping when right-aligned triggers sit left of the Send button on phone screens.
 * Exports/Usage: Export MOBILE_POPOVER_BREAKPOINT_PX, computeMobilePopoverStyle, and isCoarsePointerViewport.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true).
 */

export const MOBILE_POPOVER_BREAKPOINT_PX = 640;

export interface AnchorRectLike {
  readonly top: number;
  readonly bottom: number;
}

export interface MobilePopoverInlineStyle {
  readonly position: 'fixed';
  readonly left: number;
  readonly right: number;
  readonly width: 'auto';
  readonly top: number | 'auto';
  readonly bottom: number | 'auto';
  readonly maxHeight: number;
}

export function computeMobilePopoverStyle(input: {
  readonly anchorRect: AnchorRectLike;
  readonly placement: 'top' | 'bottom';
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly marginPx?: number;
  readonly gapPx?: number;
}): MobilePopoverInlineStyle | undefined {
  if (input.viewportWidth > MOBILE_POPOVER_BREAKPOINT_PX) return undefined;
  const margin = input.marginPx ?? 8;
  const gap = input.gapPx ?? 8;
  const vh = Math.max(240, input.viewportHeight);
  const spaceAbove = Math.max(0, input.anchorRect.top - margin - gap);
  const spaceBelow = Math.max(0, vh - input.anchorRect.bottom - margin - gap);
  const preferTop =
    input.placement === 'top'
      ? spaceAbove >= 220 || spaceAbove >= spaceBelow
      : spaceBelow < 220 && spaceAbove > spaceBelow;

  if (preferTop) {
    const bottom = Math.max(margin, Math.min(vh - margin - 180, Math.round(vh - input.anchorRect.top + gap)));
    const maxHeight = Math.max(180, Math.floor(vh - bottom - margin));
    return { position: 'fixed', left: margin, right: margin, width: 'auto', top: 'auto', bottom, maxHeight };
  }
  const top = Math.max(margin, Math.min(vh - margin - 180, Math.round(input.anchorRect.bottom + gap)));
  const maxHeight = Math.max(180, Math.floor(vh - top - margin));
  return { position: 'fixed', left: margin, right: margin, width: 'auto', top, bottom: 'auto', maxHeight };
}

export function shouldAutoFocusSearchInput(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.innerWidth <= MOBILE_POPOVER_BREAKPOINT_PX) return false;
  if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) {
    return false;
  }
  return true;
}
