/**
 * Purpose: Ephemeral per-conversation store for Right-Sidebar Side Question with SSE streaming, attachments, read-only tools, and LRU localStorage persistence.
 * Context: Uses useSyncExternalStore backed by bounded localStorage (`mbot.btw.v2`) without touching SQLite main messages or interrupting active partner turns.
 * Exports/Usage: Export useBtwStore, submitSideQuestion, askBtw, abortSideQuestion, retryLastSideQuestion, deleteSideQuestionItem, regenerateSideQuestionItem, setBtwModelOverride, setBtwReadOnlyTools, clearSideQuestions, and helpers.
 * Prerequisites: React 19 (useSyncExternalStore), ../../api/btwClient.ts, ../../api/daemonClient.ts, ../../types/index.ts, ./btwPersistence.ts.
 */
import { useSyncExternalStore } from 'react';
import { streamConversationSideQuestion } from '../../api/btwClient.ts';
import { DaemonApiError } from '../../api/daemonClient.ts';
import { i18n } from '../../i18n/index.ts';
import type {
  ImageAttachment,
  SideQuestionHistoryItem,
  SideQuestionResult,
  SideQuestionToolStep,
} from '../../types/index.ts';
import { normalizeSelectedQuoteText } from '../chat/selectionQuoteModel.ts';
import {
  applyConvLru,
  BTW_STORAGE_KEY,
  EMPTY_BTW_CONVERSATION_STATE,
  LEGACY_BTW_STORAGE_KEY,
  MAX_BTW_CONVS,
  MAX_BTW_HISTORY_ITEMS,
  MAX_BTW_ITEMS_PER_CONV,
  readStoredBtwState,
  writeStoredBtwState,
  type BtwConversationState,
} from './btwPersistence.ts';

export {
  BTW_STORAGE_KEY,
  EMPTY_BTW_CONVERSATION_STATE,
  LEGACY_BTW_STORAGE_KEY,
  MAX_BTW_CONVS,
  MAX_BTW_HISTORY_ITEMS,
  MAX_BTW_ITEMS_PER_CONV,
  type BtwConversationState,
};

export interface BtwStoreState {
  readonly byConv: Readonly<Record<string, BtwConversationState>>;
}

export interface SubmitSideQuestionOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly model?: string | null;
  readonly attachments?: readonly ImageAttachment[];
  readonly enableReadOnlyTools?: boolean;
}

const initialStored = readStoredBtwState();
let currentState: BtwStoreState = { byConv: initialStored.byConv };
let convOrder: string[] = initialStored.order;
const listeners = new Set<() => void>();
const controllersByConv = new Map<string, AbortController>();

function emit(): void { for (const listener of listeners) listener(); }

function updateConvState(
  conversationId: string,
  updater: (prev: BtwConversationState) => BtwConversationState,
  persist = false,
): void {
  const prevConv = currentState.byConv[conversationId] ?? EMPTY_BTW_CONVERSATION_STATE;
  const nextConv = updater(prevConv);
  if (nextConv === prevConv) return;
  const next = applyConvLru(currentState.byConv, convOrder, conversationId, nextConv);
  currentState = { byConv: next.byConv };
  convOrder = next.order;
  if (persist) writeStoredBtwState(currentState.byConv, convOrder);
  emit();
}

function isAbortError(err: unknown): boolean {
  return (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
}

function formatTimeoutMessage(elapsedMs?: number): string {
  const secs = elapsedMs !== undefined && elapsedMs >= 1000 ? `${Math.max(1, Math.round(elapsedMs / 1000))}s` : '';
  return secs
    ? i18n.t('workspace:btw.timeoutWithSecs', { secs })
    : i18n.t('workspace:btw.timeoutNoSecs');
}

function formatUnavailableModelMessage(raw: string): string {
  return raw
    ? i18n.t('workspace:btw.modelUnavailableWithRaw', { raw })
    : i18n.t('workspace:btw.modelUnavailable');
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
  if (isNetworkError(err, raw)) return i18n.t('workspace:btw.networkError');
  if (isModelUnavailable(code, raw)) return formatUnavailableModelMessage(raw);
  if (code === 'NOT_FOUND') return i18n.t('workspace:btw.notFoundError');
  return raw || i18n.t('workspace:btw.genericError');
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
  updateConvState(conversationId, (curr) => ({ ...curr, error: null, failedQuestion: null, failedAttachments: [] }));
}

export function clearFailedSideQuestion(conversationId: string): void {
  dismissBtwError(conversationId);
}

export function setBtwModelOverride(conversationId: string, model: string | null): void {
  if (!conversationId) return;
  const normalized = model?.trim() || null;
  updateConvState(conversationId, (curr) => (curr.selectedModel === normalized ? curr : { ...curr, selectedModel: normalized }), true);
}

export function setBtwReadOnlyTools(conversationId: string, enabled: boolean): void {
  if (!conversationId) return;
  updateConvState(conversationId, (curr) => (curr.readOnlyToolsEnabled === enabled ? curr : { ...curr, readOnlyToolsEnabled: enabled }), true);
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
    ...curr, loading: false, pendingQuestion: null, pendingAttachments: [],
    streamingAnswer: '', streamingModel: null, streamingToolSteps: [], startedAtMs: null,
  }));
}

