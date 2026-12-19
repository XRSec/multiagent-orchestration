/** Purpose: Anchor the desktop topic picker outside the clipping sidebar.
 * Context: Keep the right edge aligned to the trigger on scroll and panel resize.
 * Usage: useAnchoredModelPopover for an open body portal. */
import { useLayoutEffect, type RefObject } from 'react';

type ElementRef = RefObject<HTMLDivElement | null>;

export function useAnchoredModelPopover(enabled: boolean, anchor: ElementRef, panel: ElementRef) {
  useLayoutEffect(() => {
    const trigger = anchor.current;
    const popup = panel.current;
    if (!enabled || !trigger || !popup) return;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const right = Math.max(8, Math.min(window.innerWidth - popup.offsetWidth - 8, window.innerWidth - rect.right));
      Object.assign(popup.style, {
        position: 'fixed', right: `${right}px`, bottom: `${window.innerHeight - rect.top + 8}px`,
        maxHeight: `${Math.max(0, rect.top - 16)}px`, overflowY: 'auto', zIndex: 'calc(var(--z-modal) + 10)',
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(trigger);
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
  }, [enabled, anchor, panel]);
}
