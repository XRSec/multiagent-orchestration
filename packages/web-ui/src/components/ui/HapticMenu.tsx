/** Purpose: Bind the shared hold controller to React triggers and a viewport-level menu.
 * Context: Document listeners follow the active pointer without claiming native scrolling.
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
function guardRelease(doc: Document) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const clear = () => { controller.abort(); clearTimeout(timer); };
  const timer = setTimeout(clear, 650);
  doc.addEventListener('pointerdown', clear, options);
  doc.addEventListener('keydown', clear, options);
  doc.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    clear();
    event.preventDefault();
    event.stopImmediatePropagation();
  }, options);
}

function listenForDismiss(doc: Document, press: HapticLongPress, signal: AbortSignal) {
  const options = { capture: true, signal };
  doc.addEventListener('keydown', event => {
    if (event.key === 'Escape') press.cancel();
  }, options);
  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'hidden') press.cancel();
  }, options);
}

export function trackHapticPointer(doc: Document, press: HapticLongPress, event: Parameters<HapticLongPress['down']>[0]) {
  const listeners = new AbortController();
  const options = { capture: true, passive: true, signal: listeners.signal };
  press.down(event, () => {
    listeners.abort();
    if (press.consumeClick()) guardRelease(doc);
  });
  const id = press.pointerId;
  if (id === undefined) return;
  // Guard even the silent interval, before the first React state update.
  listenForDismiss(doc, press, listeners.signal);
  doc.addEventListener('contextmenu', e => e.preventDefault(), { capture: true, signal: listeners.signal });
  doc.addEventListener('pointerdown', next => {
    if (!press.isOpen && next.pointerId !== id) press.cancel();
  }, options);
  doc.addEventListener('pointermove', move => press.move(move), options);
  doc.addEventListener('pointerup', up => press.up(up), options);
  doc.addEventListener('pointercancel', cancel => press.detachPointer(cancel.pointerId), options);
}

interface GestureOptions { pressDelayMs?: number; slideThresholdPx?: number }

export function useHapticMenu(enabled: boolean, canOpen?: () => boolean, options: GestureOptions = {}) {
  const [state, setState] = useState(idleHapticState);
  const panel = useRef<HTMLDivElement>(null);
  const anchor = useRef<HapticAnchor | null>(null);
  const [press] = useState(() => new HapticLongPress({
    onChange: setState, canOpen, ...options,
    onOpenAt: ({ clientX, clientY }) => {
      const current = anchor.current;
      if (current) anchor.current = { element: current.element, x: clientX, y: clientY };
    },
    resolveItem: (x, y) => hitHapticItem(panel.current, document.elementFromPoint(x, y)),
    onSelect: (id) => selectHapticItem(panel.current, id),
  }));
  useEffect(() => () => press.cancel(), [enabled, press]);

  function onPointerDownCapture(event: ReactPointerEvent<HTMLElement>) {
    if (event.isPrimary && event.button === 0) press.consumeClick();
  }
  function onPointerDown(event: ReactPointerEvent<HTMLElement>) {
    if (!enabled) return;
    trackHapticPointer(event.currentTarget.ownerDocument, press, event);
    if (press.pointerId === undefined) return;
    anchor.current = { element: event.currentTarget, x: event.clientX, y: event.clientY };
  }
  function openAt(element: HTMLElement) {
    if (!enabled) return;
    const rect = element.getBoundingClientRect();
    anchor.current = { element, x: rect.left + rect.width / 2, y: rect.top };
    press.open();
  }
  return { state, panel, anchor, press, openAt,
    bind: { onPointerDownCapture, onPointerDown } };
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
  const blockContextMenu = (event: Event) => event.preventDefault();
  document.addEventListener('contextmenu', blockContextMenu, options);
  document.addEventListener('touchmove', blockOutside, options);
  document.addEventListener('wheel', blockOutside, options);
  return () => {
    document.removeEventListener('contextmenu', blockContextMenu, options);
    document.removeEventListener('touchmove', blockOutside, options);
    document.removeEventListener('wheel', blockOutside, options);
    if (--openLayers === 0) root.removeAttribute('data-haptic-open');
  };
}

type MaskEvent = Pick<ReactPointerEvent, 'preventDefault' | 'stopPropagation'>;

function interceptMaskEvent(event: MaskEvent) {
  event.preventDefault();
  event.stopPropagation();
}

export function hapticMaskHandlers(press: HapticLongPress, openedAt: number) {
  return {
    onPointerDown(event: MaskEvent & Pick<PointerEvent, 'pointerId' | 'isPrimary' | 'button'>) {
      if (!event.isPrimary || event.button !== 0 || event.pointerId === press.pointerId) return;
      if (Date.now() - openedAt < 120) return;
      interceptMaskEvent(event);
      press.cancel();
    },
    onClick: interceptMaskEvent,
  };
}

export function HapticLayer({ menu, kind, children }: {
  menu: BoundMenu; kind: 'send' | 'message'; children: ReactNode;
}) {
  const [openedAt] = useState(() => Date.now());
  useLayoutEffect(lockHapticBackground, []);
  useMenuPosition(menu, kind);
  const { panel, state, press } = menu;
  useLayoutEffect(() => {
    const listeners = new AbortController();
    listenForDismiss(document, press, listeners.signal);
    return () => listeners.abort();
  }, [press]);
  useLayoutEffect(() => {
    panel.current?.querySelectorAll<HTMLElement>(ITEM).forEach((item) => {
      item.classList.toggle('mbot-haptic-item--active', itemId(item) === state.activeItemId);
    });
  }, [panel, state.activeItemId]);
  return createPortal(
    <div className="mbot-haptic-layer" data-kind={kind} data-swipe-ignore="true" onContextMenu={e => e.preventDefault()}>
      <div className="mbot-haptic-mask" aria-hidden="true" {...hapticMaskHandlers(press, openedAt)} />
      <div className="mbot-haptic-viewport">
        <div ref={panel} className="mbot-haptic-panel" onClick={(event) => {
          if (event.target instanceof Element && event.target.closest(ITEM)) press.cancel();
          event.stopPropagation();
        }}>{children}</div>
      </div>
    </div>, document.body,
  );
}
