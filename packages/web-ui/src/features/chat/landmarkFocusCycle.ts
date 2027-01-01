/**
 * Purpose: F6 / Shift+F6 landmark keyboard focus cycling across Sidebar, Main Chat/Composer, and Right Sidebar/Terminal (T3Code #54299).
 * Context: Installed by ChatTimelinePane lifecycle with clean DOM-free target resolution for Node unit tests.
 * Exports/Usage: Export resolveNextLandmarkTarget, isLandmarkVisible, isModalDialogOpen, and installLandmarkFocusCycle.
 * Prerequisites: Node >= 22.18.0 ESM (erasableSyntaxOnly: true); safe in SSR/Node without global document.
 */

export interface FocusableLandmark {
  readonly id?: string;
  readonly isConnected?: boolean;
  readonly hidden?: boolean;
  getAttribute?: (name: string) => string | null;
  contains?: (node: never) => boolean;
  focus?: (options?: { preventScroll?: boolean }) => void;
  style?: { display?: string; visibility?: string };
}

const MODAL_BLOCKER_SELECTOR =
  '.mbot-modal-scrim, .mbot-drawer-scrim, .mbot-file-viewer-scrim, .mbot-settings-overlay, [role="dialog"][aria-modal="true"]';

const FOCUSABLE_DESCENDANT_SELECTOR =
  'textarea:not(:disabled), input:not(:disabled), button:not(:disabled), [tabindex]:not([tabindex="-1"])';

function isDomElementVisible(el: Element): boolean {
  if (el.closest('[aria-hidden="true"], [hidden]')) return false;
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return true;
  const cs = window.getComputedStyle(el);
  return cs.display !== 'none' && cs.visibility !== 'hidden';
}

function hasHiddenAttrOrStyle(landmark: FocusableLandmark): boolean {
  if (landmark.getAttribute?.('aria-hidden') === 'true') return true;
  const hiddenAttr = landmark.getAttribute?.('hidden');
  if (hiddenAttr !== null && hiddenAttr !== undefined) return true;
  return landmark.style?.display === 'none' || landmark.style?.visibility === 'hidden';
}

export function isLandmarkVisible(landmark: FocusableLandmark | null | undefined): boolean {
  if (!landmark || landmark.isConnected === false || landmark.hidden === true) return false;
  if (hasHiddenAttrOrStyle(landmark)) return false;
  if (typeof Element !== 'undefined' && landmark instanceof Element) return isDomElementVisible(landmark);
  return true;
}

export function resolveNextLandmarkTarget<T extends FocusableLandmark>(
  landmarks: readonly T[],
  activeElement: unknown,
  reverse = false,
): T | null {
  const eligible = landmarks.filter(isLandmarkVisible);
  if (eligible.length === 0) return null;
  const currentIdx = activeElement
    ? eligible.findIndex((el) => el === activeElement || Boolean(el.contains?.(activeElement as never)))
    : -1;
  if (currentIdx === -1) return reverse ? eligible[eligible.length - 1] : eligible[0];
  const step = reverse ? -1 : 1;
  return eligible[(currentIdx + step + eligible.length) % eligible.length];
}

export function isModalDialogOpen(doc: Document): boolean {
  return Boolean(doc.querySelector(MODAL_BLOCKER_SELECTOR));
}

export function collectWorkbenchLandmarks(doc: Document): HTMLElement[] {
  const sidebar = doc.querySelector<HTMLElement>('.mbot-shell__sidebar');
  const splitPanes = typeof doc.querySelectorAll === 'function' ? Array.from(doc.querySelectorAll<HTMLElement>('[data-split-pane]')) : [];
  const centerPanes = splitPanes.length > 0
    ? splitPanes
    : [doc.querySelector<HTMLElement>('.mbot-shell__center') ?? doc.querySelector<HTMLElement>('.mbot-chat-pane') ?? doc.querySelector<HTMLElement>('.mbot-shell__main')];
  const rightPane = doc.querySelector<HTMLElement>('[data-testid="workspace-hub-pane"], [data-testid="right-inspector-pane-host"]');
  return [sidebar, ...centerPanes, rightPane].filter((el): el is HTMLElement => el !== null);
}

function findVisibleFocusableChild(container: HTMLElement): HTMLElement | null {
  for (const candidate of container.querySelectorAll<HTMLElement>(FOCUSABLE_DESCENDANT_SELECTOR)) {
    if (isLandmarkVisible(candidate)) return candidate;
  }
  return null;
}

function resolveLandmarkFocusElement(landmark: HTMLElement): HTMLElement {
  const selectors = landmark.matches('.mbot-shell__center, .mbot-chat-pane, [data-split-pane]')
    ? ['.mbot-composer-textarea', '.mbot-chat-stream']
    : landmark.matches('[data-testid="workspace-hub-pane"]') ? ['.xterm-helper-textarea'] : [];
  for (const selector of selectors) {
    const match = landmark.querySelector<HTMLElement>(selector);
    if (match && isLandmarkVisible(match)) return match;
  }
  return findVisibleFocusableChild(landmark) ?? landmark;
}

function focusLandmarkElement(target: HTMLElement): void {
  const focusEl = resolveLandmarkFocusElement(target);
  if (focusEl.tabIndex < 0 && !focusEl.hasAttribute('tabindex')) {
    focusEl.setAttribute('tabindex', '-1');
  }
  focusEl.focus({ preventScroll: true });
}

export function installLandmarkFocusCycle(doc?: Document): () => void {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc || typeof targetDoc.addEventListener !== 'function') return () => undefined;

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'F6' || event.defaultPrevented || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey || isModalDialogOpen(targetDoc)) return;
    const next = resolveNextLandmarkTarget(collectWorkbenchLandmarks(targetDoc), targetDoc.activeElement, event.shiftKey);
    if (!next) return;
    event.preventDefault();
    focusLandmarkElement(next);
  };

  targetDoc.addEventListener('keydown', onKeyDown);
  return () => targetDoc.removeEventListener('keydown', onKeyDown);
}
