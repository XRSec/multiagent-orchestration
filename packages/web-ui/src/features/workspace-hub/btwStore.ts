/**
 * Purpose: Ephemeral per-conversation store for Right-Sidebar Side Question (`侧边追问`) backed by sessionStorage.
 * Context: Uses useSyncExternalStore without ever touching SQLite main messages or interrupting running partner turns.
 * Exports/Usage: Export useBtwStore, submitSideQuestion, clearSideQuestions, dismissBtwError, and store helpers.
 * Prerequisites: React 19 (useSyncExternalStore), ../../api/btwClient.ts, ../../types/index.ts.
 */
import { useSyncExternalStore } from 'react';
import { askConversationSideQuestion } from '../../api/btwClient.ts';
import type { SideQuestionHistoryItem, SideQuestionResult } from '../../types/index.ts';
import { normalizeSelectedQuoteText } from '../chat/selectionQuoteModel.ts';

export const BTW_STORAGE_KEY = 'mbot' + '.btwSideQuestions.v1';
export const MAX_BTW_ITEMS_PER_CONV = 24;
export const MAX_BTW_HISTORY_ITEMS = 12;

export interface BtwConversationState {
  readonly items: readonly SideQuestionResult[];
  readonly loading: boolean;
  readonly pendingQuestion: string | null;
  readonly pendingQuote?: string | null;
  readonly error: string | null;
}

export interface BtwStoreState {
  readonly byConv: Readonly<Record<string, BtwConversationState>>;
}

export interface SubmitSideQuestionOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export const EMPTY_BTW_CONVERSATION_STATE: BtwConversationState = {
  items: [],
  loading: false,
  pendingQuestion: null,
  pendingQuote: null,
  error: null,
};

function isValidSideQuestionResult(value: unknown): value is SideQuestionResult {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    typeof item.conversationId === 'string' &&
    typeof item.question === 'string' &&
    typeof item.answer === 'string' &&
    (item.model === null || typeof item.model === 'string') &&
    typeof item.durationMs === 'number' &&
    typeof item.createdAt === 'string'
  );
}

