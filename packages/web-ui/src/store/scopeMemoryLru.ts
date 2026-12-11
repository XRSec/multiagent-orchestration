/**
 * Purpose: Bounded LRU eviction for inactive resident messagesByScope and heavy trajectory payloads in WebContent memory.
 * Context: Caps resident conversation/thread message caches across session switches while pinning active and streaming scopes.
 * Exports/Usage: Export DEFAULT_MAX_RESIDENT_SCOPES, touchScopeLruOrder, evictInactiveScopeMemory, pruneInactiveScopeTrajectories, removeConvScopesFromLru.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../types/index.ts, ./daemonState.ts.
 */
import { toScopeKey, type ChatMessageRecord, type MessagePageResult, type ScopeKey } from '../types/index.ts';
import type { DaemonState } from './daemonState.ts';

export const DEFAULT_MAX_RESIDENT_SCOPES = 12;
const MAX_INACTIVE_TOOL_OUTPUT_CHARS = 1024;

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

export function collectProtectedScopeKeys(state: DaemonState, extraPinnedKey?: ScopeKey): Set<ScopeKey> {
  const pinned = new Set<ScopeKey>();
  if (state.activeConversationId) {
    pinned.add(toScopeKey(state.activeConversationId, null));
    if (state.activeThreadId !== null) {
      pinned.add(toScopeKey(state.activeConversationId, state.activeThreadId));
    }
  }
  if (extraPinnedKey) pinned.add(extraPinnedKey);
  for (const pane of state.openSubagentPanes) {
    pinned.add(toScopeKey(pane.conversationId, pane.threadId ?? null));
  }
  for (const [scopeKey, turns] of Object.entries(state.activeTurnsByScope)) {
    if (Object.values(turns).some((t) => t.status === 'running')) pinned.add(scopeKey);
  }
  return pinned;
}

function truncateToolCallRecord(call: Record<string, unknown>): Record<string, unknown> {
  if (typeof call.output !== 'string' || call.output.length <= MAX_INACTIVE_TOOL_OUTPUT_CHARS) return call;
  return {
    ...call,
    output: `${call.output.slice(0, MAX_INACTIVE_TOOL_OUTPUT_CHARS)}… [trimmed for inactive memory]`,
  };
}

export function compactMessageTrajectoryMemory(message: ChatMessageRecord): ChatMessageRecord {
  const traj = message.meta?.trajectory;
  if (!traj || typeof traj !== 'object' || Array.isArray(traj)) return message;
  const rec = traj as Record<string, unknown>;
  const calls = Array.isArray(rec.toolCalls) ? (rec.toolCalls as Array<Record<string, unknown>>) : null;
  if (!calls || calls.length === 0) return message;
  let changed = false;
  const nextCalls = calls.map((c) => {
    const trimmed = truncateToolCallRecord(c);
    if (trimmed !== c) changed = true;
    return trimmed;
  });
  if (!changed) return message;
  return {
    ...message,
    meta: { ...message.meta, trajectory: { ...rec, toolCalls: nextCalls } },
  };
}

export function pruneInactiveScopeTrajectories(
  messagesByScope: Record<ScopeKey, ChatMessageRecord[]>,
  protectedKeys: ReadonlySet<ScopeKey>,
): Record<ScopeKey, ChatMessageRecord[]> {
  let mapChanged = false;
  const nextMap: Record<ScopeKey, ChatMessageRecord[]> = { ...messagesByScope };
  for (const [scopeKey, list] of Object.entries(messagesByScope)) {
    if (protectedKeys.has(scopeKey) || list.length === 0) continue;
    let listChanged = false;
    const nextList = list.map((msg) => {
      const compacted = compactMessageTrajectoryMemory(msg);
      if (compacted !== msg) listChanged = true;
      return compacted;
    });
    if (listChanged) {
      nextMap[scopeKey] = nextList;
      mapChanged = true;
    }
  }
  return mapChanged ? nextMap : messagesByScope;
}

function omitKeys<T>(map: Record<ScopeKey, T>, evicted: ReadonlySet<ScopeKey>): Record<ScopeKey, T> {
  const next: Record<ScopeKey, T> = {};
  for (const [k, v] of Object.entries(map)) {
    if (!evicted.has(k)) next[k] = v;
  }
  return next;
}

function normalizeLruOrder(
  order: readonly ScopeKey[],
  residentKeys: readonly ScopeKey[],
  touchedScopeKey?: ScopeKey,
): ScopeKey[] {
  const residentSet = new Set(residentKeys);
  const merged = order.filter((k) => residentSet.has(k));
  const seen = new Set(merged);
  for (const k of residentKeys) {
    if (!seen.has(k)) {
      merged.push(k);
      seen.add(k);
    }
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

  if (residentKeys.length <= cap) {
    const prunedMap = pruneInactiveScopeTrajectories(state.messagesByScope, pinned);
    if (nextOrder === state.scopeLruOrder && prunedMap === state.messagesByScope) return state;
    return { ...state, scopeLruOrder: nextOrder, messagesByScope: prunedMap };
  }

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
  return {
    ...state,
    scopeLruOrder: nextOrder.filter((k) => !evicted.has(k)),
    messagesByScope: pruneInactiveScopeTrajectories(keptMessages, pinned),
    hasMoreOlderByScope: omitKeys(state.hasMoreOlderByScope, evicted),
    loadingOlderByScope: omitKeys(state.loadingOlderByScope, evicted),
    oldestRowIdByScope: omitKeys(state.oldestRowIdByScope, evicted),
  };
}

export function applyLatestPageWithScopeLru(
  prev: DaemonState,
  scopeKey: ScopeKey,
  page: MessagePageResult,
  mergeFn: (existing: readonly ChatMessageRecord[], incoming: readonly ChatMessageRecord[]) => ChatMessageRecord[],
): DaemonState {
  const merged = mergeFn(prev.messagesByScope[scopeKey] ?? [], page.messages);
  const prevOldest = prev.oldestRowIdByScope[scopeKey] ?? null;
  const keepPrev =
    prevOldest !== null && page.oldestRowId !== null && prevOldest < page.oldestRowId && scopeKey in prev.hasMoreOlderByScope;
  return evictInactiveScopeMemory(
    {
      ...prev,
      messagesByScope: { ...prev.messagesByScope, [scopeKey]: merged },
      hasMoreOlderByScope: { ...prev.hasMoreOlderByScope, [scopeKey]: keepPrev ? Boolean(prev.hasMoreOlderByScope[scopeKey]) : page.hasMore },
      oldestRowIdByScope: { ...prev.oldestRowIdByScope, [scopeKey]: merged[0]?.rowId ?? page.oldestRowId ?? prevOldest },
    },
    scopeKey,
  );
}