export function clearSideQuestions(conversationId: string): void {
  controllersByConv.get(conversationId)?.abort();
  controllersByConv.delete(conversationId);
  const prev = currentState.byConv[conversationId];
  if (!prev) return;
  if (prev.selectedModel || prev.readOnlyToolsEnabled) {
    const resetConv: BtwConversationState = {
      ...EMPTY_BTW_CONVERSATION_STATE,
      selectedModel: prev.selectedModel,
      readOnlyToolsEnabled: prev.readOnlyToolsEnabled,
    };
    const next = applyConvLru(currentState.byConv, convOrder, conversationId, resetConv);
    currentState = { byConv: next.byConv };
    convOrder = next.order;
  } else {
    const nextByConv = { ...currentState.byConv };
    delete nextByConv[conversationId];
    currentState = { byConv: nextByConv };
    convOrder = convOrder.filter((id) => id !== conversationId);
  }
  writeStoredBtwState(currentState.byConv, convOrder);
  emit();
}

export function deleteSideQuestionItem(conversationId: string, itemId: string): void {
  const prev = currentState.byConv[conversationId];
  if (!prev) return;
  const nextItems = prev.items.filter((item) => item.id !== itemId);
  if (nextItems.length === prev.items.length) return;
  updateConvState(conversationId, (curr) => ({ ...curr, items: nextItems }), true);
}

function buildSideQuestionHistory(conversationId: string): SideQuestionHistoryItem[] {
  return getBtwConversationState(conversationId).items.slice(-MAX_BTW_HISTORY_ITEMS).map((e) => ({ question: e.question, answer: e.answer }));
}

function upsertToolStep(steps: readonly SideQuestionToolStep[], next: SideQuestionToolStep): readonly SideQuestionToolStep[] {
  let matchIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const cur = steps[i]!;
    if (cur.toolName === next.toolName && (cur.summary ?? '') === (next.summary ?? '') && cur.status !== 'completed' && cur.status !== 'failed') {
      matchIdx = i;
      break;
    }
  }
  if (matchIdx >= 0) {
    const copy = [...steps];
    copy[matchIdx] = next;
    return copy;
  }
  return [...steps, next].slice(-24);
}

function handleSideQuestionError(
  conversationId: string,
  controller: AbortController,
  question: string,
  attachments: readonly ImageAttachment[],
  startedAtMs: number,
  err: unknown,
): null {
  if (controller.signal.aborted || isAbortError(err)) {
    if (controllersByConv.get(conversationId) === controller) {
      updateConvState(conversationId, (prev) => ({
        ...prev, loading: false, pendingQuestion: null, pendingAttachments: [],
        streamingAnswer: '', streamingModel: null, streamingToolSteps: [], startedAtMs: null,
      }));
    }
    return null;
  }
  const message = localizeBtwError(err, Date.now() - startedAtMs);
  updateConvState(conversationId, (prev) => ({
    ...prev, loading: false, pendingQuestion: null, pendingAttachments: [],
    streamingAnswer: '', streamingModel: null, streamingToolSteps: [],
    startedAtMs: null, failedQuestion: question, failedAttachments: attachments, error: message,
  }));
  return null;
}

