/**
 * Purpose: Pure in-conversation Cmd/Ctrl+F search matcher, cross-node highlight range collector, navigation, and shortcut guard.
 * Context: Powers ChatSearchBar inside virtualized ScopeMessageStream across loaded and paginated historical messages.
 * Exports/Usage: Export ChatSearchMatch, MergedChatSearchMatch, ChatSearchSummary, findConversationSearchMatches, mergeScopedSearchMatches, stepSearchMatchIndex, shouldInterceptChatFindShortcut, isChatFindBlockedByOverlay, clearDomSearchHighlights, and applyDomSearchHighlights.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ../../api/scopedMessageSearchClient.ts.
 */
import type { ScopedMessageSearchMatch } from '../../api/scopedMessageSearchClient.ts';
import type { ChatMessageRecord } from '../../types/index.ts';

export interface ChatSearchMatch {
  readonly messageId: string;
  readonly occurrenceCount: number;
}

export interface MergedChatSearchMatch extends ChatSearchMatch {
  readonly rowId?: number;
  readonly loaded: boolean;
}

export interface ChatSearchSummary {
  readonly query: string;
  readonly matches: readonly ChatSearchMatch[];
  readonly totalOccurrences: number;
}

const EXCLUDED_SHORTCUT_SELECTORS = '.xterm, .mbot-fv-overlay, [data-disable-chat-find="true"]';
const OVERLAY_BLOCK_SELECTORS =
  '.mbot-cmdk-scrim, .mbot-modal-scrim, .mbot-drawer-scrim, .mbot-file-viewer-scrim, .mbot-slot-picker-popover';
const MESSAGE_TEXT_ROOT_SELECTORS =
  '.mbot-msg-bubble .mbot-md, .mbot-msg-error-card__body, .mbot-msg-system-pill, .mbot-dispatch-card__label, .mbot-dispatch-card__body';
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

export function mergeScopedSearchMatches(
  remoteMatches: readonly ScopedMessageSearchMatch[],
  localMatches: readonly ChatSearchMatch[],
  visibleMessages: readonly Pick<ChatMessageRecord, 'id' | 'rowId'>[],
): MergedChatSearchMatch[] {
  const rowById = new Map<string, number>();
  let oldestLoadedRowId: number | null = null;
  for (const msg of visibleMessages) {
    rowById.set(msg.id, msg.rowId);
    if (oldestLoadedRowId === null || msg.rowId < oldestLoadedRowId) oldestLoadedRowId = msg.rowId;
  }
  const merged: MergedChatSearchMatch[] = [];
  const seen = new Set<string>();
  for (const remote of remoteMatches) {
    if (oldestLoadedRowId !== null && remote.rowId >= oldestLoadedRowId) continue;
    if (seen.has(remote.messageId)) continue;
    seen.add(remote.messageId);
    merged.push({
      messageId: remote.messageId,
      rowId: remote.rowId,
      occurrenceCount: remote.occurrenceCount,
      loaded: false,
    });
  }
  for (const local of localMatches) {
    if (seen.has(local.messageId)) continue;
    seen.add(local.messageId);
    merged.push({
      messageId: local.messageId,
      rowId: rowById.get(local.messageId),
      occurrenceCount: local.occurrenceCount,
      loaded: true,
    });
  }
  return merged;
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
  readonly isComposing?: boolean;
  readonly defaultPrevented?: boolean;
  readonly target?: unknown;
}

export function shouldInterceptChatFindShortcut(event: FindShortcutEventLike): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  if (event.altKey || event.shiftKey) return false;
  if (!event.metaKey && !event.ctrlKey) return false;
  if (event.key.toLowerCase() !== 'f') return false;
  const target = event.target as { closest?: (sel: string) => unknown } | null | undefined;
  if (target && typeof target.closest === 'function' && target.closest(EXCLUDED_SHORTCUT_SELECTORS)) {
    return false;
  }
  return true;
}

