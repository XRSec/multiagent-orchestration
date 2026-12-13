/**
 * Purpose: Ephemeral per-conversation store for Right-Sidebar Side Question (`侧边追问`) with SSE streaming, abort, retry, and model override.
 * Context: Uses useSyncExternalStore backed by sessionStorage without touching SQLite main messages or interrupting active partner turns.
 * Exports/Usage: Export useBtwStore, submitSideQuestion, abortSideQuestion, retryLastSideQuestion, deleteSideQuestionItem, regenerateSideQuestionItem, setBtwModelOverride, clearSideQuestions, and helpers.
 * Prerequisites: React 19 (useSyncExternalStore), ../../api/btwClient.ts, ../../api/daemonClient.ts, ../../types/index.ts.
 */
import { useSyncExternalStore } from 'react';
import { streamConversationSideQuestion } from '../../api/btwClient.ts';
import { DaemonApiError } from '../../api/daemonClient.ts';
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
  readonly streamingAnswer: string;
  readonly streamingModel: string | null;
  readonly startedAtMs: number | null;
  readonly failedQuestion: string | null;
  readonly selectedModel: string | null;
  readonly error: string | null;
}

export interface BtwStoreState {
  readonly byConv: Readonly<Record<string, BtwConversationState>>;
}

export interface SubmitSideQuestionOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly model?: string | null;
}

export const EMPTY_BTW_CONVERSATION_STATE: BtwConversationState = {
  items: [],
  loading: false,
  pendingQuestion: null,
  pendingQuote: null,
  streamingAnswer: '',
  streamingModel: null,
  startedAtMs: null,
  failedQuestion: null,
  selectedModel: null,
  error: null,
};

function isValidSideQuestionResult(value: unknown): value is SideQuestionResult {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' && typeof item.conversationId === 'string' &&
    typeof item.question === 'string' && typeof item.answer === 'string' &&
    (item.model === null || typeof item.model === 'string') &&
    typeof item.durationMs === 'number' && typeof item.createdAt === 'string'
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
      if (valid.length > 0) next[convId] = { ...EMPTY_BTW_CONVERSATION_STATE, items: valid };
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
      if (convState.items.length > 0) serializable[convId] = convState.items.slice(-MAX_BTW_ITEMS_PER_CONV);
    }
    if (Object.keys(serializable).length === 0) sessionStorage.removeItem(BTW_STORAGE_KEY);
    else sessionStorage.setItem(BTW_STORAGE_KEY, JSON.stringify(serializable));
  } catch {
    // Ignore storage quota or restricted private browsing errors.
  }
}

let currentState: BtwStoreState = { byConv: readStoredByConv() };
const listeners = new Set<() => void>();
const controllersByConv = new Map<string, AbortController>();

function emit(): void { for (const listener of listeners) listener(); }

