/** Purpose: Fit a floating menu to the visible viewport and spotlight its source.
 * Context: Chat rows use layout containment. The portal lives outside that stacking context.
 * Usage: Position after mount and whenever the viewport or scroll offsets change. */
export interface HapticAnchor { element: HTMLElement; y: number }
type Bounds = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;
type MenuKind = 'send' | 'message';
const GAP = 8;

export function fitHapticMenu(kind: MenuKind, box: Bounds, viewport: Bounds, width: number, height: number, pressY: number) {
  let above = box.top - viewport.top - GAP;
  let below = viewport.bottom - box.bottom - GAP;
  // A long reply can fill the entire screen. Keep the panel reachable from the finger.
  if (kind === 'message' && Math.max(above, below) < Math.min(height, 150)) {
    above = pressY - viewport.top - 24;
    below = viewport.bottom - pressY - 24;
  }
  const up = kind === 'send' || (below < height && above > below);
  const right = kind === 'send' || (box.left + box.right > viewport.left + viewport.right);
  const left = right ? box.right - width : box.left;
  return {
    left: Math.max(0, Math.min(left, viewport.right - width) - viewport.left),
    maxHeight: Math.max(0, up ? above : below),
    up, origin: `${up ? 'bottom' : 'top'} ${right ? 'right' : 'left'}`,
  };
}

function anchorBounds(element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  const width = element.offsetWidth;
  const height = element.offsetHeight;
  const left = rect.left + (rect.width - width) / 2;
  const top = rect.top + (rect.height - height) / 2;
  return { left, top, right: left + width, bottom: top + height };
}

function spotlight(box: Bounds, radius: number) {
  const { left: l, top: t, right: r, bottom: b } = box;
  const d = Math.min(radius, (r - l) / 2, (b - t) / 2);
  const frame = `M0 0 H${window.innerWidth} V${window.innerHeight} H0 Z`;
  const hole = `M${l + d} ${t} H${r - d} Q${r} ${t} ${r} ${t + d} V${b - d} Q${r} ${b} ${r - d} ${b} `
    + `H${l + d} Q${l} ${b} ${l} ${b - d} V${t + d} Q${l} ${t} ${l + d} ${t} Z`;
  return `path(evenodd, "${frame} ${hole}")`;
}

function syncViewport(layer: HTMLElement) {
  const visual = window.visualViewport;
  if (!visual) return;
  layer.style.setProperty('--haptic-top', `${visual.offsetTop}px`);
  layer.style.setProperty('--haptic-left', `${visual.offsetLeft}px`);
  layer.style.setProperty('--haptic-width', `${visual.width}px`);
  layer.style.setProperty('--haptic-height', `${visual.height}px`);
}

export function positionHapticMenu(panel: HTMLElement, anchor: HapticAnchor, kind: MenuKind) {
  const viewport = panel.parentElement;
  const layer = viewport?.parentElement;
  if (!viewport || !layer) return;
  syncViewport(layer);
  const box = anchorBounds(anchor.element);
  const bounds = viewport.getBoundingClientRect();
  const height = panel.firstElementChild?.scrollHeight ?? panel.scrollHeight;
  const fit = fitHapticMenu(kind, box, bounds, panel.offsetWidth, height, anchor.y);
  const offset = `${bounds.bottom - bounds.top - fit.maxHeight}px`;
  Object.assign(panel.style, {
    left: `${fit.left}px`, maxHeight: `${fit.maxHeight}px`, transformOrigin: fit.origin,
    top: fit.up ? 'auto' : offset, bottom: fit.up ? offset : 'auto',
  });
  layer.style.setProperty('--haptic-spotlight', spotlight(box, kind === 'send' ? 20 : 14));
}
