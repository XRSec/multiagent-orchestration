/**
 * Purpose: Ephemeral per-conversation store for Right-Sidebar Side Question with SSE streaming, attachments, read-only tools, and LRU localStorage persistence.
 * Context: Uses useSyncExternalStore backed by bounded localStorage (`mbot.btw.v3`) without touching SQLite main messages or interrupting active partner turns.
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

import { MAX_BTW_SESSIONS, newSession, projectSessions, replaceSession, sessionTitle, type BtwSession } from './btwSessionModel.ts';
export { MAX_BTW_SESSIONS, type BtwSession };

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
const controllers = new Map<string, AbortController>();

function emit(): void { for (const listener of listeners) listener(); }

function commit(conversationId: string, state: BtwConversationState, persist = true) {
  const next = applyConvLru(currentState.byConv, convOrder, conversationId, state);
  currentState = { byConv: next.byConv };
  convOrder = next.order;
  if (persist) writeStoredBtwState(currentState.byConv, convOrder);
  emit();
}

function updateConvState(conversationId: string, updater: (prev: BtwSession) => BtwSession,
  persist = false, sessionId?: string, reveal = false): void {
  const state = getBtwConversationState(conversationId);
  const id = sessionId ?? state.activeSessionId;
  const prev = id ? state.sessions.find(session => session.id === id) : { ...newSession(), id: 'initial' };
  if (!prev) return;
  const next = updater(prev);
  if (next === prev && !reveal) return;
  const updated = { ...next, updatedAt: new Date().toISOString() };
  commit(conversationId, replaceSession(state, updated, reveal), persist);
}

const requestKey = (conversationId: string, id: string) => `${conversationId}::${id}`;
function stopRequest(conversationId: string, id: string) {
  const key = requestKey(conversationId, id);
  controllers.get(key)?.abort();
  controllers.delete(key);
}

export function createBtwSession(conversationId: string): string | null {
  const state = getBtwConversationState(conversationId);
  if (!conversationId || state.sessions.length >= MAX_BTW_SESSIONS) return null;
  const session = newSession();
  commit(conversationId, replaceSession(state, session, true));
  return session.id;
}

export function selectBtwSession(conversationId: string, sessionId: string) {
  const { sessions } = getBtwConversationState(conversationId);
  if (sessions.some(s => s.id === sessionId)) commit(conversationId, projectSessions(sessions, sessionId));
}

export function deleteBtwSession(conversationId: string, sessionId: string) {
  const state = getBtwConversationState(conversationId);
  const sessions = state.sessions.filter(s => s.id !== sessionId);
  if (sessions.length === state.sessions.length) return;
  stopRequest(conversationId, sessionId);
  commit(conversationId, projectSessions(sessions, state.activeSessionId, state.showSessionList && sessions.length > 0));
}

export function showBtwSessions(conversationId: string, showSessionList: boolean) {
  commit(conversationId, { ...getBtwConversationState(conversationId), showSessionList }, false);
}

export function setBtwDraft(conversationId: string, draft: string) {
  updateConvState(conversationId, prev => ({ ...prev, draft }));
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
  updateConvState(conversationId, (curr) => (curr.pendingQuote === normalized ? curr : { ...curr, pendingQuote: normalized }), false, undefined, true);
}

export function clearSideQuestionQuote(conversationId: string): void {
  if (!conversationId) return;
  const prev = currentState.byConv[conversationId];
  if (!prev || prev.pendingQuote == null) return;
  updateConvState(conversationId, (curr) => ({ ...curr, pendingQuote: null }));
}

export function abortSideQuestion(conversationId: string): void {
  stopRequest(conversationId, getBtwConversationState(conversationId).id);
  const prev = currentState.byConv[conversationId];
  if (!prev || !prev.loading) return;
  updateConvState(conversationId, (curr) => ({
    ...curr, loading: false, pendingQuestion: null, pendingAttachments: [],
    streamingAnswer: '', streamingModel: null, streamingToolSteps: [], startedAtMs: null,
  }));
}

export function clearSideQuestions(conversationId: string): void {
  const state = getBtwConversationState(conversationId);
  if (!state.activeSessionId) return;
  stopRequest(conversationId, state.activeSessionId);
  updateConvState(conversationId, prev => ({ ...newSession(prev.createdAt), id: prev.id,
    selectedModel: prev.selectedModel, readOnlyToolsEnabled: prev.readOnlyToolsEnabled }), true);
}

export function deleteSideQuestionItem(conversationId: string, itemId: string): void {
  const prev = currentState.byConv[conversationId];
  if (!prev) return;
  const nextItems = prev.items.filter((item) => item.id !== itemId);
  if (nextItems.length === prev.items.length) return;
  updateConvState(conversationId, (curr) => ({ ...curr, items: nextItems }), true);
}

function buildSideQuestionHistory(session: BtwSession): SideQuestionHistoryItem[] {
  return session.items.slice(-MAX_BTW_HISTORY_ITEMS).map((e) => ({ question: e.question, answer: e.answer }));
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
  conversationId: string, session: BtwSession,
  controller: AbortController,
  question: string,
  attachments: readonly ImageAttachment[],
  startedAtMs: number,
  err: unknown,
): null {
  if (controller.signal.aborted || isAbortError(err)) {
    if (controllers.get(requestKey(conversationId, session.id)) === controller) {
      updateConvState(conversationId, (prev) => ({
        ...prev, loading: false, pendingQuestion: null, pendingAttachments: [],
        streamingAnswer: '', streamingModel: null, streamingToolSteps: [], startedAtMs: null,
      }), false, session.id);
    }
    return null;
  }
  const message = localizeBtwError(err, Date.now() - startedAtMs);
  updateConvState(conversationId, (prev) => ({
    ...prev, loading: false, pendingQuestion: null, pendingAttachments: [],
    streamingAnswer: '', streamingModel: null, streamingToolSteps: [],
    startedAtMs: null, failedQuestion: question, failedAttachments: attachments, error: message,
  }), false, session.id);
  return null;
}

function runStreamRequest(
  conversationId: string, session: BtwSession,
  question: string,
  effectiveModel: string | undefined,
  attachments: readonly ImageAttachment[],
  enableReadOnlyTools: boolean,
  controller: AbortController,
  options: SubmitSideQuestionOptions,
): Promise<SideQuestionResult> {
  const history = buildSideQuestionHistory(session);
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
        if (!controller.signal.aborted) updateConvState(conversationId, (prev) => ({ ...prev, streamingModel: meta.model }), false, session.id);
      },
      onToolStep: (step) => {
        if (!controller.signal.aborted) {
          updateConvState(conversationId, (prev) => ({ ...prev, streamingToolSteps: upsertToolStep(prev.streamingToolSteps, step) }), false, session.id);
        }
      },
      onDelta: (delta) => {
        if (!controller.signal.aborted && delta) updateConvState(conversationId, (prev) => ({ ...prev, streamingAnswer: prev.streamingAnswer + delta }), false, session.id);
      },
    },
  );
}

function settleSideQuestionState(
  prev: BtwSession,
  result: SideQuestionResult,
  attachments: readonly ImageAttachment[],
  enableReadOnlyTools: boolean,
): BtwSession {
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
  const session = getBtwConversationState(conversationId);
  const sessionId = session.activeSessionId ?? createBtwSession(conversationId);
  if (!sessionId) return null;
  const target = getBtwConversationState(conversationId);
  const key = requestKey(conversationId, sessionId);
  controllers.get(key)?.abort();
  const controller = new AbortController();
  controllers.set(key, controller);
  const startedAtMs = Date.now();
  updateConvState(conversationId, (prev) => ({
    ...prev, title: prev.title || sessionTitle(prep.question), loading: true, pendingQuestion: prep.question, pendingAttachments: prep.attachments,
    streamingAnswer: '', streamingModel: prep.effectiveModel ?? null, streamingToolSteps: [],
    startedAtMs, failedQuestion: null, failedAttachments: [], error: null,
  }), true, sessionId, true);
  try {
    const result = await runStreamRequest(
      conversationId, target, prep.question, prep.effectiveModel, prep.attachments, prep.enableReadOnlyTools, controller, options,
    );
    if (controller.signal.aborted) return null;
    updateConvState(conversationId, (prev) => settleSideQuestionState(prev, result, prep.attachments, prep.enableReadOnlyTools), true, sessionId);
    return result;
  } catch (err) {
    return handleSideQuestionError(conversationId, target, controller, prep.question, prep.attachments, startedAtMs, err);
  } finally {
    if (controllers.get(key) === controller) controllers.delete(key);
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
  for (const controller of controllers.values()) controller.abort();
  controllers.clear();
  const loaded = readStoredBtwState();
  currentState = { byConv: loaded.byConv };
  convOrder = loaded.order;
  emit();
}

export function resetBtwStoreState(clearStorage = true): void {
  for (const controller of controllers.values()) controller.abort();
  controllers.clear();
  currentState = { byConv: {} };
  convOrder = [];
  if (clearStorage) writeStoredBtwState({}, []);
  emit();
}
