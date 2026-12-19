/**
 * Purpose: Bounded localStorage v2 LRU persistence and legacy sessionStorage migration for Right-Sidebar `/btw` state.
 * Context: Keeps btwStore.ts modular and <= 450L while stripping raw base64 payloads so localStorage quota stays clean.
 * Exports/Usage: Export BTW_STORAGE_KEY, LEGACY_BTW_STORAGE_KEY, MAX_BTW_CONVS, MAX_BTW_ITEMS_PER_CONV, BtwConversationState, and storage helpers.
 * Prerequisites: ../../types/index.ts.
 */
import type {
  SideQuestionAttachmentMeta,
  SideQuestionResult,
  SideQuestionToolStep,
} from '../../types/index.ts';

import { MAX_BTW_SESSIONS, newSession, projectSessions, sessionTitle, type BtwSession, type BtwConversationState } from './btwSessionModel.ts';
export { EMPTY_BTW_CONVERSATION_STATE, type BtwConversationState } from './btwSessionModel.ts';
export const BTW_STORAGE_KEY = 'mbot' + '.btw.v3';
export const BTW_V2_STORAGE_KEY = 'mbot' + '.btw.v2';
export const LEGACY_BTW_STORAGE_KEY = 'mbot' + '.btwSideQuestions.v1';
export const MAX_BTW_CONVS = 24;
export const MAX_BTW_ITEMS_PER_CONV = 20;
export const MAX_BTW_HISTORY_ITEMS = 12;

const DATA_URL_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{16,}/g;

function resolveWebStorage(kind: 'localStorage' | 'sessionStorage'): Storage | null {
  if (typeof globalThis.window === 'undefined') {
    const desc = Object.getOwnPropertyDescriptor(globalThis, kind);
    if (!desc || !('value' in desc)) return null;
  }
  try {
    return globalThis[kind] ?? null;
  } catch {
    return null;
  }
}

function stripDataUrls(value: string): string {
  return value.includes('data:image/') ? value.replace(DATA_URL_RE, '[image-data-omitted]') : value;
}

function sanitizeAttachmentMeta(att: SideQuestionAttachmentMeta): SideQuestionAttachmentMeta {
  return {
    id: att.id,
    ...(att.name ? { name: att.name } : {}),
    mimeType: att.mimeType,
  };
}

function sanitizeAttachmentsList(raw: unknown): SideQuestionAttachmentMeta[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const next: SideQuestionAttachmentMeta[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || typeof obj.mimeType !== 'string') continue;
    next.push(sanitizeAttachmentMeta({
      id: obj.id,
      ...(typeof obj.name === 'string' && obj.name ? { name: obj.name } : {}),
      mimeType: obj.mimeType,
    }));
  }
  return next.length > 0 ? next : undefined;
}

function sanitizeToolStepsList(raw: unknown): SideQuestionToolStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const next: SideQuestionToolStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.toolName !== 'string' || typeof obj.status !== 'string') continue;
    next.push({
      toolName: obj.toolName,
      ...(typeof obj.summary === 'string' && obj.summary ? { summary: obj.summary } : {}),
      status: obj.status,
    });
  }
  return next.length > 0 ? next : undefined;
}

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

function sanitizeItemForPersist(item: SideQuestionResult): SideQuestionResult {
  const attachments = sanitizeAttachmentsList(item.attachments);
  const toolSteps = sanitizeToolStepsList(item.toolSteps);
  return {
    id: item.id,
    conversationId: item.conversationId,
    question: stripDataUrls(item.question),
    answer: stripDataUrls(item.answer),
    model: item.model,
    durationMs: item.durationMs,
    createdAt: item.createdAt,
    ...(attachments ? { attachments } : {}),
    ...(item.readOnlyToolsEnabled ? { readOnlyToolsEnabled: true } : {}),
    ...(toolSteps ? { toolSteps } : {}),
  };
}

function sanitizeItemsArray(raw: unknown): SideQuestionResult[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isValidSideQuestionResult).slice(-MAX_BTW_ITEMS_PER_CONV).map(sanitizeItemForPersist);
}

type StoredState = { byConv: Record<string, BtwConversationState>; order: string[] };

