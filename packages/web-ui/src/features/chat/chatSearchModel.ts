/**
 * Purpose: Pure in-conversation Cmd+F search matcher, wrap-around cursor navigation, and shortcut scope guard.
 * Context: Powers ChatSearchBar inside virtualized ScopeMessageStream so WKWebView users can search full loaded history.
 * Exports/Usage: Export ChatSearchMatch, ChatSearchSummary, findConversationSearchMatches, stepSearchMatchIndex, shouldInterceptChatFindShortcut, and applyDomSearchHighlights.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import type { ChatMessageRecord } from '../../types/index.ts';

export interface ChatSearchMatch {
  readonly messageId: string;
  readonly occurrenceCount: number;
}

export interface ChatSearchSummary {
  readonly query: string;
  readonly matches: readonly ChatSearchMatch[];
  readonly totalOccurrences: number;
}

const EXCLUDED_SHORTCUT_SELECTORS = '.xterm, .mbot-fv-overlay, [data-disable-chat-find="true"]';
const HIGHLIGHT_NAME = 'mbot-chat-search';
const ACTIVE_HIGHLIGHT_NAME = 'mbot-chat-search-active';

function countOccurrences(haystackLower: string, needleLower: string): number {
  let count = 0;
  let pos = 0;
  while (pos <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needleLower.length;
  }
  return count;
}

export function findConversationSearchMatches(
  messages: readonly Pick<ChatMessageRecord, 'id' | 'content'>[],
  rawQuery: string,
): ChatSearchSummary {
  const query = rawQuery.trim();
  if (!query) return { query: '', matches: [], totalOccurrences: 0 };
  const needleLower = query.toLowerCase();
  const matches: ChatSearchMatch[] = [];
  let totalOccurrences = 0;
  for (const msg of messages) {
    const content = typeof msg.content === 'string' ? msg.content : '';
    if (!content) continue;
    const occurrenceCount = countOccurrences(content.toLowerCase(), needleLower);
    if (occurrenceCount > 0) {
      matches.push({ messageId: msg.id, occurrenceCount });
      totalOccurrences += occurrenceCount;
    }
  }
  return { query, matches, totalOccurrences };
}

export function stepSearchMatchIndex(currentIndex: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= total) return delta > 0 ? 0 : total - 1;
  return (currentIndex + delta + total) % total;
}

export interface FindShortcutEventLike {
  readonly key: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly target?: unknown;
}

export function shouldInterceptChatFindShortcut(event: FindShortcutEventLike): boolean {
  if (event.altKey || event.shiftKey) return false;
  if (!event.metaKey && !event.ctrlKey) return false;
  if (event.key.toLowerCase() !== 'f') return false;
  const target = event.target as { closest?: (sel: string) => unknown } | null | undefined;
  if (target && typeof target.closest === 'function' && target.closest(EXCLUDED_SHORTCUT_SELECTORS)) {
    return false;
  }
  return true;
}

type CssHighlightsMap = Map<string, unknown>;
type HighlightCtor = new (...ranges: Range[]) => unknown;

function getCssHighlightRuntime(): { highlights: CssHighlightsMap; Highlight: HighlightCtor } | null {
  const cssObj = (globalThis as { CSS?: { highlights?: CssHighlightsMap } }).CSS;
  const ctor = (globalThis as { Highlight?: HighlightCtor }).Highlight;
  if (!cssObj?.highlights || typeof ctor !== 'function') return null;
  return { highlights: cssObj.highlights, Highlight: ctor };
}

export function clearDomSearchHighlights(): void {
  const rt = getCssHighlightRuntime();
  if (!rt) return;
  rt.highlights.delete(HIGHLIGHT_NAME);
  rt.highlights.delete(ACTIVE_HIGHLIGHT_NAME);
}

function collectTextRangesInElement(el: HTMLElement, needleLower: string): Range[] {
  const ranges: Range[] = [];
  const doc = el.ownerDocument;
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const text = node.textContent ?? '';
    const lower = text.toLowerCase();
    let pos = 0;
    while (pos <= lower.length - needleLower.length) {
      const idx = lower.indexOf(needleLower, pos);
      if (idx === -1) break;
      const range = doc.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + needleLower.length);
      ranges.push(range);
      pos = idx + needleLower.length;
    }
    node = walker.nextNode();
  }
  return ranges;
}

export function applyDomSearchHighlights(
  container: HTMLElement | null,
  rawQuery: string,
  activeMessageId: string | null,
): void {
  const rt = getCssHighlightRuntime();
  if (!rt) return;
  const query = rawQuery.trim();
  if (!container || !query) {
    clearDomSearchHighlights();
    return;
  }
  const needleLower = query.toLowerCase();
  const allRanges: Range[] = [];
  const activeRanges: Range[] = [];
  const nodes = container.querySelectorAll<HTMLElement>('[data-message-id]');
  for (const el of nodes) {
    const msgRanges = collectTextRangesInElement(el, needleLower);
    if (msgRanges.length === 0) continue;
    if (activeMessageId && el.dataset.messageId === activeMessageId) {
      activeRanges.push(...msgRanges);
    } else {
      allRanges.push(...msgRanges);
    }
  }
  if (allRanges.length > 0) rt.highlights.set(HIGHLIGHT_NAME, new rt.Highlight(...allRanges));
  else rt.highlights.delete(HIGHLIGHT_NAME);
  if (activeRanges.length > 0) rt.highlights.set(ACTIVE_HIGHLIGHT_NAME, new rt.Highlight(...activeRanges));
  else rt.highlights.delete(ACTIVE_HIGHLIGHT_NAME);
}
