/**
 * Purpose: Incremental streaming Markdown block splitter, prefix AST cache, and deferred-highlighting constants.
 * Context: Prevents O(N^2) re-parsing and synchronous code tokenization storms while assistant responses stream.
 * Exports/Usage: Export splitMarkdownForStreaming, computeIncrementalSettledBlocks, CODE_HIGHLIGHT_IDLE_MS, StreamingMarkdownSplit.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true) and ./markdownParser.ts.
 */
import { parseMarkdownBlocks, type MarkdownBlock } from './markdownParser.ts';

export const CODE_HIGHLIGHT_IDLE_MS = 150;

export interface StreamingMarkdownSplit {
  readonly settledSource: string;
  readonly trailingSource: string;
  readonly hasUnclosedFence: boolean;
}

export interface SettledMarkdownCache {
  readonly settledSource: string;
  readonly blocks: readonly MarkdownBlock[];
}

function isFenceLine(trimmedLine: string): boolean {
  return trimmedLine.startsWith('```');
}

export function splitMarkdownForStreaming(content: string, streaming: boolean): StreamingMarkdownSplit {
  if (!content) return { settledSource: '', trailingSource: '', hasUnclosedFence: false };
  const normalized = content.replace(/\r\n?/g, '\n');
  if (!streaming) {
    return { settledSource: normalized, trailingSource: '', hasUnclosedFence: false };
  }

  const lines = normalized.split('\n');
  let inFence = false;
  let lastSafeSplitIdx = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (isFenceLine(trimmed)) {
      const wasInFence = inFence;
      inFence = !inFence;
      if (wasInFence) lastSafeSplitIdx = i + 1;
      continue;
    }
    if (!inFence && trimmed.length === 0) {
      lastSafeSplitIdx = i + 1;
    }
  }

  const settledSource = lastSafeSplitIdx > 0 ? lines.slice(0, lastSafeSplitIdx).join('\n') : '';
  const trailingSource = lastSafeSplitIdx < lines.length ? lines.slice(lastSafeSplitIdx).join('\n') : '';
  return { settledSource, trailingSource, hasUnclosedFence: inFence };
}

export function computeIncrementalSettledBlocks(
  settledSource: string,
  prevCache: SettledMarkdownCache | null,
): SettledMarkdownCache {
  if (!settledSource) return { settledSource: '', blocks: [] };
  if (prevCache && prevCache.settledSource === settledSource) return prevCache;

  if (
    prevCache &&
    prevCache.settledSource.length > 0 &&
    settledSource.startsWith(prevCache.settledSource) &&
    settledSource[prevCache.settledSource.length] === '\n'
  ) {
    const delta = settledSource.slice(prevCache.settledSource.length + 1);
    if (!delta) return { settledSource, blocks: prevCache.blocks };
    const appended = parseMarkdownBlocks(delta);
    return { settledSource, blocks: [...prevCache.blocks, ...appended] };
  }

  return { settledSource, blocks: parseMarkdownBlocks(settledSource) };
}
