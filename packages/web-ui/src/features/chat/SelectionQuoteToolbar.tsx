/**
 * Purpose: Floating selection assist toolbar ("添加到对话" and "侧边追问") anchored to user-selected message text.
 * Context: Mounted inside ScopeMessageStream; portals to document.body in browser and renders directly in SSR preview mode.
 * Exports/Usage: Import SelectionQuoteToolbar and SelectionQuoteToolbarProps from './SelectionQuoteToolbar.tsx'.
 * Prerequisites: React 19, react-dom, lucide-react, ../../store/daemonStore.ts, ../composer/composerFocusBus.ts, ../workspace-hub/*.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { MessageSquarePlus } from 'lucide-react';
import { daemonStore } from '../../store/daemonStore.ts';
import { toScopeKey } from '../../types/index.ts';
import { requestComposerFocus } from '../composer/composerFocusBus.ts';
import { stageSideQuestionQuote } from '../workspace-hub/btwStore.ts';
import { openRightSidebarTab } from '../workspace-hub/workspaceHubStore.ts';
import {
  TOOLBAR_EDGE_MARGIN_PX,
  TOOLBAR_GAP_PX,
  TOOLBAR_HEIGHT_ESTIMATE_PX,
  TOOLBAR_MIN_TOP_PX,
  appendQuotedSnippetToDraft,
  clampToolbarCoord,
  computeFloatingAnchorFromRects,
  normalizeSelectedQuoteText,
  type SelectionFloatingAnchor,
} from './selectionQuoteModel.ts';
import './selectionQuote.css';

export interface SelectionQuoteToolbarProps {
  readonly conversationId: string;
  readonly threadId: string | null;
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly disabled?: boolean;
  readonly previewAnchor?: SelectionFloatingAnchor | null;
}

const INTERACTIVE_EXCLUDE_SELECTOR = 'input, textarea, select, button, [contenteditable="true"]';
const DEFAULT_PILL_WIDTH_PX = 196;
const SSR_VIEWPORT_WIDTH_PX = 1280;
const SSR_VIEWPORT_HEIGHT_PX = 800;
const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

function nodeToElement(node: Node | null): Element | null {
  if (!node) return null;
  if (typeof Element !== 'undefined' && node instanceof Element) return node;
  return node.parentElement;
}

function isInsideInteractiveControl(node: Node | null): boolean {
  return Boolean(nodeToElement(node)?.closest(INTERACTIVE_EXCLUDE_SELECTOR));
}

function getSelectionDirection(selection: Selection): 'forward' | 'backward' {
  if (!selection.anchorNode || !selection.focusNode) return 'forward';
  if (selection.anchorNode === selection.focusNode) {
    return selection.focusOffset >= selection.anchorOffset ? 'forward' : 'backward';
  }
  const pos = selection.anchorNode.compareDocumentPosition(selection.focusNode);
  if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 'backward';
  return 'forward';
}

function hasInteractiveSelectionEndpoint(range: Range): boolean {
  const nodes: (Node | null)[] = [range.startContainer, range.endContainer, range.commonAncestorContainer];
  return nodes.some((node) => isInsideInteractiveControl(node));
}

function getValidContainerRange(container: HTMLElement | null): { sel: Selection; range: Range } | null {
  if (typeof window === 'undefined' || !container) return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const inside = container.contains(range.startContainer) && container.contains(range.endContainer);
  if (!inside || hasInteractiveSelectionEndpoint(range)) return null;
  return { sel, range };
}

const SELECTION_CHANGE_DEBOUNCE_MS = 140;
const TOOLBAR_TAP_GUARD_MS = 400;
const MOBILE_SELECTION_MAX_WIDTH_PX = 768;

export function isMobileTouchSelectionViewport(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.innerWidth <= MOBILE_SELECTION_MAX_WIDTH_PX) return true;
  return Boolean(window.matchMedia?.('(pointer: coarse)').matches);
}

function readSelectionAnchor(container: HTMLElement | null): SelectionFloatingAnchor | null {
  const active = getValidContainerRange(container);
  if (!active) return null;
  const text = normalizeSelectedQuoteText(active.sel.toString());
  if (!text) return null;
  const clientRects = Array.from(active.range.getClientRects());
  const hasPositiveRect = clientRects.some((r) => r.width > 0 && r.height > 0);
  const rects = hasPositiveRect ? clientRects : [active.range.getBoundingClientRect()];
  const floating = computeFloatingAnchorFromRects(rects, getSelectionDirection(active.sel), window.innerHeight);
  return floating ? { text, ...floating } : null;
}

function clearBrowserSelection(): void {
  if (typeof window !== 'undefined') window.getSelection()?.removeAllRanges();
}

function computeToolbarStyle(anchor: SelectionFloatingAnchor, pillWidth: number, mobileDock: boolean): CSSProperties | undefined {
  if (mobileDock) return undefined;
  const vw = typeof window !== 'undefined' ? window.innerWidth : SSR_VIEWPORT_WIDTH_PX;
  const vh = typeof window !== 'undefined' ? window.innerHeight : SSR_VIEWPORT_HEIGHT_PX;
  const halfPill = pillWidth / 2 + TOOLBAR_EDGE_MARGIN_PX;
  const left = clampToolbarCoord(anchor.x, halfPill, vw - halfPill);
  const maxTop = Math.max(TOOLBAR_MIN_TOP_PX, vh - TOOLBAR_HEIGHT_ESTIMATE_PX - TOOLBAR_GAP_PX);
  const rawTop = anchor.placement === 'above' ? anchor.y - TOOLBAR_GAP_PX : anchor.y + TOOLBAR_GAP_PX;
  const top = anchor.placement === 'above' ? Math.max(rawTop, TOOLBAR_MIN_TOP_PX) : Math.min(rawTop, maxTop);
  return {
    left: `${left}px`,
    top: `${top}px`,
    transform: anchor.placement === 'above' ? 'translate(-50%, -100%)' : 'translate(-50%, 0)',
  };
}

function attachSelectionListeners(
  containerRef: RefObject<HTMLElement | null>,
  anchorRef: RefObject<SelectionFloatingAnchor | null>,
  interactingUntilRef: RefObject<number>,
  setAnchor: (next: SelectionFloatingAnchor | null) => void,
): () => void {
  let rafId = 0;
  let debounceTimer = 0;
  const clearTimers = () => { window.cancelAnimationFrame(rafId); window.clearTimeout(debounceTimer); };
  const syncImmediate = () => {
    if (Date.now() < interactingUntilRef.current) return;
    clearTimers();
    rafId = window.requestAnimationFrame(() => setAnchor(readSelectionAnchor(containerRef.current)));
  };
  const syncDebounced = () => {
    window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => setAnchor(readSelectionAnchor(containerRef.current)), SELECTION_CHANGE_DEBOUNCE_MS);
  };
  const onSelectionChange = () => {
    if (Date.now() < interactingUntilRef.current) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) { clearTimers(); if (anchorRef.current) setAnchor(null); return; }
    syncDebounced();
  };
  const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape' && anchorRef.current) setAnchor(null); };
  document.addEventListener('mouseup', syncImmediate);
  document.addEventListener('touchend', syncImmediate, { passive: true });
  document.addEventListener('pointerup', syncImmediate, { passive: true });
  document.addEventListener('selectionchange', onSelectionChange);
  document.addEventListener('keydown', onKeyDown);
  return () => {
    clearTimers();
    document.removeEventListener('mouseup', syncImmediate);
    document.removeEventListener('touchend', syncImmediate);
    document.removeEventListener('pointerup', syncImmediate);
    document.removeEventListener('selectionchange', onSelectionChange);
    document.removeEventListener('keydown', onKeyDown);
  };
}

function useSelectionAnchorLifecycle(
  containerRef: RefObject<HTMLElement | null>,
  disabled: boolean,
) {
  const [anchor, setAnchor] = useState<SelectionFloatingAnchor | null>(null);
  const anchorRef = useRef<SelectionFloatingAnchor | null>(null);
  const interactingUntilRef = useRef(0);
  anchorRef.current = anchor;
  const markToolbarInteracting = () => { interactingUntilRef.current = Date.now() + TOOLBAR_TAP_GUARD_MS; };

  useEffect(() => {
    if (disabled) { setAnchor(null); return; }
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    return attachSelectionListeners(containerRef, anchorRef, interactingUntilRef, setAnchor);
  }, [containerRef, disabled]);

  const hasAnchor = anchor !== null;
  useEffect(() => {
    if (!hasAnchor || typeof document === 'undefined' || typeof window === 'undefined') return undefined;
    const clearOnDesktopLayout = () => { if (!isMobileTouchSelectionViewport()) setAnchor(null); };
    document.addEventListener('scroll', clearOnDesktopLayout, { capture: true, passive: true });
    window.addEventListener('resize', clearOnDesktopLayout, { passive: true });
    return () => {
      document.removeEventListener('scroll', clearOnDesktopLayout, true);
      window.removeEventListener('resize', clearOnDesktopLayout);
    };
  }, [hasAnchor]);

  return { anchor, setAnchor, markToolbarInteracting };
}

function commitAddToChatQuote(conversationId: string, threadId: string | null, quoteText: string): void {
  const scopeKey = toScopeKey(conversationId, threadId);
  const currentDraft = daemonStore.getState().draftsByScope[scopeKey] ?? '';
  daemonStore.setDraft(conversationId, threadId, appendQuotedSnippetToDraft(currentDraft, quoteText));
  requestComposerFocus(scopeKey);
  clearBrowserSelection();
}

function commitSideAskQuote(conversationId: string, quoteText: string): void {
  stageSideQuestionQuote(conversationId, quoteText);
  openRightSidebarTab('btw');
  clearBrowserSelection();
}

interface SelectionToolbarPillProps {
  readonly pillRef: RefObject<HTMLDivElement | null>;
  readonly anchor: SelectionFloatingAnchor;
  readonly pillWidth: number;
  readonly mobileDock: boolean;
  readonly showSideAsk: boolean;
  readonly onInteractStart: () => void;
  readonly onAddToChat: () => void;
  readonly onSideAsk: () => void;
}

function SelectionToolbarPill({
  pillRef, anchor, pillWidth, mobileDock, showSideAsk, onInteractStart, onAddToChat, onSideAsk,
}: SelectionToolbarPillProps) {
  const { t } = useTranslation('chat');
  const cls = mobileDock ? 'mbot-selection-toolbar mbot-selection-toolbar--mobile-dock' : 'mbot-selection-toolbar';
  return (
    <div
      ref={pillRef}
      className={cls}
      role="toolbar"
      aria-label={t('quote.toolbarAria')}
      data-testid="selection-quote-toolbar"
      onMouseDown={(e) => { onInteractStart(); e.preventDefault(); }}
      onTouchStart={onInteractStart}
      onPointerDown={(e) => { onInteractStart(); if (e.pointerType !== 'touch') e.preventDefault(); }}
      style={computeToolbarStyle(anchor, pillWidth, mobileDock)}
    >
      <button type="button" className="mbot-selection-toolbar__btn" data-testid="selection-add-to-chat-btn" onClick={onAddToChat}>
        <MessageSquarePlus size={14} aria-hidden="true" />
        <span>{t('quote.addToChat')}</span>
      </button>
      {showSideAsk ? (
        <>
          <span className="mbot-selection-toolbar__divider" aria-hidden="true" />
          <button type="button" className="mbot-selection-toolbar__btn" data-testid="selection-side-ask-btn" onClick={onSideAsk}>
            <span>{t('quote.sideAsk')}</span>
          </button>
        </>
      ) : null}
    </div>
  );
}

export function SelectionQuoteToolbar(props: SelectionQuoteToolbarProps) {
  const { conversationId, threadId, containerRef, disabled = false, previewAnchor } = props;
  const { anchor, setAnchor, markToolbarInteracting } = useSelectionAnchorLifecycle(containerRef, disabled);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const [pillWidth, setPillWidth] = useState(DEFAULT_PILL_WIDTH_PX);
  const activeAnchor = disabled ? null : (previewAnchor !== undefined ? previewAnchor : anchor);
  const mobileDock = isMobileTouchSelectionViewport();

  useIsomorphicLayoutEffect(() => {
    if (activeAnchor && pillRef.current && !mobileDock) {
      setPillWidth(pillRef.current.getBoundingClientRect().width);
    }
  }, [activeAnchor, threadId, mobileDock]);

  if (!activeAnchor) return null;

  const toolbarNode = (
    <SelectionToolbarPill
      pillRef={pillRef}
      anchor={activeAnchor}
      pillWidth={pillWidth}
      mobileDock={mobileDock}
      showSideAsk={threadId === null}
      onInteractStart={markToolbarInteracting}
      onAddToChat={() => { commitAddToChatQuote(conversationId, threadId, activeAnchor.text); setAnchor(null); }}
      onSideAsk={() => { commitSideAskQuote(conversationId, activeAnchor.text); setAnchor(null); }}
    />
  );

  return typeof document !== 'undefined' ? createPortal(toolbarNode, document.body) : toolbarNode;
}
