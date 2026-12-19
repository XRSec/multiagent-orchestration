/** Purpose: Bind the shared hold controller to React triggers and a viewport-level menu.
 * Context: Captured pointers keep reporting coordinates outside their original target.
 * Usage: Spread bind on the trigger and render HapticLayer as its sibling. */
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { HapticLongPress, idleHapticState } from '../../utils/hapticLongPress.ts';
import { positionHapticMenu, type HapticAnchor } from './hapticMenuLayout.ts';
import '../../styles/hapticMenu.css';

const ITEM = 'button[data-haptic-item], button[role="menuitem"]';

function itemId(button: HTMLElement) {
  return button.dataset.hapticItem || button.id || button.textContent?.trim() || '';
}

export function hitHapticItem(panel: HTMLElement | null, target: Element | null) {
  const item = target?.closest<HTMLButtonElement>(ITEM);
  if (!item || !panel?.contains(item) || item.matches(':disabled, [aria-disabled="true"]')) return null;
  return itemId(item) || null;
}

export function selectHapticItem(panel: HTMLElement | null, id: string) {
  if (!panel) return;
  const item = Array.from(panel.querySelectorAll<HTMLButtonElement>(ITEM)).find((el) => itemId(el) === id);
  if (item && hitHapticItem(panel, item) === id) item.click();
}

// A release can retarget to the backdrop or to a newly exposed button. Ignore only that click.
function guardRelease() {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const clear = () => { controller.abort(); clearTimeout(timer); };
  const timer = setTimeout(clear, 650);
  document.addEventListener('pointerdown', clear, options);
  document.addEventListener('keydown', clear, options);
  document.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    clear();
    event.preventDefault();
    event.stopImmediatePropagation();
  }, options);
}

function useGestureGuards(press: HapticLongPress, active: boolean) {
  useLayoutEffect(() => {
    if (!active) return;
    const cancel = () => press.cancel();
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') cancel(); };
    const second = (e: PointerEvent) => {
      if (press.pointerId !== undefined && e.pointerId !== press.pointerId) cancel();
    };
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    document.addEventListener('pointerdown', second, options);
    document.addEventListener('keydown', escape, options);
    window.addEventListener('blur', cancel, options);
    return () => listeners.abort();
  }, [press, active]);
}

export function useHapticMenu(enabled: boolean, canOpen?: () => boolean) {
  const [state, setState] = useState(idleHapticState);
  const panel = useRef<HTMLDivElement>(null);
  const anchor = useRef<HapticAnchor | null>(null);
  const [press] = useState(() => new HapticLongPress({
    onChange: setState, canOpen,
    resolveItem: (x, y) => hitHapticItem(panel.current, document.elementFromPoint(x, y)),
    onSelect: (id) => selectHapticItem(panel.current, id),
  }));
  useEffect(() => () => press.cancel(), [enabled, press]);
  useGestureGuards(press, state.pressing || state.open);

  function onPointerDownCapture(event: ReactPointerEvent<HTMLElement>) {
    if (event.isPrimary && event.button === 0) press.consumeClick();
  }
  function onPointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (!enabled) return;
    press.down(event);
    if (press.pointerId === undefined) return;
    anchor.current = { element: event.currentTarget, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function onPointerMove(event: ReactPointerEvent<HTMLElement>) {
    if (press.pointerId !== event.pointerId) return;
    press.move(event);
    if (press.pointerId === undefined && event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }
  function onPointerUp(event: ReactPointerEvent<HTMLElement>) {
    // Escape may have closed the menu while the original pointer was still down.
    if (event.isPrimary && event.button === 0 && press.consumeClick()) guardRelease();
    press.up(event);
  }
  function onPointerCancel(event: ReactPointerEvent<HTMLElement>) {
    if (press.pointerId === event.pointerId) press.cancel();
  }
  function openAt(element: HTMLElement) {
    if (!enabled) return;
    const rect = element.getBoundingClientRect();
    anchor.current = { element, x: rect.left + rect.width / 2, y: rect.top };
    press.open();
  }
  return { state, panel, anchor, press, openAt,
    bind: { onPointerDownCapture, onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onLostPointerCapture: onPointerCancel } };
}

type BoundMenu = ReturnType<typeof useHapticMenu>;

function useMenuPosition(menu: BoundMenu, kind: 'send' | 'message') {
  const { panel, anchor } = menu;
  useLayoutEffect(() => {
    const position = () => {
      if (panel.current && anchor.current) positionHapticMenu(panel.current, anchor.current, kind);
    };
    position();
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    window.addEventListener('resize', position, options);
    window.addEventListener('scroll', position, { ...options, capture: true });
    window.visualViewport?.addEventListener('resize', position, options);
    window.visualViewport?.addEventListener('scroll', position, options);
    return () => listeners.abort();
  }, [panel, anchor, kind]);
}

let openLayers = 0;

export function lockHapticBackground() {
  const root = document.documentElement;
  openLayers += 1;
  root.setAttribute('data-haptic-open', 'true');
  const blockOutside = (event: Event) => {
    if (event.target instanceof Element && event.target.closest('.mbot-haptic-panel')) return;
    if (event.cancelable) event.preventDefault();
  };
  const options = { capture: true, passive: false };
  document.addEventListener('touchmove', blockOutside, options);
  document.addEventListener('wheel', blockOutside, options);
  return () => {
    document.removeEventListener('touchmove', blockOutside, options);
    document.removeEventListener('wheel', blockOutside, options);
    if (--openLayers === 0) root.removeAttribute('data-haptic-open');
  };
}

export function HapticLayer({ menu, kind, children }: {
  menu: BoundMenu; kind: 'send' | 'message'; children: ReactNode;
}) {
  useLayoutEffect(lockHapticBackground, []);
  useMenuPosition(menu, kind);
  const { panel, state, press } = menu;
  useLayoutEffect(() => {
    panel.current?.querySelectorAll<HTMLElement>(ITEM).forEach((item) => {
      item.classList.toggle('mbot-haptic-item--active', itemId(item) === state.activeItemId);
    });
  }, [panel, state.activeItemId]);
  return createPortal(
    <div className="mbot-haptic-layer" data-kind={kind} data-swipe-ignore="true">
      <div className="mbot-haptic-mask" aria-hidden="true" onClick={() => press.cancel()} />
      <div className="mbot-haptic-viewport">
        <div ref={panel} className="mbot-haptic-panel" onClick={(event) => {
          if (event.target instanceof Element && event.target.closest(ITEM)) press.cancel();
          event.stopPropagation();
        }}>{children}</div>
      </div>
    </div>, document.body,
  );
}
