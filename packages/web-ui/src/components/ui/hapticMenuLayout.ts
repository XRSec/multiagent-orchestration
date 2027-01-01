/** Purpose: Fit a floating menu to the visible viewport and clip the spotlight to the message stream.
 * Context: Chat rows use layout containment. The portal lives outside that stacking context.
 * Usage: Position after mount and whenever the viewport or scroll offsets change. */
export interface HapticAnchor { element: HTMLElement; x: number; y: number }
type Bounds = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;
type MenuKind = 'send' | 'message';
const GAP = 8;
const FINGER_GAP = 14;

export function clipSpotlightBounds(box: Bounds, clipRect: Bounds): Bounds | null {
  const left = Math.max(box.left, clipRect.left);
  const right = Math.min(box.right, clipRect.right);
  const top = Math.max(box.top, clipRect.top);
  const bottom = Math.min(box.bottom, clipRect.bottom);
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

function clamp(value: number, max: number) {
  return Math.max(0, Math.min(value, max));
}

const MIN_SCROLLABLE_HEIGHT = 180;

function fitMessageHeight(height: number, viewportHeight: number, space: number) {
  // A scrollable panel stays on the chosen side, even if the full list would fit across the finger.
  if (space >= MIN_SCROLLABLE_HEIGHT || space >= height) return Math.min(space, viewportHeight);
  return Math.min(height, viewportHeight);
}

export function fitHapticMenu(
  kind: MenuKind, box: Bounds, viewport: Bounds, width: number, height: number, pressX: number, pressY: number,
) {
  const maxLeft = viewport.right - viewport.left - width;
  if (kind === 'send') {
    return {
      left: clamp(box.right - width - viewport.left, maxLeft),
      maxHeight: Math.max(0, box.top - viewport.top - GAP), up: true, origin: 'bottom right',
    };
  }
  const viewportHeight = Math.max(0, viewport.bottom - viewport.top);
  const x = pressX - viewport.left;
  const y = clamp(pressY - viewport.top, viewportHeight);
  const above = y - FINGER_GAP;
  const below = viewportHeight - y - FINGER_GAP;
  const up = above >= below;
  const left = clamp(x - width / 2, maxLeft);
  const maxHeight = fitMessageHeight(height, viewportHeight, up ? above : below);
  return { left, maxHeight, up, origin: `${clamp(x - left, width)}px ${up ? '100%' : '0%'}` };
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

function visibleAnchor(element: HTMLElement, box: Bounds, viewport: Bounds) {
  const stream = element.closest('.mbot-chat-stream, .mbot-thread-drawer__body');
  const clip = stream ? clipSpotlightBounds(viewport, stream.getBoundingClientRect()) : viewport;
  return clip && clipSpotlightBounds(box, clip);
}

function panelOffset(kind: MenuKind, bounds: Bounds, anchor: HapticAnchor, fit: ReturnType<typeof fitHapticMenu>) {
  const remaining = bounds.bottom - bounds.top - fit.maxHeight;
  const space = (fit.up ? anchor.y - bounds.top : bounds.bottom - anchor.y) - FINGER_GAP;
  const center = kind === 'message' && space < MIN_SCROLLABLE_HEIGHT && fit.maxHeight > space;
  return `${center ? remaining / 2 : remaining}px`;
}

export function positionHapticMenu(panel: HTMLElement, anchor: HapticAnchor, kind: MenuKind) {
  const viewport = panel.parentElement;
  const layer = viewport?.parentElement;
  if (!viewport || !layer) return;
  syncViewport(layer);
  const box = anchorBounds(anchor.element);
  const bounds = viewport.getBoundingClientRect();
  const menu = panel.firstElementChild;
  const height = menu instanceof HTMLElement ? menu.scrollHeight + menu.offsetHeight - menu.clientHeight : panel.scrollHeight;
  const fit = fitHapticMenu(kind, box, bounds, panel.offsetWidth, height, anchor.x, anchor.y);
  const offset = panelOffset(kind, bounds, anchor, fit);
  Object.assign(panel.style, {
    left: `${fit.left}px`, maxHeight: `${fit.maxHeight}px`, transformOrigin: fit.origin,
    top: fit.up ? 'auto' : offset, bottom: fit.up ? offset : 'auto',
  });
  const clippedBox = kind === 'message' ? visibleAnchor(anchor.element, box, bounds) : box;
  layer.style.setProperty('--haptic-spotlight', clippedBox ? spotlight(clippedBox, kind === 'send' ? 20 : 14) : 'none');
}