function object(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function storedString(value: unknown) { return typeof value === 'string' ? value.trim() : ''; }
function storedTime(value: unknown, fallback: string) {
  const ms = Date.parse(storedString(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function restoreSession(data: Record<string, unknown>): BtwSession {
  const items = sanitizeItemsArray(data.items);
  const base = newSession();
  const createdAt = storedTime(data.createdAt ?? items[0]?.createdAt, base.createdAt);
  const updatedAt = storedTime(data.updatedAt ?? items.at(-1)?.createdAt, createdAt);
  return {
    ...base, id: storedString(data.id) || base.id, createdAt, updatedAt, items,
    title: stripDataUrls(storedString(data.title)) || sessionTitle(items[0]?.question ?? ''),
    selectedModel: storedString(data.selectedModel) || null, readOnlyToolsEnabled: data.readOnlyToolsEnabled === true,
  };
}

function restoreConversation(raw: unknown): BtwConversationState | undefined {
  const data = Array.isArray(raw) ? { items: raw } as Record<string, unknown> : object(raw);
  if (!data) return;
  const records = Array.isArray(data.sessions) ? data.sessions : [data];
  const sessions = new Map<string, BtwSession>();
  for (const rawSession of records) {
    const record = object(rawSession);
    if (!record) continue;
    const session = restoreSession(record);
    sessions.set(session.id, session);
    if (sessions.size === MAX_BTW_SESSIONS) break;
  }
  if (sessions.size) return projectSessions([...sessions.values()], storedString(data.activeSessionId));
}

function parseStored(raw: string, legacy: boolean): StoredState | undefined {
  const parsed = object(JSON.parse(raw));
  if (!parsed) return;
  const entries = legacy ? parsed : object(parsed.byConv);
  if (!entries) return;
  const order = Array.isArray(parsed.order) ? parsed.order.filter(id => typeof id === 'string') : [];
  const ids = [...new Set([...Object.keys(entries).filter(id => !order.includes(id)), ...order])];
  const result: StoredState = { byConv: {}, order: [] };
  for (const id of ids.slice(-MAX_BTW_CONVS)) {
    const restored = restoreConversation(entries[id]);
    if (restored) { result.byConv[id] = restored; result.order.push(id); }
  }
  return result;
}

export function readStoredBtwState(): StoredState {
  const local = resolveWebStorage('localStorage');
  const sources = [[local, BTW_STORAGE_KEY], [local, BTW_V2_STORAGE_KEY],
    [resolveWebStorage('sessionStorage'), LEGACY_BTW_STORAGE_KEY]] as const;
  for (const [storage, key] of sources) {
    try {
      const raw = storage?.getItem(key);
      if (!raw) continue;
      const state = parseStored(raw, key === LEGACY_BTW_STORAGE_KEY);
      if (!state) continue;
      if (key !== BTW_STORAGE_KEY && writeStoredBtwState(state.byConv, state.order)) storage?.removeItem(key);
      return state;
    } catch { /* Try the previous format when local storage is malformed or inaccessible. */ }
  }
  return { byConv: {}, order: [] };
}

function persistSession(session: BtwSession) {
  const { id, createdAt, updatedAt, selectedModel, readOnlyToolsEnabled } = session;
  return { id, createdAt, updatedAt, selectedModel, readOnlyToolsEnabled, title: stripDataUrls(session.title),
    items: session.items.slice(-MAX_BTW_ITEMS_PER_CONV).map(sanitizeItemForPersist) };
}

export function writeStoredBtwState(byConv: Readonly<Record<string, BtwConversationState>>, order: readonly string[]): boolean {
  const local = resolveWebStorage('localStorage');
  if (!local) return false;
  try {
    const active = order.filter(id => byConv[id]?.sessions.length).slice(-MAX_BTW_CONVS);
    const payload = Object.fromEntries(active.map(id => [id, {
      activeSessionId: byConv[id].activeSessionId, sessions: byConv[id].sessions.map(persistSession),
    }]));
    if (!active.length) local.removeItem(BTW_STORAGE_KEY);
    else local.setItem(BTW_STORAGE_KEY, JSON.stringify({ version: 3, order: active, byConv: payload }));
    return true;
  } catch { return false; }
}

export function applyConvLru(
  prevByConv: Readonly<Record<string, BtwConversationState>>,
  prevOrder: readonly string[],
  conversationId: string,
  nextConv: BtwConversationState,
): { readonly byConv: Record<string, BtwConversationState>; readonly order: string[] } {
  const byConv: Record<string, BtwConversationState> = { ...prevByConv, [conversationId]: nextConv };
  const order = [...prevOrder.filter((id) => id !== conversationId && id in byConv), conversationId];
  while (order.length > MAX_BTW_CONVS) {
    const evictIdx = order.findIndex((id) => id !== conversationId && !byConv[id]?.sessions.some(s => s.loading));
    if (evictIdx < 0) break;
    const targetIdx = evictIdx;
    const evictedId = order[targetIdx];
    order.splice(targetIdx, 1);
    if (evictedId) delete byConv[evictedId];
  }
  return { byConv, order };
}