function readStoredByConv(): Record<string, BtwConversationState> {
  if (typeof sessionStorage === 'undefined') return {};
  try {
    const raw = sessionStorage.getItem(BTW_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const next: Record<string, BtwConversationState> = {};
    for (const [convId, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const valid = list.filter(isValidSideQuestionResult).slice(-MAX_BTW_ITEMS_PER_CONV);
      if (valid.length > 0) {
        next[convId] = { items: valid, loading: false, pendingQuestion: null, pendingQuote: null, error: null };
      }
    }
    return next;
  } catch {
    return {};
  }
}

function writeStoredByConv(byConv: Readonly<Record<string, BtwConversationState>>): void {
  if (typeof sessionStorage === 'undefined') return;
  try {
    const serializable: Record<string, readonly SideQuestionResult[]> = {};
    for (const [convId, convState] of Object.entries(byConv)) {
      if (convState.items.length > 0) {
        serializable[convId] = convState.items.slice(-MAX_BTW_ITEMS_PER_CONV);
      }
    }
    if (Object.keys(serializable).length === 0) {
      sessionStorage.removeItem(BTW_STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(BTW_STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // Ignore storage quota or restricted private browsing errors.
  }
}

let currentState: BtwStoreState = { byConv: readStoredByConv() };
const listeners = new Set<() => void>();
const controllersByConv = new Map<string, AbortController>();

function emit(): void {
  for (const listener of listeners) listener();
}

function updateConvState(conversationId: string, updater: (prev: BtwConversationState) => BtwConversationState): void {
  const prevConv = currentState.byConv[conversationId] ?? EMPTY_BTW_CONVERSATION_STATE;
  const nextConv = updater(prevConv);
  if (nextConv === prevConv) return;
  currentState = {
    byConv: { ...currentState.byConv, [conversationId]: nextConv },
  };
  emit();
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  return err instanceof Error && err.name === 'AbortError';
}

export function getBtwStoreState(): BtwStoreState {
  return currentState;
}

export function getBtwConversationState(conversationId: string | null): BtwConversationState {
  if (!conversationId) return EMPTY_BTW_CONVERSATION_STATE;
  return currentState.byConv[conversationId] ?? EMPTY_BTW_CONVERSATION_STATE;
}

export function subscribeBtwStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useBtwStore(): BtwStoreState {
  return useSyncExternalStore(subscribeBtwStore, getBtwStoreState, getBtwStoreState);
}

export function dismissBtwError(conversationId: string): void {
  const prev = currentState.byConv[conversationId];
  if (!prev || prev.error === null) return;
  updateConvState(conversationId, (curr) => ({ ...curr, error: null }));
}

export function stageSideQuestionQuote(conversationId: string, quote: string): void {
  if (!conversationId) return;
  const normalized = normalizeSelectedQuoteText(quote);
  if (!normalized) return;
  updateConvState(conversationId, (curr) =>
    curr.pendingQuote === normalized ? curr : { ...curr, pendingQuote: normalized },
  );
}

export function clearSideQuestionQuote(conversationId: string): void {
  if (!conversationId) return;
  const prev = currentState.byConv[conversationId];
  if (!prev || prev.pendingQuote == null) return;
  updateConvState(conversationId, (curr) => ({ ...curr, pendingQuote: null }));
}

export function clearSideQuestions(conversationId: string): void {
  const activeController = controllersByConv.get(conversationId);
  if (activeController) {
    activeController.abort();
    controllersByConv.delete(conversationId);
  }
  const hasEntry = Boolean(currentState.byConv[conversationId]);
  if (hasEntry) {
    const nextByConv = { ...currentState.byConv };
    delete nextByConv[conversationId];
    currentState = { byConv: nextByConv };
  }
  writeStoredByConv(currentState.byConv);
  if (hasEntry) emit();
}

function buildSideQuestionHistory(conversationId: string): SideQuestionHistoryItem[] {
  return getBtwConversationState(conversationId)
    .items.slice(-MAX_BTW_HISTORY_ITEMS)
    .map((entry) => ({ question: entry.question, answer: entry.answer }));
}

function handleSideQuestionError(
  conversationId: string,
  controller: AbortController,
  err: unknown,
): null {
  if (controller.signal.aborted || isAbortError(err)) {
    if (controllersByConv.get(conversationId) === controller) {
      updateConvState(conversationId, (prev) => ({ ...prev, loading: false, pendingQuestion: null }));
    }
    return null;
  }
  const message = err instanceof Error && err.message.trim() ? err.message : '侧边追问请求失败';
  updateConvState(conversationId, (prev) => ({ ...prev, loading: false, pendingQuestion: null, error: message }));
  return null;
}

export async function submitSideQuestion(
  conversationId: string,
  rawQuestion: string,
  options: SubmitSideQuestionOptions = {},
): Promise<SideQuestionResult | null> {
  const question = rawQuestion.trim();
  if (!conversationId || !question) return null;

  controllersByConv.get(conversationId)?.abort();
  const controller = new AbortController();
  controllersByConv.set(conversationId, controller);
  const history = buildSideQuestionHistory(conversationId);
  updateConvState(conversationId, (prev) => ({ ...prev, loading: true, pendingQuestion: question, error: null }));

  try {
    const result = await askConversationSideQuestion(
      conversationId,
      { question, ...(history.length > 0 ? { history } : {}) },
      { baseUrl: options.baseUrl, fetch: options.fetch, signal: controller.signal },
    );
    if (controller.signal.aborted) return null;
    updateConvState(conversationId, (prev) => ({
      ...prev,
      items: [...prev.items, result].slice(-MAX_BTW_ITEMS_PER_CONV),
      loading: false,
      pendingQuestion: null,
      error: null,
    }));
    writeStoredByConv(currentState.byConv);
    return result;
  } catch (err) {
    return handleSideQuestionError(conversationId, controller, err);
  } finally {
    if (controllersByConv.get(conversationId) === controller) {
      controllersByConv.delete(conversationId);
    }
  }
}

export function reloadBtwStoreFromStorage(): void {
  for (const controller of controllersByConv.values()) controller.abort();
  controllersByConv.clear();
  currentState = { byConv: readStoredByConv() };
  emit();
}

export function resetBtwStoreState(clearStorage = true): void {
  for (const controller of controllersByConv.values()) controller.abort();
  controllersByConv.clear();
  currentState = { byConv: {} };
  if (clearStorage) writeStoredByConv({});
  emit();
}
