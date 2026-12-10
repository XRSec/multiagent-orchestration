/**
 * Purpose: Floating selection assist toolbar ("添加到对话" and "侧边追问") anchored to user-selected message text.
 * Context: Mounted inside ScopeMessageStream; portals to document.body in browser and renders directly in SSR preview mode.
 * Exports/Usage: Import SelectionQuoteToolbar and SelectionQuoteToolbarProps from './SelectionQuoteToolbar.tsx'.
 * Prerequisites: React 19, react-dom, lucide-react, ../../store/daemonStore.ts, ../composer/composerFocusBus.ts, ../workspace-hub/*.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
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

function readSelectionAnchor(container: HTMLElement | null): SelectionFloatingAnchor | null {
  const active = getValidContainerRange(container);
  if (!active) return null;
  const text = normalizeSelectedQuoteText(active.sel.toString());
  if (!text) return null;
  const floating = computeFloatingAnchorFromRects(
    Array.from(active.range.getClientRects()),
    getSelectionDirection(active.sel),
    window.innerHeight,
  );
  return floating ? { text, ...floating } : null;
}

function clearBrowserSelection(): void {
  if (typeof window !== 'undefined') window.getSelection()?.removeAllRanges();
}

function computeToolbarStyle(anchor: SelectionFloatingAnchor, pillWidth: number): CSSProperties {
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

function useSelectionAnchorLifecycle(
  containerRef: RefObject<HTMLElement | null>,
  disabled: boolean,
): [SelectionFloatingAnchor | null, (next: SelectionFloatingAnchor | null) => void] {
  const [anchor, setAnchor] = useState<SelectionFloatingAnchor | null>(null);
  const anchorRef = useRef<SelectionFloatingAnchor | null>(null);
  anchorRef.current = anchor;

  useEffect(() => {
    if (disabled) {
      setAnchor(null);
      return;
    }
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    let rafId = 0;
    const onMouseUp = () => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => setAnchor(readSelectionAnchor(containerRef.current)));
    };
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if ((!sel || sel.isCollapsed) && anchorRef.current) setAnchor(null);
    };
    const clearAnchor = () => { if (anchorRef.current) setAnchor(null); };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') clearAnchor(); };
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('scroll', clearAnchor, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', clearAnchor);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('scroll', clearAnchor, true);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', clearAnchor);
    };
  }, [containerRef, disabled]);

  return [anchor, setAnchor];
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
  readonly showSideAsk: boolean;
  readonly onAddToChat: () => void;
  readonly onSideAsk: () => void;
}

function SelectionToolbarPill({
  pillRef, anchor, pillWidth, showSideAsk, onAddToChat, onSideAsk,
}: SelectionToolbarPillProps) {
  return (
    <div
      ref={pillRef}
      className="mbot-selection-toolbar"
      role="toolbar"
      aria-label="文字选中快捷操作"
      data-testid="selection-quote-toolbar"
      onMouseDown={(e) => e.preventDefault()}
      style={computeToolbarStyle(anchor, pillWidth)}
    >
      <button type="button" className="mbot-selection-toolbar__btn" data-testid="selection-add-to-chat-btn" onClick={onAddToChat}>
        <MessageSquarePlus size={14} aria-hidden="true" />
        <span>添加到对话</span>
      </button>
      {showSideAsk ? (
        <>
          <span className="mbot-selection-toolbar__divider" aria-hidden="true" />
          <button type="button" className="mbot-selection-toolbar__btn" data-testid="selection-side-ask-btn" onClick={onSideAsk}>
            <span>侧边追问</span>
          </button>
        </>
      ) : null}
    </div>
  );
}

export function SelectionQuoteToolbar(props: SelectionQuoteToolbarProps) {
  const { conversationId, threadId, containerRef, disabled = false, previewAnchor } = props;
  const [anchor, setAnchor] = useSelectionAnchorLifecycle(containerRef, disabled);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const [pillWidth, setPillWidth] = useState(DEFAULT_PILL_WIDTH_PX);
  const activeAnchor = disabled ? null : (previewAnchor !== undefined ? previewAnchor : anchor);

  useIsomorphicLayoutEffect(() => {
    if (activeAnchor && pillRef.current) {
      setPillWidth(pillRef.current.getBoundingClientRect().width);
    }
  }, [activeAnchor, threadId]);

  if (!activeAnchor) return null;

  const toolbarNode = (
    <SelectionToolbarPill
      pillRef={pillRef}
      anchor={activeAnchor}
      pillWidth={pillWidth}
      showSideAsk={threadId === null}
      onAddToChat={() => { commitAddToChatQuote(conversationId, threadId, activeAnchor.text); setAnchor(null); }}
      onSideAsk={() => { commitSideAskQuote(conversationId, activeAnchor.text); setAnchor(null); }}
    />
  );

  return typeof document !== 'undefined' ? createPortal(toolbarNode, document.body) : toolbarNode;
}
