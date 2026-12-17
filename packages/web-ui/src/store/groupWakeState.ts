/**
 * Purpose: Pure state slice reducers for Track T46 multi-member group coalesced wakes.
 * Context: Keeps daemonState.ts <= 500L while managing groupWakesByScope immutably across SSE and REST updates.
 * Exports/Usage: Export applyGroupWakeUpdated, setScopeGroupWakes, clearConversationGroupWakes, and removePartnerGroupWake.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../types/index.ts.
 */
import { compareLocaleText } from '../i18n/index.ts';
import {
  toScopeKey,
  type GroupWakeRecord,
  type GroupWakeUpdatedPayload,
  type ScopeKey,
} from '../types/index.ts';

function sortWakes(wakes: readonly GroupWakeRecord[]): GroupWakeRecord[] {
  return [...wakes].sort((a, b) => {
    const byTime = compareLocaleText(a.updatedAt, b.updatedAt);
    return byTime !== 0 ? byTime : compareLocaleText(a.partnerId, b.partnerId);
  });
}

export function setScopeGroupWakes(
  current: Record<ScopeKey, GroupWakeRecord[]>,
  scopeKey: ScopeKey,
  wakes: GroupWakeRecord[],
): Record<ScopeKey, GroupWakeRecord[]> {
  return {
    ...current,
    [scopeKey]: sortWakes(wakes),
  };
}

export function applyGroupWakeUpdated(
  current: Record<ScopeKey, GroupWakeRecord[]>,
  payload: GroupWakeUpdatedPayload,
): Record<ScopeKey, GroupWakeRecord[]> {
  const scopeKey = toScopeKey(payload.conversationId, payload.threadId ?? null);
  const wakes = Array.isArray(payload.wakes) ? payload.wakes : [];
  return setScopeGroupWakes(current, scopeKey, wakes);
}

export function clearConversationGroupWakes(
  current: Record<ScopeKey, GroupWakeRecord[]>,
  conversationId: string,
): Record<ScopeKey, GroupWakeRecord[]> {
  const prefix = `${conversationId}::`;
  const keys = Object.keys(current);
  if (!keys.some((k) => k.startsWith(prefix))) return current;
  const next: Record<ScopeKey, GroupWakeRecord[]> = {};
  for (const key of keys) {
    if (!key.startsWith(prefix)) next[key] = current[key];
  }
  return next;
}

export function removePartnerGroupWake(
  current: Record<ScopeKey, GroupWakeRecord[]>,
  scopeKey: ScopeKey,
  partnerId: string,
): Record<ScopeKey, GroupWakeRecord[]> {
  const existing = current[scopeKey];
  if (!existing) return current;
  const nextList = existing.filter((w) => w.partnerId !== partnerId);
  if (nextList.length === existing.length) return current;
  return { ...current, [scopeKey]: nextList };
}
