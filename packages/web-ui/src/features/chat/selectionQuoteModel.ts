/**
 * Purpose: Pure selection geometry, quote normalization, and Markdown blockquote helpers for floating selection assist.
 * Context: Shared between SelectionQuoteToolbar and RightSidebarBtwTab; zero DOM or React runtime dependencies.
 * Exports/Usage: Import constants, RectLike, SelectionFloatingAnchor, and pure geometry/quote functions from './selectionQuoteModel.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true).
 */

import { i18n } from '../../i18n/index.ts';

export const SELECTION_QUOTE_MAX_CHARS = 4_000;
export const TOOLBAR_GAP_PX = 8;
export const TOOLBAR_HEIGHT_ESTIMATE_PX = 34;
export const TOOLBAR_MIN_TOP_PX = 44;
export const TOOLBAR_EDGE_MARGIN_PX = 8;

export type RectLike = {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
};

export type SelectionFloatingAnchor = {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly placement: 'above' | 'below';
};

export function clampToolbarCoord(value: number, min: number, max: number): number {
  if (min > max) return (min + max) / 2;
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

function computeRectVerticalBounds(rects: readonly RectLike[]): { top: number; bottom: number } {
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const rect of rects) {
    top = Math.min(top, rect.top);
    bottom = Math.max(bottom, rect.bottom);
  }
  return { top, bottom };
}

export function computeFloatingAnchorFromRects(
  rects: readonly RectLike[],
  direction: 'forward' | 'backward',
  viewportHeight: number,
): Omit<SelectionFloatingAnchor, 'text'> | null {
  const validRects = rects.filter((rect) => rect.width > 0 && rect.height > 0);
  if (validRects.length === 0) return null;

  const bounds = computeRectVerticalBounds(validRects);
  const edgeRect = direction === 'forward' ? validRects[validRects.length - 1] : validRects[0];
  if (!edgeRect) return null;

  const edgeMiddleY = edgeRect.top + edgeRect.height / 2;
  const boundsMiddleY = (bounds.top + bounds.bottom) / 2;
  const canPlaceAbove = edgeRect.top - TOOLBAR_GAP_PX - TOOLBAR_HEIGHT_ESTIMATE_PX >= TOOLBAR_MIN_TOP_PX;
  const canPlaceBelow = edgeRect.bottom + TOOLBAR_GAP_PX + TOOLBAR_HEIGHT_ESTIMATE_PX <= viewportHeight;
  const placement: 'above' | 'below' =
    edgeMiddleY > boundsMiddleY && canPlaceBelow ? 'below' : canPlaceAbove ? 'above' : 'below';

  return {
    x: direction === 'forward' ? edgeRect.right : edgeRect.left,
    y: placement === 'above' ? edgeRect.top : edgeRect.bottom,
    placement,
  };
}

export function normalizeSelectedQuoteText(raw: string, maxChars = SELECTION_QUOTE_MAX_CHARS): string {
  const stripped = raw.replace(/^[\r\n]+|[\r\n]+$/g, '');
  if (!stripped.trim()) return '';
  if (stripped.length > maxChars) return `${stripped.slice(0, maxChars)}…`;
  return stripped;
}

export function formatMarkdownBlockquote(quoteText: string): string {
  const normalized = quoteText.replace(/\r\n/g, '\n');
  return normalized
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

export function appendQuotedSnippetToDraft(currentDraft: string, quoteText: string): string {
  const normalized = normalizeSelectedQuoteText(quoteText);
  if (!normalized) return currentDraft;
  const blockquote = formatMarkdownBlockquote(normalized);
  if (currentDraft.trim().length > 0) {
    return `${currentDraft.trimEnd()}\n\n${blockquote}\n\n`;
  }
  return `${blockquote}\n\n`;
}

export function formatSideQuestionWithQuote(quoteText: string, question: string): string {
  const trimmedQuestion = question.trim();
  const normalizedQuote = normalizeSelectedQuoteText(quoteText);
  if (!normalizedQuote) return trimmedQuestion;
  return `${i18n.t('chat:quote.quotedPrefix')}\n${formatMarkdownBlockquote(normalizedQuote)}\n\n${trimmedQuestion}`;
}
