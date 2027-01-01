/**
 * Purpose: Lightweight external store caching terminal/live status overrides for AGY subagent tool calls.
 * Context: Bridges SubagentColumnPane live sync & batch status polling into WorkspaceHubPane and BackgroundTasksSection without modifying backgroundTasksModel.ts.
 * Exports/Usage: Export recordResolvedSubagentStatus(es), getResolvedSubagentStatusMap, useResolvedSubagentStatuses, clearResolvedSubagentStatuses, and reconcileResolvedBackgroundTasks.
 * Prerequisites: React 19 (useSyncExternalStore), ../features/workspace-hub/backgroundTasksModel.ts.
 */
import { useSyncExternalStore } from 'react';
import type {
  ActiveBgTaskDiagnostic,
  AgySubagentBatchStatusItem,
  AgySubagentBatchStatusRequestItem,
} from '../api/agySubagentClient.ts';
import type { BackgroundTaskItem, BackgroundTasksSummary } from '../features/workspace-hub/backgroundTasksModel.ts';

export type ResolvedSubagentStatusValue = 'pending' | 'running' | 'completed' | 'failed';

export interface ResolvedSubagentStatusEntry {
  toolCallId: string;
  status: ResolvedSubagentStatusValue;
  isLikelyRunning: boolean;
  completedAt?: string;
  durationMs?: number;
  childConversationId?: string;
  toolCallCount?: number;
  activeBgTasks?: readonly ActiveBgTaskDiagnostic[];
}

export const MAX_RESOLVED_STATUS_ENTRIES = 500;
const listeners = new Set<() => void>();
let statusMap = new Map<string, ResolvedSubagentStatusEntry>();

