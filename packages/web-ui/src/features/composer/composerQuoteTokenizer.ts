/**
 * Purpose: Pure tokenizer converting Markdown blockquote selections (`> ...\n\n`) into Antigravity-style inline atomic quote chips.
 * Context: Extracted from composerTokenCodec.ts to keep T180 Lane A modules strictly under 350 lines with lossless round-trip serialization.
 * Exports/Usage: Export collectQuoteMatches and isOffsetInsideRanges from './composerQuoteTokenizer.ts'.
 * Prerequisites: Node >= 22.18 ESM (erasableSyntaxOnly: true), ./composerEditorHandle.ts.
 */
import type { ComposerChipAttrs } from './composerEditorHandle.ts';

export interface QuoteTextRange {
  readonly start: number;
  readonly end: number;
}

export interface QuoteTokenMatch extends QuoteTextRange {
  readonly attrs: ComposerChipAttrs;
}

const QUOTE_BLOCK_RE = /(?:^|(?<=\n))((?:>[ \t]?[^\n]*\n)+)\n/g;

function overlapsRanges(start: number, end: number, ranges: readonly QuoteTextRange[]): boolean {
  return ranges.some((r) => start < r.end && end > r.start);
}

function stripBlockquotePrefix(block: string): string {
  return block
    .replace(/\n$/, '')
    .split('\n')
    .map((line) => line.replace(/^>[ \t]?/, ''))
    .join('\n')
    .trim();
}

export function isOffsetInsideRanges(offset: number, ranges: readonly QuoteTextRange[]): boolean {
  return ranges.some((r) => offset >= r.start && offset < r.end);
}

/** Matches complete `> ...\n\n` blockquote snippets outside code spans/fences for inline quote chip rendering. */
export function collectQuoteMatches(
  text: string,
  codeRanges: readonly QuoteTextRange[],
  activeCursorOffset?: number,
): QuoteTokenMatch[] {
  const matches: QuoteTokenMatch[] = [];
  QUOTE_BLOCK_RE.lastIndex = 0;
  for (const match of text.matchAll(QUOTE_BLOCK_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlapsRanges(start, end, codeRanges)) continue;
    if (activeCursorOffset !== undefined && activeCursorOffset > start && activeCursorOffset < end) continue;
    const plainBody = stripBlockquotePrefix(match[1]);
    if (!plainBody) continue;
    const label = plainBody.replace(/\s+/g, ' ').trim();
    matches.push({
      start,
      end,
      attrs: {
        kind: 'quote',
        raw: text.slice(start, end),
        id: `quote-${start}`,
        label,
        description: plainBody,
      },
    });
  }
  return matches;
}
