/**
 * Purpose: Bounded localStorage v2 LRU persistence and legacy sessionStorage migration for Right-Sidebar `/btw` state.
 * Context: Keeps btwStore.ts modular and <= 450L while stripping raw base64 payloads so localStorage quota stays clean.
 * Exports/Usage: Export BTW_STORAGE_KEY, LEGACY_BTW_STORAGE_KEY, MAX_BTW_CONVS, MAX_BTW_ITEMS_PER_CONV, BtwConversationState, and storage helpers.
 * Prerequisites: ../../types/index.ts.
 */
import type {
  ImageAttachment,
  SideQuestionAttachmentMeta,
  SideQuestionResult,
  SideQuestionToolStep,
} from '../../types/index.ts';

export const BTW_STORAGE_KEY = 'mbot' + '.btw.v2';
export const LEGACY_BTW_STORAGE_KEY = 'mbot' + '.btwSideQuestions.v1';
export const MAX_BTW_CONVS = 24;
export const MAX_BTW_ITEMS_PER_CONV = 20;
export const MAX_BTW_HISTORY_ITEMS = 12;

export interface BtwConversationState {
  readonly items: readonly SideQuestionResult[];
  readonly loading: boolean;
  readonly pendingQuestion: string | null;
  readonly pendingAttachments?: readonly ImageAttachment[];
  readonly pendingQuote?: string | null;
  readonly streamingAnswer: string;
  readonly streamingModel: string | null;
  readonly streamingToolSteps: readonly SideQuestionToolStep[];
  readonly startedAtMs: number | null;
  readonly failedQuestion: string | null;
  readonly failedAttachments?: readonly ImageAttachment[];
  readonly selectedModel: string | null;
  readonly readOnlyToolsEnabled: boolean;
  readonly error: string | null;
}

export const EMPTY_BTW_CONVERSATION_STATE: BtwConversationState = {
  items: [],
  loading: false,
  pendingQuestion: null,
  pendingAttachments: [],
  pendingQuote: null,
  streamingAnswer: '',
  streamingModel: null,
  streamingToolSteps: [],
  startedAtMs: null,
  failedQuestion: null,
  failedAttachments: [],
  selectedModel: null,
  readOnlyToolsEnabled: false,
  error: null,
};

interface PersistedBtwConvEntry {
  readonly items: readonly SideQuestionResult[];
  readonly selectedModel?: string | null;
  readonly readOnlyToolsEnabled?: boolean;
}

interface PersistedBtwStoreV2 {
  readonly version: 2;
  readonly order: readonly string[];
  readonly byConv: Readonly<Record<string, PersistedBtwConvEntry>>;
}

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

function parseV2Payload(parsed: Record<string, unknown>): { byConv: Record<string, BtwConversationState>; order: string[] } {
  const rawByConv = parsed.byConv;
  if (!rawByConv || typeof rawByConv !== 'object' || Array.isArray(rawByConv)) return { byConv: {}, order: [] };
  const rawOrder = Array.isArray(parsed.order)
    ? parsed.order.filter((id): id is string => typeof id === 'string')
    : Object.keys(rawByConv);
  const dedupedOrder = Array.from(new Set(rawOrder)).filter((id) => id in (rawByConv as Record<string, unknown>));
  const byConv: Record<string, BtwConversationState> = {};
  const finalOrder: string[] = [];
  for (const convId of dedupedOrder.slice(-MAX_BTW_CONVS)) {
    const entry = (rawByConv as Record<string, unknown>)[convId];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const items = sanitizeItemsArray(obj.items);
    const selectedModel = typeof obj.selectedModel === 'string' && obj.selectedModel.trim() ? obj.selectedModel.trim() : null;
    const readOnlyToolsEnabled = obj.readOnlyToolsEnabled === true;
    if (items.length === 0 && !selectedModel && !readOnlyToolsEnabled) continue;
    byConv[convId] = { ...EMPTY_BTW_CONVERSATION_STATE, items, selectedModel, readOnlyToolsEnabled };
    finalOrder.push(convId);
  }
  return { byConv, order: finalOrder };
}

function parseLegacyV1Payload(parsed: Record<string, unknown>): { byConv: Record<string, BtwConversationState>; order: string[] } {
  const byConv: Record<string, BtwConversationState> = {};
  const order: string[] = [];
  for (const [convId, list] of Object.entries(parsed).slice(-MAX_BTW_CONVS)) {
    const items = sanitizeItemsArray(list);
    if (items.length === 0) continue;
    byConv[convId] = { ...EMPTY_BTW_CONVERSATION_STATE, items };
    order.push(convId);
  }
  return { byConv, order };
}

export function readStoredBtwState(): { byConv: Record<string, BtwConversationState>; order: string[] } {
  const local = resolveWebStorage('localStorage');
  if (local) {
    try {
      const raw = local.getItem(BTW_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parseV2Payload(parsed as Record<string, unknown>);
        }
      }
    } catch {
      return { byConv: {}, order: [] };
    }
  }
  const session = resolveWebStorage('sessionStorage');
  if (!session) return { byConv: {}, order: [] };
  try {
    const legacyRaw = session.getItem(LEGACY_BTW_STORAGE_KEY);
    if (!legacyRaw) return { byConv: {}, order: [] };
    const parsed = JSON.parse(legacyRaw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { byConv: {}, order: [] };
    const migrated = parseLegacyV1Payload(parsed as Record<string, unknown>);
    if (migrated.order.length > 0) writeStoredBtwState(migrated.byConv, migrated.order);
    session.removeItem(LEGACY_BTW_STORAGE_KEY);
    return migrated;
  } catch {
    return { byConv: {}, order: [] };
  }
}

export function writeStoredBtwState(
  byConv: Readonly<Record<string, BtwConversationState>>,
  order: readonly string[],
): void {
  const local = resolveWebStorage('localStorage');
  if (!local) return;
  try {
    const serializable: Record<string, PersistedBtwConvEntry> = {};
    const orderedKeys = Array.from(new Set([...order, ...Object.keys(byConv)]));
    const activeOrder: string[] = [];
    for (const convId of orderedKeys) {
      const st = byConv[convId];
      if (!st) continue;
      if (st.items.length === 0 && !st.selectedModel && !st.readOnlyToolsEnabled) continue;
      activeOrder.push(convId);
    }
    const cappedOrder = activeOrder.slice(-MAX_BTW_CONVS);
    for (const convId of cappedOrder) {
      const st = byConv[convId]!;
      serializable[convId] = {
        items: st.items.slice(-MAX_BTW_ITEMS_PER_CONV).map(sanitizeItemForPersist),
        ...(st.selectedModel ? { selectedModel: st.selectedModel } : {}),
        ...(st.readOnlyToolsEnabled ? { readOnlyToolsEnabled: true } : {}),
      };
    }
    if (cappedOrder.length === 0) local.removeItem(BTW_STORAGE_KEY);
    else {
      const payload: PersistedBtwStoreV2 = { version: 2, order: cappedOrder, byConv: serializable };
      local.setItem(BTW_STORAGE_KEY, JSON.stringify(payload));
    }
  } catch {
    // Ignore storage quota or restricted private browsing errors.
  }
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
    const evictIdx = order.findIndex((id) => id !== conversationId && !byConv[id]?.loading);
    const targetIdx = evictIdx >= 0 ? evictIdx : 0;
    const evictedId = order[targetIdx];
    order.splice(targetIdx, 1);
    if (evictedId) delete byConv[evictedId];
  }
  return { byConv, order };
}