function upsertResolvedStatusLru(
  map: Map<string, ResolvedSubagentStatusEntry>,
  id: string,
  entry: ResolvedSubagentStatusEntry,
): void {
  if (map.has(id)) map.delete(id);
  map.set(id, entry);
  while (map.size > MAX_RESOLVED_STATUS_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function bgTasksEqual(
  a?: readonly ActiveBgTaskDiagnostic[],
  b?: readonly ActiveBgTaskDiagnostic[],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function entriesEqual(a: ResolvedSubagentStatusEntry | undefined, b: ResolvedSubagentStatusEntry): boolean {
  if (!a) return false;
  return (
    a.status === b.status &&
    a.isLikelyRunning === b.isLikelyRunning &&
    a.completedAt === b.completedAt &&
    a.durationMs === b.durationMs &&
    a.childConversationId === b.childConversationId &&
    a.toolCallCount === b.toolCallCount &&
    bgTasksEqual(a.activeBgTasks, b.activeBgTasks)
  );
}

function emitChange(): void {
  for (const listener of listeners) listener();
}

export function getResolvedSubagentStatusMap(): ReadonlyMap<string, ResolvedSubagentStatusEntry> {
  return statusMap;
}

export function useResolvedSubagentStatuses(): ReadonlyMap<string, ResolvedSubagentStatusEntry> {
  return useSyncExternalStore(subscribe, getResolvedSubagentStatusMap, getResolvedSubagentStatusMap);
}

export function recordResolvedSubagentStatus(
  toolCallId: string,
  patch: Omit<ResolvedSubagentStatusEntry, 'toolCallId'>,
): void {
  const id = toolCallId.trim();
  if (!id) return;
  const next: ResolvedSubagentStatusEntry = { toolCallId: id, ...patch };
  if (entriesEqual(statusMap.get(id), next)) return;
  const updated = new Map(statusMap);
  upsertResolvedStatusLru(updated, id, next);
  statusMap = updated;
  emitChange();
}

export function recordResolvedSubagentStatuses(items: readonly ResolvedSubagentStatusEntry[]): void {
  if (items.length === 0) return;
  let updated: Map<string, ResolvedSubagentStatusEntry> | null = null;
  for (const item of items) {
    const id = item.toolCallId.trim();
    if (!id) continue;
    const next: ResolvedSubagentStatusEntry = { ...item, toolCallId: id };
    const current = (updated ?? statusMap).get(id);
    if (entriesEqual(current, next)) continue;
    if (!updated) updated = new Map(statusMap);
    upsertResolvedStatusLru(updated, id, next);
  }
  if (!updated) return;
  statusMap = updated;
  emitChange();
}

export function clearResolvedSubagentStatuses(): void {
  if (statusMap.size === 0) return;
  statusMap = new Map();
  emitChange();
}

function extractTaskToolCallId(item: BackgroundTaskItem): string {
  const pathIds = item.subagentPaneEntry?.pathToolCallIds;
  if (pathIds && pathIds.length > 0) {
    return pathIds[pathIds.length - 1] ?? item.id;
  }
  return item.subagentPaneEntry?.rootToolCallId ?? item.id;
}

function resolveFinishedTimestampMs(item: BackgroundTaskItem, resolved: ResolvedSubagentStatusEntry): number {
  const parsedCompleted = resolved.completedAt ? Date.parse(resolved.completedAt) : Number.NaN;
  if (Number.isFinite(parsedCompleted)) return parsedCompleted;
  if (item.startedAtMs !== undefined && resolved.durationMs !== undefined) {
    return item.startedAtMs + resolved.durationMs;
  }
  return item.finishedAtMs ?? Date.now();
}

function toFinishedTaskItem(item: BackgroundTaskItem, resolved: ResolvedSubagentStatusEntry): BackgroundTaskItem {
  const finishedAtMs = resolveFinishedTimestampMs(item, resolved);
  const derivedStart = resolved.durationMs !== undefined ? Math.max(0, finishedAtMs - resolved.durationMs) : undefined;
  const startedAtMs = item.startedAtMs ?? derivedStart;
  const { liveAction: _omitLive, ...rest } = item;
  return {
    ...rest,
    status: resolved.status === 'failed' ? 'failed' : 'completed',
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    finishedAtMs,
    ...(resolved.durationMs !== undefined ? { durationMs: resolved.durationMs } : {}),
    ...(resolved.toolCallCount !== undefined ? { toolCallCount: resolved.toolCallCount } : {}),
  };
}

function isTerminalResolvedStatus(resolved: ResolvedSubagentStatusEntry | undefined): resolved is ResolvedSubagentStatusEntry {
  return Boolean(resolved && (resolved.status === 'completed' || resolved.status === 'failed'));
}

function applyRunningDiagnostics(item: BackgroundTaskItem, resolved: ResolvedSubagentStatusEntry | undefined): BackgroundTaskItem {
  if (!resolved) return item;
  const countChanged = resolved.toolCallCount !== undefined && resolved.toolCallCount !== item.toolCallCount;
  const bgChanged = Boolean(resolved.activeBgTasks?.length) && !bgTasksEqual(item.activeBgTasks, resolved.activeBgTasks);
  if (!countChanged && !bgChanged) return item;
  return {
    ...item,
    ...(countChanged ? { toolCallCount: resolved.toolCallCount } : {}),
    ...(bgChanged ? { activeBgTasks: resolved.activeBgTasks } : {}),
  };
}

function sortFinishedTasks(items: readonly BackgroundTaskItem[]): BackgroundTaskItem[] {
  return [...items].sort((a, b) => (b.finishedAtMs ?? b.startedAtMs ?? 0) - (a.finishedAtMs ?? a.startedAtMs ?? 0));
}

export function reconcileResolvedBackgroundTasks(
  summary: BackgroundTasksSummary,
  resolvedMap: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
): BackgroundTasksSummary {
  if (resolvedMap.size === 0 || summary.running.length === 0) return summary;
  let changed = false;
  const nextRunning: BackgroundTaskItem[] = [];
  const movedToFinished: BackgroundTaskItem[] = [];

  for (const item of summary.running) {
    const resolved = resolvedMap.get(extractTaskToolCallId(item));
    if (isTerminalResolvedStatus(resolved)) {
      changed = true;
      movedToFinished.push(toFinishedTaskItem(item, resolved));
      continue;
    }
    const updated = applyRunningDiagnostics(item, resolved);
    if (updated !== item) changed = true;
    nextRunning.push(updated);
  }

  if (!changed) return summary;
  const nextFinished = sortFinishedTasks([...movedToFinished, ...summary.finished]);
  return {
    running: nextRunning,
    finished: nextFinished,
    totalCount: nextRunning.length + nextFinished.length,
    runningCount: nextRunning.length,
  };
}

const CLAUDE_MODEL_PATTERN = /claude|sonnet|opus|haiku/i;

function isAgyBatchCandidate(item: BackgroundTaskItem): boolean {
  if (item.kind !== 'subagent' || item.status !== 'running' || item.brokerManaged) return false;
  if (item.harness === 'claude-code') return false;
  return !CLAUDE_MODEL_PATTERN.test(item.resolvedModel || item.model || '');
}

function toAgyBatchRequestItem(
  item: BackgroundTaskItem,
  conversationId: string | null,
): AgySubagentBatchStatusRequestItem {
  const entry = item.subagentPaneEntry;
  const convId = entry?.conversationId || conversationId || undefined;
  const prompt = item.description || item.title;
  return {
    ...(convId ? { conversationId: convId } : {}),
    ...(entry?.messageId ? { messageId: entry.messageId } : {}),
    toolCallId: extractTaskToolCallId(item),
    ...(prompt ? { prompt } : {}),
    ...(item.role ? { role: item.role } : {}),
    ...(item.startedAtMs !== undefined ? { startedAt: new Date(item.startedAtMs).toISOString() } : {}),
  };
}

export function buildAgyBatchStatusItems(
  running: readonly BackgroundTaskItem[],
  conversationId: string | null,
): AgySubagentBatchStatusRequestItem[] {
  const out: AgySubagentBatchStatusRequestItem[] = [];
  for (const item of running) {
    if (!isAgyBatchCandidate(item)) continue;
    out.push(toAgyBatchRequestItem(item, conversationId));
    if (out.length >= 24) break;
  }
  return out;
}

export function toResolvedSubagentEntries(
  statuses: readonly AgySubagentBatchStatusItem[],
): ResolvedSubagentStatusEntry[] {
  return statuses
    .filter((s): s is AgySubagentBatchStatusItem & { toolCallId: string } => Boolean(s.toolCallId))
    .map((s) => ({
      toolCallId: s.toolCallId,
      status: s.status,
      isLikelyRunning: s.isLikelyRunning,
      ...(s.completedAt ? { completedAt: s.completedAt } : {}),
      ...(s.durationMs !== undefined ? { durationMs: s.durationMs } : {}),
      ...(s.childConversationId ? { childConversationId: s.childConversationId } : {}),
      ...(s.toolCallCount !== undefined ? { toolCallCount: s.toolCallCount } : {}),
      ...(s.activeBgTasks && s.activeBgTasks.length > 0 ? { activeBgTasks: s.activeBgTasks } : {}),
    }));
}
