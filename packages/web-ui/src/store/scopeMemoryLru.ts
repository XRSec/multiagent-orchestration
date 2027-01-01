/**
 * Purpose: Bounded LRU eviction for inactive resident messagesByScope, conv caches, and heavy trajectory payloads in WebContent memory.
 * Context: Caps resident conversation/thread message caches across session switches while pinning active and streaming scopes.
 * Exports/Usage: Export DEFAULT_MAX_RESIDENT_SCOPES, DEFAULT_MAX_RESIDENT_MESSAGES, touchScopeLruOrder, evictInactiveScopeMemory, compactMessageTrajectoryMemory, pruneInactiveScopeTrajectories, capScopeMessagesWindow, removeConvScopesFromLru.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../types/index.ts, ./daemonState.ts.
 */
import {
  toScopeKey,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ManagedHarnessRunRecord,
  type MessagePageResult,
  type ScopeKey,
} from '../types/index.ts';
import type { DaemonState } from './daemonState.ts';

export const DEFAULT_MAX_RESIDENT_SCOPES = 12;
export const DEFAULT_MAX_RESIDENT_MESSAGES = 400;
const MAX_INACTIVE_TOOL_OUTPUT_CHARS = 1024;
const MAX_INACTIVE_ARG_CHARS = 1024;
const MAX_INACTIVE_THINKING_CHARS = 2048;
const MAX_INACTIVE_BASE64_CHARS = 1024;
const TRIM_SUFFIX = '… [trimmed for inactive memory]';

export interface CapScopeMessagesOptions {
  readonly anchor?: 'newest' | 'oldest';
  readonly targetRowId?: number;
  readonly targetMsgId?: string | null;
}

export interface CappedScopeMessagesResult {
  readonly messages: ChatMessageRecord[];
  readonly trimmedLeading: boolean;
}

export function capScopeMessagesWindow(
  messages: readonly ChatMessageRecord[],
  maxCount = DEFAULT_MAX_RESIDENT_MESSAGES,
  options?: CapScopeMessagesOptions,
): CappedScopeMessagesResult {
  const cap = Math.max(1, maxCount);
  if (messages.length <= cap) return { messages: messages as ChatMessageRecord[], trimmedLeading: false };
  const targetIdx = options?.targetMsgId
    ? messages.findIndex((m) => m.id === options.targetMsgId)
    : options?.targetRowId !== undefined
      ? messages.findIndex((m) => m.rowId === options.targetRowId)
      : -1;
  if (targetIdx >= 0) {
    const start = Math.max(0, Math.min(messages.length - cap, targetIdx - Math.floor(cap / 2)));
    return { messages: messages.slice(start, start + cap), trimmedLeading: start > 0 };
  }
  if (options?.anchor === 'oldest') return { messages: messages.slice(0, cap), trimmedLeading: false };
  const start = messages.length - cap;
  return { messages: messages.slice(start), trimmedLeading: start > 0 };
}

export function touchScopeLruOrder(order: readonly ScopeKey[], scopeKey: ScopeKey): ScopeKey[] {
  if (!scopeKey) return order as ScopeKey[];
  if (order.length > 0 && order[order.length - 1] === scopeKey) return order as ScopeKey[];
  const next = order.filter((k) => k !== scopeKey);
  next.push(scopeKey);
  return next;
}

export function removeConvScopesFromLru(order: readonly ScopeKey[], conversationId: string): ScopeKey[] {
  const prefix = `${conversationId}::`;
  return order.some((k) => k.startsWith(prefix)) ? order.filter((k) => !k.startsWith(prefix)) : (order as ScopeKey[]);
}

export interface ExtraProtectedScopesResult {
  readonly scopeKeys?: Iterable<string>;
  readonly conversationIds?: Iterable<string>;
}

export type ExtraProtectedScopesProvider = () => ExtraProtectedScopesResult;

const extraProtectedScopeProviders = new Set<ExtraProtectedScopesProvider>();

export function registerExtraProtectedScopesProvider(provider: ExtraProtectedScopesProvider): () => void {
  extraProtectedScopeProviders.add(provider);
  return () => {
    extraProtectedScopeProviders.delete(provider);
  };
}