export function isChatFindBlockedByOverlay(
  doc?: { querySelector?: (sel: string) => unknown } | null,
  activeNav?: string,
): boolean {
  if (activeNav !== undefined && activeNav !== 'chat') return true;
  if (!doc || typeof doc.querySelector !== 'function') return false;
  return Boolean(doc.querySelector(OVERLAY_BLOCK_SELECTORS));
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

interface TextSegmentSpan {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

function resolveSearchRoots(el: HTMLElement): HTMLElement[] {
  const scoped = Array.from(el.querySelectorAll<HTMLElement>(MESSAGE_TEXT_ROOT_SELECTORS));
  return scoped.length > 0 ? scoped : [el];
}

function buildTextIndexMap(roots: readonly HTMLElement[]): {
  readonly lowerText: string;
  readonly spans: readonly TextSegmentSpan[];
  readonly rawPosByLowerPos: readonly number[] | null;
} {
  const spans: TextSegmentSpan[] = [];
  const rawParts: string[] = [];
  let totalLen = 0;
  for (const root of roots) {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const txt = node as Text;
      const val = txt.textContent ?? '';
      if (val.length > 0) {
        spans.push({ node: txt, start: totalLen, end: totalLen + val.length });
        rawParts.push(val);
        totalLen += val.length;
      }
      node = walker.nextNode();
    }
  }
  const rawText = rawParts.join('');
  const lowerText = rawText.toLowerCase();
  if (lowerText.length === rawText.length) return { lowerText, spans, rawPosByLowerPos: null };
  const map: number[] = [];
  let rawCursor = 0;
  for (const ch of rawText) {
    const lowerCh = ch.toLowerCase();
    for (let i = 0; i < lowerCh.length; i += 1) map.push(rawCursor);
    rawCursor += ch.length;
  }
  map.push(rawText.length);
  return { lowerText, spans, rawPosByLowerPos: map };
}

function findSpanForOffset(spans: readonly TextSegmentSpan[], offset: number, isEnd: boolean): { node: Text; offset: number } | null {
  for (const span of spans) {
    if (isEnd ? offset <= span.end : offset < span.end) {
      return { node: span.node, offset: Math.max(0, Math.min(span.node.length, offset - span.start)) };
    }
  }
  const last = spans[spans.length - 1];
  return last ? { node: last.node, offset: last.node.length } : null;
}

function collectTextRangesInElement(el: HTMLElement, needleLower: string): Range[] {
  const doc = el.ownerDocument;
  const { lowerText, spans, rawPosByLowerPos } = buildTextIndexMap(resolveSearchRoots(el));
  if (spans.length === 0 || needleLower.length === 0) return [];
  const ranges: Range[] = [];
  let pos = 0;
  while (pos <= lowerText.length - needleLower.length) {
    const idx = lowerText.indexOf(needleLower, pos);
    if (idx === -1) break;
    const rawStart = rawPosByLowerPos ? (rawPosByLowerPos[idx] ?? idx) : idx;
    const endLower = idx + needleLower.length;
    const rawEnd = rawPosByLowerPos ? (rawPosByLowerPos[endLower] ?? rawStart + needleLower.length) : endLower;
    const startPt = findSpanForOffset(spans, rawStart, false);
    const endPt = findSpanForOffset(spans, rawEnd, true);
    if (startPt && endPt) {
      const range = doc.createRange();
      range.setStart(startPt.node, startPt.offset);
      range.setEnd(endPt.node, endPt.offset);
      ranges.push(range);
    }
    pos = endLower;
  }
  return ranges;
}

export function applyDomSearchHighlights(
  container: HTMLElement | null,
  rawQuery: string,
  activeMessageId: string | null,
): Range[] {
  const rt = getCssHighlightRuntime();
  const query = rawQuery.trim();
  if (!container || !query) {
    clearDomSearchHighlights();
    return [];
  }
  const needleLower = query.toLowerCase();
  const allRanges: Range[] = [];
  const activeRanges: Range[] = [];
  const nodes = container.querySelectorAll<HTMLElement>('[data-message-id]');
  for (const el of nodes) {
    const msgRanges = collectTextRangesInElement(el, needleLower);
    if (msgRanges.length === 0) continue;
    if (activeMessageId && el.dataset.messageId === activeMessageId) activeRanges.push(...msgRanges);
    else allRanges.push(...msgRanges);
  }
  if (!rt) return activeRanges;
  if (allRanges.length > 0) rt.highlights.set(HIGHLIGHT_NAME, new rt.Highlight(...allRanges));
  else rt.highlights.delete(HIGHLIGHT_NAME);
  if (activeRanges.length > 0) rt.highlights.set(ACTIVE_HIGHLIGHT_NAME, new rt.Highlight(...activeRanges));
  else rt.highlights.delete(ACTIVE_HIGHLIGHT_NAME);
  return activeRanges;
}
