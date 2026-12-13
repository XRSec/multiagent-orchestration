/**
 * Purpose: Lightweight pub-sub store managing pending file-line quotes attached to the composer input.
 * Context: Bridges FileViewerCodeView line selections with ComposerLinkRefStrip quote chips and prompt prefix serialization.
 * Exports/Usage: Export ComposerQuoteEntry, addQuote, removeQuote, consumeQuotes, formatQuotesPrefix, clearQuotes, useComposerQuotes.
 * Prerequisites: React 19 (useSyncExternalStore), ../file-viewer/fileViewerLineQuote.ts.
 */
import { useSyncExternalStore } from 'react';
import { serializeFileLineQuote, type FileLineQuote } from '../file-viewer/fileViewerLineQuote.ts';

export interface ComposerQuoteEntry extends FileLineQuote {
  readonly id: string;
  readonly createdAt: number;
}

const EMPTY_QUOTES: readonly ComposerQuoteEntry[] = Object.freeze([]);
let quotes: readonly ComposerQuoteEntry[] = EMPTY_QUOTES;
const listeners = new Set<() => void>();
let quoteSeq = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeComposerQuotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getComposerQuotes(): readonly ComposerQuoteEntry[] {
  return quotes;
}

export function useComposerQuotes(): readonly ComposerQuoteEntry[] {
  return useSyncExternalStore(subscribeComposerQuotes, getComposerQuotes, getComposerQuotes);
}

function isSameQuote(a: FileLineQuote, b: FileLineQuote): boolean {
  return a.path === b.path && a.startLine === b.startLine && a.endLine === b.endLine && a.snippet === b.snippet;
}

export function addQuote(quote: FileLineQuote): ComposerQuoteEntry | null {
  const cleanPath = quote.path.trim();
  if (!cleanPath) return null;
  const normalized: FileLineQuote = { ...quote, path: cleanPath };
  const duplicate = quotes.find((item) => isSameQuote(item, normalized));
  if (duplicate) return duplicate;

  quoteSeq += 1;
  const entry: ComposerQuoteEntry = {
    ...normalized,
    id: `fvq_${Date.now()}_${quoteSeq}`,
    createdAt: Date.now(),
  };
  quotes = [...quotes, entry];
  emit();
  return entry;
}

export function removeQuote(quoteId: string): boolean {
  const id = quoteId.trim();
  if (!id || quotes.length === 0) return false;
  const next = quotes.filter((item) => item.id !== id);
  if (next.length === quotes.length) return false;
  quotes = next.length === 0 ? EMPTY_QUOTES : next;
  emit();
  return true;
}

export function clearQuotes(): void {
  if (quotes.length === 0) return;
  quotes = EMPTY_QUOTES;
  emit();
}

export function consumeQuotes(): readonly ComposerQuoteEntry[] {
  if (quotes.length === 0) return EMPTY_QUOTES;
  const snapshot = quotes;
  quotes = EMPTY_QUOTES;
  emit();
  return snapshot;
}

export function formatQuotesPrefix(entries: readonly FileLineQuote[]): string {
  if (entries.length === 0) return '';
  return entries.map((entry) => serializeFileLineQuote(entry)).join('\n\n');
}