function scopeKeyToConvId(scopeKey: string): string {
  const sep = scopeKey.indexOf('::');
  return sep >= 0 ? scopeKey.slice(0, sep) : scopeKey;
}

function mergeExtraProtectedScopes(pinned: Set<ScopeKey>, retainedConvs?: Set<string>): void {
  for (const provider of extraProtectedScopeProviders) {
    const extra = provider();
    for (const key of extra.scopeKeys ?? []) {
      if (key) pinned.add(key);
    }
    for (const convId of extra.conversationIds ?? []) {
      if (!convId) continue;
      pinned.add(toScopeKey(convId, null));
      retainedConvs?.add(convId);
    }
  }
}

export function collectProtectedScopeKeys(state: DaemonState, extraPinnedKey?: ScopeKey): Set<ScopeKey> {
  const pinned = new Set<ScopeKey>();
  if (state.activeConversationId) {
    pinned.add(toScopeKey(state.activeConversationId, null));
    if (state.activeThreadId !== null) pinned.add(toScopeKey(state.activeConversationId, state.activeThreadId));
  }
  if (extraPinnedKey) pinned.add(extraPinnedKey);
  for (const pane of state.openSubagentPanes) pinned.add(toScopeKey(pane.conversationId, pane.threadId ?? null));
  for (const [scopeKey, turns] of Object.entries(state.activeTurnsByScope)) {
    if (Object.values(turns).some((t) => t.status === 'running')) pinned.add(scopeKey);
  }
  mergeExtraProtectedScopes(pinned);
  return pinned;
}

const compactedMessageCache = new WeakSet<object>();
const compactedListCache = new WeakSet<ChatMessageRecord[]>();

function truncateTextIfNeeded(value: unknown, limit: number): unknown {
  if (typeof value !== 'string' || value.length <= limit) return value;
  return `${value.slice(0, limit)}${TRIM_SUFFIX}`;
}

function compactArrayValue(arr: readonly unknown[], limit: number, depth: number): readonly unknown[] {
  let next: unknown[] | null = null;
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i];
    const compacted = compactNestedValue(item, limit, depth + 1);
    if (compacted !== item) {
      next ??= arr.slice();
      next[i] = compacted;
    }
  }
  return next ?? arr;
}

export function compactObjectValue(obj: Record<string, unknown>, limit: number, depth: number): Record<string, unknown> {
  let next: Record<string, unknown> | null = null;
  for (const k in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    const v = obj[k];
    if (k === 'dataBase64' && typeof v === 'string' && v.length > MAX_INACTIVE_BASE64_CHARS) {
      next ??= { ...obj };
      next[k] = '';
      continue;
    }
    const compacted = compactNestedValue(v, limit, depth + 1);
    if (compacted !== v) {
      next ??= { ...obj };
      next[k] = compacted;
    }
  }
  return next ?? obj;
}