function updateConvState(conversationId: string, updater: (prev: BtwConversationState) => BtwConversationState): void {
  const prevConv = currentState.byConv[conversationId] ?? EMPTY_BTW_CONVERSATION_STATE;
  const nextConv = updater(prevConv);
  if (nextConv === prevConv) return;
  currentState = { byConv: { ...currentState.byConv, [conversationId]: nextConv } };
  emit();
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

function formatTimeoutMessage(elapsedMs?: number): string {
  const secs = elapsedMs !== undefined && elapsedMs >= 1000 ? `${Math.max(1, Math.round(elapsedMs / 1000))}s` : '';
  return secs
    ? `侧边追问超时（已等待 ${secs}），可点击「重试」或切换更快的模型`
    : '侧边追问超时，可点击「重试」或切换更快的模型';
}

function formatUnavailableModelMessage(raw: string): string {
  return raw ? `当前辅助模型不可用（${raw}），请切换模型或检查引擎配置` : '当前辅助模型不可用，请切换模型或检查引擎配置';
}

const isTimeoutError = (code: string, raw: string): boolean => code === 'TIMEOUT' || /timed?\s*out|timeout/i.test(raw);
const isNetworkError = (err: unknown, raw: string): boolean =>
  err instanceof TypeError || /failed to fetch|fetch failed|network|econnrefused/i.test(raw);
const isModelUnavailable = (code: string, raw: string): boolean =>
  code === 'NO_MODEL' || /no available source|unavailable|no model/i.test(raw);

export function localizeBtwError(err: unknown, elapsedMs?: number): string {
  const raw = err instanceof Error ? err.message.trim() : '';
  const code = err instanceof DaemonApiError ? err.code : '';
  if (isTimeoutError(code, raw)) return formatTimeoutMessage(elapsedMs);
  if (isNetworkError(err, raw)) return '网络连接失败，请确认后台服务运行正常后重试';
  if (isModelUnavailable(code, raw)) return formatUnavailableModelMessage(raw);
  if (code === 'NOT_FOUND') return '当前对话不存在或已被删除';
  return raw || '侧边追问请求失败，请稍后重试';
}

export function getBtwStoreState(): BtwStoreState { return currentState; }
export function getBtwConversationState(conversationId: string | null): BtwConversationState {
  return conversationId ? (currentState.byConv[conversationId] ?? EMPTY_BTW_CONVERSATION_STATE) : EMPTY_BTW_CONVERSATION_STATE;
}
export function subscribeBtwStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function useBtwStore(): BtwStoreState { return useSyncExternalStore(subscribeBtwStore, getBtwStoreState, getBtwStoreState); }

export function dismissBtwError(conversationId: string): void {
  const prev = currentState.byConv[conversationId];
  if (!prev || (prev.error === null && prev.failedQuestion === null)) return;
  updateConvState(conversationId, (curr) => ({ ...curr, error: null, failedQuestion: null }));
}

export function clearFailedSideQuestion(conversationId: string): void {
  dismissBtwError(conversationId);
}

export function setBtwModelOverride(conversationId: string, model: string | null): void {
  if (!conversationId) return;
  const normalized = model?.trim() || null;
  updateConvState(conversationId, (curr) => (curr.selectedModel === normalized ? curr : { ...curr, selectedModel: normalized }));
}

export function stageSideQuestionQuote(conversationId: string, quote: string): void {
  if (!conversationId) return;
  const normalized = normalizeSelectedQuoteText(quote);
  if (!normalized) return;
  updateConvState(conversationId, (curr) => (curr.pendingQuote === normalized ? curr : { ...curr, pendingQuote: normalized }));
}

export function clearSideQuestionQuote(conversationId: string): void {
  if (!conversationId) return;
  const prev = currentState.byConv[conversationId];
  if (!prev || prev.pendingQuote == null) return;
  updateConvState(conversationId, (curr) => ({ ...curr, pendingQuote: null }));
}

export function abortSideQuestion(conversationId: string): void {
  const active = controllersByConv.get(conversationId);
  if (active) { active.abort(); controllersByConv.delete(conversationId); }
  const prev = currentState.byConv[conversationId];
  if (!prev || !prev.loading) return;
  updateConvState(conversationId, (curr) => ({
    ...curr, loading: false, pendingQuestion: null, streamingAnswer: '', streamingModel: null, startedAtMs: null,
  }));
}

export function clearSideQuestions(conversationId: string): void {
  controllersByConv.get(conversationId)?.abort();
  controllersByConv.delete(conversationId);
  const prev = currentState.byConv[conversationId];
  if (!prev) return;
  if (prev.selectedModel) {
    currentState = { byConv: { ...currentState.byConv, [conversationId]: { ...EMPTY_BTW_CONVERSATION_STATE, selectedModel: prev.selectedModel } } };
  } else {
    const nextByConv = { ...currentState.byConv };
    delete nextByConv[conversationId];
    currentState = { byConv: nextByConv };
  }
  writeStoredByConv(currentState.byConv);
  emit();
}

export function deleteSideQuestionItem(conversationId: string, itemId: string): void {
  const prev = currentState.byConv[conversationId];
  if (!prev) return;
  const nextItems = prev.items.filter((item) => item.id !== itemId);
  if (nextItems.length === prev.items.length) return;
  updateConvState(conversationId, (curr) => ({ ...curr, items: nextItems }));
  writeStoredByConv(currentState.byConv);
}

function buildSideQuestionHistory(conversationId: string): SideQuestionHistoryItem[] {
  return getBtwConversationState(conversationId).items.slice(-MAX_BTW_HISTORY_ITEMS).map((e) => ({ question: e.question, answer: e.answer }));
}

function handleSideQuestionError(
  conversationId: string,
  controller: AbortController,
  question: string,
  startedAtMs: number,
  err: unknown,
): null {
  if (controller.signal.aborted || isAbortError(err)) {
    if (controllersByConv.get(conversationId) === controller) {
      updateConvState(conversationId, (prev) => ({
        ...prev, loading: false, pendingQuestion: null, streamingAnswer: '', streamingModel: null, startedAtMs: null,
      }));
    }
    return null;
  }
  const message = localizeBtwError(err, Date.now() - startedAtMs);
  updateConvState(conversationId, (prev) => ({
    ...prev, loading: false, pendingQuestion: null, streamingAnswer: '', streamingModel: null,
    startedAtMs: null, failedQuestion: question, error: message,
  }));
  return null;
}

function runStreamRequest(
  conversationId: string,
  question: string,
  effectiveModel: string | undefined,
  controller: AbortController,
  options: SubmitSideQuestionOptions,
): Promise<SideQuestionResult> {
  const history = buildSideQuestionHistory(conversationId);
  return streamConversationSideQuestion(
    conversationId,
    { question, ...(history.length > 0 ? { history } : {}), ...(effectiveModel ? { model: effectiveModel } : {}) },
    {
      baseUrl: options.baseUrl, fetch: options.fetch, signal: controller.signal,
      onMeta: (meta) => {
        if (!controller.signal.aborted) updateConvState(conversationId, (prev) => ({ ...prev, streamingModel: meta.model }));
      },
      onDelta: (delta) => {
        if (!controller.signal.aborted && delta) updateConvState(conversationId, (prev) => ({ ...prev, streamingAnswer: prev.streamingAnswer + delta }));
      },
    },
  );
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
  const startedAtMs = Date.now();
  const prevModel = getBtwConversationState(conversationId).selectedModel;
  const effectiveModel = (options.model !== undefined ? options.model : prevModel)?.trim() || undefined;
  updateConvState(conversationId, (prev) => ({
    ...prev, loading: true, pendingQuestion: question, streamingAnswer: '', streamingModel: effectiveModel ?? null,
    startedAtMs, failedQuestion: null, error: null,
  }));
  try {
    const result = await runStreamRequest(conversationId, question, effectiveModel, controller, options);
    if (controller.signal.aborted) return null;
    updateConvState(conversationId, (prev) => ({
      ...prev, items: [...prev.items, result].slice(-MAX_BTW_ITEMS_PER_CONV), loading: false,
      pendingQuestion: null, streamingAnswer: '', streamingModel: null, startedAtMs: null, failedQuestion: null, error: null,
    }));
    writeStoredByConv(currentState.byConv);
    return result;
  } catch (err) {
    return handleSideQuestionError(conversationId, controller, question, startedAtMs, err);
  } finally {
    if (controllersByConv.get(conversationId) === controller) controllersByConv.delete(conversationId);
  }
}

export function retryLastSideQuestion(
  conversationId: string,
  options: SubmitSideQuestionOptions = {},
): Promise<SideQuestionResult | null> {
  const failed = getBtwConversationState(conversationId).failedQuestion;
  if (!failed) return Promise.resolve(null);
  return submitSideQuestion(conversationId, failed, options);
}

export function regenerateSideQuestionItem(
  conversationId: string,
  itemId: string,
  options: SubmitSideQuestionOptions = {},
): Promise<SideQuestionResult | null> {
  const prev = getBtwConversationState(conversationId);
  const target = prev.items.find((item) => item.id === itemId);
  if (!target) return Promise.resolve(null);
  const nextItems = prev.items.filter((item) => item.id !== itemId);
  updateConvState(conversationId, (curr) => ({ ...curr, items: nextItems }));
  writeStoredByConv(currentState.byConv);
  return submitSideQuestion(conversationId, target.question, options);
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
