/**
 * Purpose: Scope-keyed pub-sub store managing pending file-line quotes attached to composer inputs.
 * Context: Bridges FileViewerCodeView line selections with ComposerLinkRefStrip quote chips across split panes.
 * Exports/Usage: Export ComposerQuoteEntry, registerDefaultQuoteScopeProvider, addQuote, removeQuote, consumeQuotes, formatQuotesPrefix, clearQuotes, useComposerQuotes.
 * Prerequisites: React 19 (useSyncExternalStore), ../file-viewer/fileViewerLineQuote.ts.
 */
import { useSyncExternalStore } from 'react';
import { serializeFileLineQuote, type FileLineQuote } from '../file-viewer/fileViewerLineQuote.ts';

export interface ComposerQuoteEntry extends FileLineQuote {
  readonly id: string;
  readonly createdAt: number;
}

const DEFAULT_QUOTE_SCOPE = '__default__';
const EMPTY_QUOTES: readonly ComposerQuoteEntry[] = Object.freeze([]);
const quotesByScope = new Map<string, readonly ComposerQuoteEntry[]>();
const listeners = new Set<() => void>();
let defaultScopeProvider: (() => string | null | undefined) | null = null;
let quoteSeq = 0;

function resolveScope(scopeKey?: string | null): string {
  const explicit = scopeKey?.trim();
  if (explicit) return explicit;
  const provided = defaultScopeProvider?.()?.trim();
  return provided || DEFAULT_QUOTE_SCOPE;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function registerDefaultQuoteScopeProvider(
  provider: (() => string | null | undefined) | null,
): () => void {
  defaultScopeProvider = provider;
  return () => { if (defaultScopeProvider === provider) defaultScopeProvider = null; };
}

export function subscribeComposerQuotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getComposerQuotes(scopeKey?: string | null): readonly ComposerQuoteEntry[] {
  return quotesByScope.get(resolveScope(scopeKey)) ?? EMPTY_QUOTES;
}

export function useComposerQuotes(scopeKey?: string | null): readonly ComposerQuoteEntry[] {
  return useSyncExternalStore(
    subscribeComposerQuotes,
    () => getComposerQuotes(scopeKey),
    () => getComposerQuotes(scopeKey),
  );
}

function isSameQuote(a: FileLineQuote, b: FileLineQuote): boolean {
  return a.path === b.path && a.startLine === b.startLine && a.endLine === b.endLine && a.snippet === b.snippet;
}

export function addQuote(quote: FileLineQuote, scopeKey?: string | null): ComposerQuoteEntry | null {
  const cleanPath = quote.path.trim();
  if (!cleanPath) return null;
  const key = resolveScope(scopeKey);
  const current = quotesByScope.get(key) ?? EMPTY_QUOTES;
  const normalized: FileLineQuote = { ...quote, path: cleanPath };
  const duplicate = current.find((item) => isSameQuote(item, normalized));
  if (duplicate) return duplicate;

  quoteSeq += 1;
  const entry: ComposerQuoteEntry = { ...normalized, id: `fvq_${Date.now()}_${quoteSeq}`, createdAt: Date.now() };
  quotesByScope.set(key, [...current, entry]);
  emit();
  return entry;
}

export function removeQuote(quoteId: string, scopeKey?: string | null): boolean {
  const id = quoteId.trim();
  const key = resolveScope(scopeKey);
  const current = quotesByScope.get(key) ?? EMPTY_QUOTES;
  if (!id || current.length === 0) return false;
  const next = current.filter((item) => item.id !== id);
  if (next.length === current.length) return false;
  if (next.length === 0) quotesByScope.delete(key);
  else quotesByScope.set(key, next);
  emit();
  return true;
}

export function clearQuotes(scopeKey?: string | null): void {
  const key = resolveScope(scopeKey);
  if (!quotesByScope.has(key)) return;
  quotesByScope.delete(key);
  emit();
}

export function consumeQuotes(scopeKey?: string | null): readonly ComposerQuoteEntry[] {
  const key = resolveScope(scopeKey);
  const snapshot = quotesByScope.get(key) ?? EMPTY_QUOTES;
  if (snapshot.length === 0) return EMPTY_QUOTES;
  quotesByScope.delete(key);
  emit();
  return snapshot;
}

export function formatQuotesPrefix(entries: readonly FileLineQuote[]): string {
  if (entries.length === 0) return '';
  return entries.map((entry) => serializeFileLineQuote(entry)).join('\n\n');
}