function compactNestedValue(value: unknown, limit: number, depth = 0): unknown {
  if (typeof value === 'string') return truncateTextIfNeeded(value, limit);
  if (!value || typeof value !== 'object' || depth > 4) return value;
  if (Array.isArray(value)) return compactArrayValue(value, limit, depth);
  return compactObjectValue(value as Record<string, unknown>, limit, depth);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function compactSubagentPayload(subagent: unknown, depth: number): unknown {
  if (!isPlainObject(subagent) || depth > 6) return subagent;
  let next: Record<string, unknown> | null = null;
  for (const [field, limit] of [['thinking', MAX_INACTIVE_THINKING_CHARS], ['finalOutput', MAX_INACTIVE_TOOL_OUTPUT_CHARS], ['prompt', MAX_INACTIVE_ARG_CHARS], ['textBuffer', MAX_INACTIVE_TOOL_OUTPUT_CHARS]] as const) {
    const trimmed = truncateTextIfNeeded(subagent[field], limit);
    if (trimmed !== subagent[field]) { next ??= { ...subagent }; next[field] = trimmed; }
  }
  if (Array.isArray(subagent.toolCalls) && subagent.toolCalls.length > 0) {
    const compactedCalls = compactToolCallList(subagent.toolCalls as Array<Record<string, unknown>>, depth + 1);
    if (compactedCalls !== subagent.toolCalls) { next ??= { ...subagent }; next.toolCalls = compactedCalls; }
  }
  return next ?? subagent;
}

function compactToolCallRecord(call: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const nextOutput = compactNestedValue(call.output, MAX_INACTIVE_TOOL_OUTPUT_CHARS);
  const nextArgs = compactNestedValue(call.arguments, MAX_INACTIVE_ARG_CHARS);
  const nextSub = compactSubagentPayload(call.subagent, depth);
  if (nextOutput === call.output && nextArgs === call.arguments && nextSub === call.subagent) return call;
  return { ...call, output: nextOutput, arguments: nextArgs, ...(call.subagent !== undefined ? { subagent: nextSub } : {}) };
}

function compactToolCallList(calls: readonly Record<string, unknown>[], depth = 0): Record<string, unknown>[] {
  let nextCalls: Record<string, unknown>[] | null = null;
  for (let i = 0; i < calls.length; i += 1) {
    const compacted = compactToolCallRecord(calls[i], depth);
    if (compacted !== calls[i]) {
      nextCalls ??= calls.slice();
      nextCalls[i] = compacted;
    }
  }
  return nextCalls ?? (calls as Record<string, unknown>[]);
}

function compactTrajectoryObject(traj: unknown): unknown {
  if (!isPlainObject(traj)) return traj;
  const nextThinking = truncateTextIfNeeded(traj.thinking, MAX_INACTIVE_THINKING_CHARS);
  const calls = Array.isArray(traj.toolCalls) ? (traj.toolCalls as Array<Record<string, unknown>>) : null;
  const nextCalls = calls && calls.length > 0 ? compactToolCallList(calls) : calls;
  if (nextThinking === traj.thinking && nextCalls === calls) return traj;
  return { ...traj, ...(traj.thinking !== undefined ? { thinking: nextThinking } : {}), ...(nextCalls ? { toolCalls: nextCalls } : {}) };
}

function compactAttachmentsList(attachments: unknown): unknown {
  if (!Array.isArray(attachments) || attachments.length === 0) return attachments;
  let next: unknown[] | null = null;
  for (let i = 0; i < attachments.length; i += 1) {
    const att = attachments[i];
    if (!att || typeof att !== 'object') continue;
    const rec = att as Record<string, unknown>;
    if (typeof rec.dataBase64 === 'string' && rec.dataBase64.length > MAX_INACTIVE_BASE64_CHARS) {
      next ??= attachments.slice();
      next[i] = { ...rec, dataBase64: '' };
    }
  }
  return next ?? attachments;
}

export function compactMessageTrajectoryMemory(message: ChatMessageRecord): ChatMessageRecord {
  if (compactedMessageCache.has(message)) return message;
  const meta = message.meta;
  if (!meta) {
    compactedMessageCache.add(message);
    return message;
  }
  const nextTraj = compactTrajectoryObject(meta.trajectory);
  const nextAtt = compactAttachmentsList((meta as Record<string, unknown>).attachments);
  if (nextTraj === meta.trajectory && nextAtt === (meta as Record<string, unknown>).attachments) {
    compactedMessageCache.add(message);
    return message;
  }
  const compacted: ChatMessageRecord = {
    ...message,
    meta: {
      ...meta,
      ...(meta.trajectory !== undefined ? { trajectory: nextTraj } : {}),
      ...((meta as Record<string, unknown>).attachments !== undefined ? { attachments: nextAtt } : {}),
    },
  };
  compactedMessageCache.add(compacted);
  return compacted;
}

export function isMessageMemoryCompacted(message: object): boolean {
  return compactedMessageCache.has(message);
}

export function pruneInactiveScopeTrajectories(
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
  protectedKeys: ReadonlySet<ScopeKey>,
): Record<ScopeKey, ChatMessageRecord[]> {
  let nextMap: Record<ScopeKey, ChatMessageRecord[]> | null = null;
  for (const [scopeKey, list] of Object.entries(messagesByScope)) {
    if (protectedKeys.has(scopeKey) || list.length === 0 || compactedListCache.has(list)) continue;
    let nextList: ChatMessageRecord[] | null = null;
    for (let i = 0; i < list.length; i += 1) {
      const compacted = compactMessageTrajectoryMemory(list[i]);
      if (compacted !== list[i]) {
        nextList ??= list.slice();
        nextList[i] = compacted;
      }
    }
    const finalList = nextList ?? list;
    compactedListCache.add(finalList);
    if (nextList !== null) {
      nextMap ??= { ...messagesByScope };
      nextMap[scopeKey] = nextList;
    }
  }
  return nextMap ?? messagesByScope;
}

function omitKeys<T>(map: Record<ScopeKey, T>, evicted: ReadonlySet<ScopeKey>): Record<ScopeKey, T> {
  const next: Record<ScopeKey, T> = {};
  for (const [k, v] of Object.entries(map)) {
    if (!evicted.has(k)) next[k] = v;
  }
  return next;
}

function filterRunningTurnsRecord(turns: Record<string, ActivePartnerTurn>): Record<string, ActivePartnerTurn> | null {
  const entries = Object.entries(turns).filter(([, t]) => t.status === 'running');
  if (entries.length === 0) return null;
  return entries.length === Object.keys(turns).length ? turns : Object.fromEntries(entries);
}

function pruneEvictedActiveTurns(
  activeTurnsByScope: Record<ScopeKey, Record<string, ActivePartnerTurn>>,
  evictedScopes: ReadonlySet<ScopeKey>,
  evictedConvIds: ReadonlySet<string>,
): Record<ScopeKey, Record<string, ActivePartnerTurn>> {
  let changed = false;
  const next: Record<ScopeKey, Record<string, ActivePartnerTurn>> = {};
  for (const [scopeKey, turns] of Object.entries(activeTurnsByScope)) {
    if (!evictedScopes.has(scopeKey) && !evictedConvIds.has(scopeKeyToConvId(scopeKey))) {
      next[scopeKey] = turns;
      continue;
    }
    const kept = filterRunningTurnsRecord(turns);
    if (kept === turns) next[scopeKey] = turns;
    else { changed = true; if (kept) next[scopeKey] = kept; }
  }
  return changed ? next : activeTurnsByScope;
}

function pruneEvictedManagedHarnesses(
  managedByConv: Record<string, ManagedHarnessRunRecord[]>,
  evictedConvIds: ReadonlySet<string>,
): Record<string, ManagedHarnessRunRecord[]> {
  if (evictedConvIds.size === 0) return managedByConv;
  let changed = false;
  const next: Record<string, ManagedHarnessRunRecord[]> = {};
  for (const [convId, runs] of Object.entries(managedByConv)) {
    if (!evictedConvIds.has(convId)) { next[convId] = runs; continue; }
    const running = runs.filter((r) => r.status === 'running');
    if (running.length === runs.length) next[convId] = runs;
    else { changed = true; if (running.length > 0) next[convId] = running; }
  }
  return changed ? next : managedByConv;
}

function collectRetainedConvIds(state: DaemonState, keptMessages: Record<ScopeKey, ChatMessageRecord[]>, pinned: ReadonlySet<ScopeKey>): Set<string> {
  const retained = new Set<string>();
  if (state.activeConversationId) retained.add(state.activeConversationId);
  for (const pane of state.openSubagentPanes) retained.add(pane.conversationId);
  for (const k of Object.keys(keptMessages)) retained.add(scopeKeyToConvId(k));
  for (const k of pinned) retained.add(scopeKeyToConvId(k));
  mergeExtraProtectedScopes(new Set<ScopeKey>(), retained);
  return retained;
}

function normalizeLruOrder(order: readonly ScopeKey[], residentKeys: readonly ScopeKey[], touchedScopeKey?: ScopeKey): ScopeKey[] {
  const residentSet = new Set(residentKeys);
  const merged = order.filter((k) => residentSet.has(k));
  const seen = new Set(merged);
  for (const k of residentKeys) {
    if (!seen.has(k)) { merged.push(k); seen.add(k); }
  }
  return touchedScopeKey && residentSet.has(touchedScopeKey) ? touchScopeLruOrder(merged, touchedScopeKey) : merged;
}

export function evictInactiveScopeMemory(
  state: DaemonState,
  touchedScopeKey?: ScopeKey,
  maxResidentScopes = DEFAULT_MAX_RESIDENT_SCOPES,
): DaemonState {
  const residentKeys = Object.keys(state.messagesByScope);
  const nextOrder = normalizeLruOrder(state.scopeLruOrder, residentKeys, touchedScopeKey);
  const cap = Math.max(1, maxResidentScopes);
  const pinned = collectProtectedScopeKeys(state, touchedScopeKey);
  const evicted = new Set<ScopeKey>();
  let remaining = residentKeys.length;
  for (const key of nextOrder) {
    if (remaining <= cap) break;
    if (pinned.has(key)) continue;
    evicted.add(key);
    remaining -= 1;
  }
  if (evicted.size === 0) {
    const prunedMap = pruneInactiveScopeTrajectories(state.messagesByScope, pinned);
    return nextOrder === state.scopeLruOrder && prunedMap === state.messagesByScope
      ? state
      : { ...state, scopeLruOrder: nextOrder, messagesByScope: prunedMap };
  }
  const keptMessages = omitKeys(state.messagesByScope, evicted);
  const retainedConvs = collectRetainedConvIds(state, keptMessages, pinned);
  const evictedConvs = new Set(Array.from(evicted, scopeKeyToConvId).filter((id) => !retainedConvs.has(id)));
  return {
    ...state,
    scopeLruOrder: nextOrder.filter((k) => !evicted.has(k)),
    messagesByScope: pruneInactiveScopeTrajectories(keptMessages, pinned),
    hasMoreOlderByScope: omitKeys(state.hasMoreOlderByScope, evicted),
    loadingOlderByScope: omitKeys(state.loadingOlderByScope, evicted),
    oldestRowIdByScope: omitKeys(state.oldestRowIdByScope, evicted),
    activeTurnsByScope: pruneEvictedActiveTurns(state.activeTurnsByScope, evicted, evictedConvs),
    managedHarnessesByConv: pruneEvictedManagedHarnesses(state.managedHarnessesByConv, evictedConvs),
    blackboardByConv: evictedConvs.size > 0 ? omitKeys(state.blackboardByConv, evictedConvs) : state.blackboardByConv,
  };
}

function resolveLatestHasMore(
  prev: DaemonState, scopeKey: ScopeKey, page: MessagePageResult, capped: CappedScopeMessagesResult, prevOldest: number | null,
): boolean {
  if (capped.trimmedLeading) return true;
  if (prevOldest !== null && page.oldestRowId !== null && prevOldest < page.oldestRowId && scopeKey in prev.hasMoreOlderByScope) {
    return Boolean(prev.hasMoreOlderByScope[scopeKey]);
  }
  return page.hasMore;
}

export function applyLatestPageWithScopeLru(
  prev: DaemonState, scopeKey: ScopeKey, page: MessagePageResult,
  mergeFn: (existing: readonly ChatMessageRecord[], incoming: readonly ChatMessageRecord[]) => ChatMessageRecord[],
  pinnedMessageId?: string | null,
): DaemonState {
  const merged = mergeFn(prev.messagesByScope[scopeKey] ?? [], page.messages);
  const capped = capScopeMessagesWindow(merged, DEFAULT_MAX_RESIDENT_MESSAGES, { anchor: 'newest', targetMsgId: pinnedMessageId });
  const prevOldest = prev.oldestRowIdByScope[scopeKey] ?? null;
  const nextHasMore = resolveLatestHasMore(prev, scopeKey, page, capped, prevOldest);
  return evictInactiveScopeMemory({
    ...prev,
    messagesByScope: { ...prev.messagesByScope, [scopeKey]: capped.messages },
    hasMoreOlderByScope: { ...prev.hasMoreOlderByScope, [scopeKey]: nextHasMore },
    oldestRowIdByScope: { ...prev.oldestRowIdByScope, [scopeKey]: capped.messages[0]?.rowId ?? page.oldestRowId ?? prevOldest },
  }, scopeKey);
}
