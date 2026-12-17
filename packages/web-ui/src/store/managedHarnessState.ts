/**
 * Purpose: Pure, immutable state reducers for Broker-managed child harness runs in DaemonState.
 * Context: Keeps daemonState.ts <= 500 lines while providing deterministic snapshot and SSE upsert semantics.
 * Exports/Usage: Export sortManagedHarnessRuns, applyManagedHarnessesSnapshot, upsertManagedHarnessRun, setConversationManagedHarnesses, replaceConversationManagedHarnesses.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../types/index.ts, ./daemonState.ts.
 */
import { compareLocaleText } from '../i18n/index.ts';
import type { ManagedHarnessRunRecord } from '../types/index.ts';
import type { DaemonState } from './daemonState.ts';

export function sortManagedHarnessRuns(runs: readonly ManagedHarnessRunRecord[]): ManagedHarnessRunRecord[] {
  return [...runs].sort((a, b) => {
    const aRunning = a.status === 'running' ? 0 : 1;
    const bRunning = b.status === 'running' ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    const cmp = compareLocaleText(b.startedAt, a.startedAt);
    if (cmp !== 0) return cmp;
    return compareLocaleText(a.runId, b.runId);
  });
}

function mergeRunLists(
  existing: readonly ManagedHarnessRunRecord[],
  incoming: readonly ManagedHarnessRunRecord[],
): ManagedHarnessRunRecord[] {
  const byId = new Map<string, ManagedHarnessRunRecord>();
  for (const run of existing) {
    if (run && run.runId) byId.set(run.runId, run);
  }
  for (const run of incoming) {
    if (run && run.runId) byId.set(run.runId, run);
  }
  return sortManagedHarnessRuns(Array.from(byId.values()));
}

export function applyManagedHarnessesSnapshot(
  state: DaemonState,
  runs: readonly ManagedHarnessRunRecord[],
): DaemonState {
  if (runs.length === 0) return state;
  const grouped = new Map<string, ManagedHarnessRunRecord[]>();
  for (const run of runs) {
    if (!run || !run.runId || !run.parentConversationId) continue;
    const list = grouped.get(run.parentConversationId) ?? [];
    list.push(run);
    grouped.set(run.parentConversationId, list);
  }
  if (grouped.size === 0) return state;

  const nextByConv: Record<string, ManagedHarnessRunRecord[]> = { ...state.managedHarnessesByConv };
  for (const [convId, incoming] of grouped.entries()) {
    nextByConv[convId] = mergeRunLists(state.managedHarnessesByConv[convId] ?? [], incoming);
  }
  return { ...state, managedHarnessesByConv: nextByConv };
}

export function upsertManagedHarnessRun(
  state: DaemonState,
  run: ManagedHarnessRunRecord,
): DaemonState {
  if (!run || !run.runId || !run.parentConversationId) return state;
  const current = state.managedHarnessesByConv[run.parentConversationId] ?? [];
  const nextList = mergeRunLists(current, [run]);
  return {
    ...state,
    managedHarnessesByConv: {
      ...state.managedHarnessesByConv,
      [run.parentConversationId]: nextList,
    },
  };
}

export function setConversationManagedHarnesses(
  state: DaemonState,
  conversationId: string,
  runs: readonly ManagedHarnessRunRecord[],
): DaemonState {
  const filtered = runs.filter((r) => Boolean(r && r.runId && (!r.parentConversationId || r.parentConversationId === conversationId)));
  return {
    ...state,
    managedHarnessesByConv: {
      ...state.managedHarnessesByConv,
      [conversationId]: sortManagedHarnessRuns(filtered),
    },
  };
}

export const replaceConversationManagedHarnesses = setConversationManagedHarnesses;