function runStreamRequest(
  conversationId: string,
  question: string,
  effectiveModel: string | undefined,
  attachments: readonly ImageAttachment[],
  enableReadOnlyTools: boolean,
  controller: AbortController,
  options: SubmitSideQuestionOptions,
): Promise<SideQuestionResult> {
  const history = buildSideQuestionHistory(conversationId);
  return streamConversationSideQuestion(
    conversationId,
    {
      question,
      ...(history.length > 0 ? { history } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(enableReadOnlyTools ? { enableReadOnlyTools: true } : {}),
    },
    {
      baseUrl: options.baseUrl, fetch: options.fetch, signal: controller.signal,
      onMeta: (meta) => {
        if (!controller.signal.aborted) updateConvState(conversationId, (prev) => ({ ...prev, streamingModel: meta.model }));
      },
      onToolStep: (step) => {
        if (!controller.signal.aborted) {
          updateConvState(conversationId, (prev) => ({ ...prev, streamingToolSteps: upsertToolStep(prev.streamingToolSteps, step) }));
        }
      },
      onDelta: (delta) => {
        if (!controller.signal.aborted && delta) updateConvState(conversationId, (prev) => ({ ...prev, streamingAnswer: prev.streamingAnswer + delta }));
      },
    },
  );
}

function settleSideQuestionState(
  prev: BtwConversationState,
  result: SideQuestionResult,
  attachments: readonly ImageAttachment[],
  enableReadOnlyTools: boolean,
): BtwConversationState {
  const settled: SideQuestionResult = {
    ...result,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(enableReadOnlyTools ? { readOnlyToolsEnabled: true } : {}),
    ...(prev.streamingToolSteps.length > 0 ? { toolSteps: prev.streamingToolSteps } : {}),
  };
  return {
    ...prev, items: [...prev.items, settled].slice(-MAX_BTW_ITEMS_PER_CONV), loading: false,
    pendingQuestion: null, pendingAttachments: [], streamingAnswer: '', streamingModel: null,
    streamingToolSteps: [], startedAtMs: null, failedQuestion: null, failedAttachments: [], error: null,
  };
}

function prepareSideQuestionSubmission(
  conversationId: string,
  rawQuestion: string,
  options: SubmitSideQuestionOptions,
) {
  const attachments = options.attachments ?? [];
  const trimmed = rawQuestion.trim();
  if (!conversationId || (!trimmed && attachments.length === 0)) return null;
  const prevState = getBtwConversationState(conversationId);
  const rawModel = options.model !== undefined ? options.model : prevState.selectedModel;
  return {
    question: trimmed || i18n.t('workspace:btw.imageFallbackQuestion'),
    attachments,
    effectiveModel: rawModel?.trim() || undefined,
    enableReadOnlyTools: options.enableReadOnlyTools ?? prevState.readOnlyToolsEnabled,
  };
}

export async function submitSideQuestion(
  conversationId: string,
  rawQuestion: string,
  options: SubmitSideQuestionOptions = {},
): Promise<SideQuestionResult | null> {
  const prep = prepareSideQuestionSubmission(conversationId, rawQuestion, options);
  if (!prep) return null;
  controllersByConv.get(conversationId)?.abort();
  const controller = new AbortController();
  controllersByConv.set(conversationId, controller);
  const startedAtMs = Date.now();
  updateConvState(conversationId, (prev) => ({
    ...prev, loading: true, pendingQuestion: prep.question, pendingAttachments: prep.attachments,
    streamingAnswer: '', streamingModel: prep.effectiveModel ?? null, streamingToolSteps: [],
    startedAtMs, failedQuestion: null, failedAttachments: [], error: null,
  }));
  try {
    const result = await runStreamRequest(
      conversationId, prep.question, prep.effectiveModel, prep.attachments, prep.enableReadOnlyTools, controller, options,
    );
    if (controller.signal.aborted) return null;
    updateConvState(conversationId, (prev) => settleSideQuestionState(prev, result, prep.attachments, prep.enableReadOnlyTools), true);
    return result;
  } catch (err) {
    return handleSideQuestionError(conversationId, controller, prep.question, prep.attachments, startedAtMs, err);
  } finally {
    if (controllersByConv.get(conversationId) === controller) controllersByConv.delete(conversationId);
  }
}

export const askBtw = submitSideQuestion;

export function retryLastSideQuestion(
  conversationId: string,
  options: SubmitSideQuestionOptions = {},
): Promise<SideQuestionResult | null> {
  const st = getBtwConversationState(conversationId);
  if (!st.failedQuestion) return Promise.resolve(null);
  const attachments = options.attachments ?? st.failedAttachments;
  return submitSideQuestion(conversationId, st.failedQuestion, {
    ...options,
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
  });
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
  updateConvState(conversationId, (curr) => ({ ...curr, items: nextItems }), true);
  const liveAttachments = (target.attachments ?? []).filter(
    (a): a is ImageAttachment => typeof a.dataBase64 === 'string' && a.dataBase64.length > 0,
  );
  return submitSideQuestion(conversationId, target.question, {
    ...options,
    ...(liveAttachments.length > 0 ? { attachments: liveAttachments } : {}),
  });
}

export function reloadBtwStoreFromStorage(): void {
  for (const controller of controllersByConv.values()) controller.abort();
  controllersByConv.clear();
  const loaded = readStoredBtwState();
  currentState = { byConv: loaded.byConv };
  convOrder = loaded.order;
  emit();
}

export function resetBtwStoreState(clearStorage = true): void {
  for (const controller of controllersByConv.values()) controller.abort();
  controllersByConv.clear();
  currentState = { byConv: {} };
  convOrder = [];
  if (clearStorage) writeStoredBtwState({}, []);
  emit();
}
