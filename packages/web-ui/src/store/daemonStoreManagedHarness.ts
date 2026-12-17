/**
 * Purpose: Store actions for Broker-managed child harnesses (hydrate list, steer, abort, open Col 3 pane).
 * Context: Keeps daemonStore.ts <= 500 lines while integrating managedHarnessesClient and managedHarnessState.
 * Exports/Usage: Export ManagedHarnessStoreActions, buildManagedHarnessPaneEntry, buildManagedHarnessActions, loadConversationManagedHarnessesNonFatal.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../api/managedHarnessesClient.ts, ./managedHarnessState.ts.
 */
import {
  abortManagedHarnessRun,
  continueManagedHarnessRun,
  listConversationManagedHarnesses,
  steerManagedHarnessRun,
  type ContinueManagedHarnessRequestOptions,
  type SteerManagedHarnessRequestOptions,
} from '../api/managedHarnessesClient.ts';
import type {
  ManagedHarnessContinueResponse,
  ManagedHarnessRunRecord,
  ManagedHarnessSteerResponse,
  SubagentPaneEntry,
} from '../types/index.ts';
import type { DaemonState } from './daemonState.ts';
import type { StoreRuntime } from './daemonSse.ts';
import { setConversationManagedHarnesses, upsertManagedHarnessRun } from './managedHarnessState.ts';

export interface ManagedHarnessStoreActions {
  loadManagedHarnesses(conversationId: string): Promise<ManagedHarnessRunRecord[]>;
  steerManagedHarness(runId: string, text: string, options?: SteerManagedHarnessRequestOptions): Promise<ManagedHarnessSteerResponse>;
  abortManagedHarness(runId: string): Promise<ManagedHarnessRunRecord>;
  continueManagedHarness(runId: string, text: string, options?: ContinueManagedHarnessRequestOptions): Promise<ManagedHarnessContinueResponse>;
  openManagedHarnessPane(run: ManagedHarnessRunRecord): void;
}

export function buildManagedHarnessPaneEntry(run: ManagedHarnessRunRecord): SubagentPaneEntry {
  return {
    paneId: `managed:${run.runId}`,
    conversationId: run.parentConversationId,
    threadId: run.parentThreadId ?? null,
    rootToolCallId: run.runId,
    pathToolCallIds: [run.runId],
    depth: 1,
    roleLabel: run.role || run.title || run.harness,
    modelLabel: run.resolvedModel || run.requestedModel || null,
    managedRunId: run.runId,
    harness: run.harness,
  };
}

function resolveBaseUrl(rt: StoreRuntime): string {
  return rt.getState().daemonBaseUrl || rt.getClient().baseUrl || '';
}

export async function loadConversationManagedHarnessesNonFatal(
  baseUrl: string,
  setState: (updater: (prev: DaemonState) => DaemonState) => void,
  conversationId: string,
): Promise<void> {
  try {
    const res = await listConversationManagedHarnesses(baseUrl, conversationId);
    if (!Array.isArray(res.runs)) return;
    setState((prev) => setConversationManagedHarnesses(prev, conversationId, res.runs));
  } catch {
    // Non-fatal: older daemons or offline mocks may not expose /managed-harnesses.
  }
}

export function buildManagedHarnessActions(rt: StoreRuntime): ManagedHarnessStoreActions {
  return {
    async loadManagedHarnesses(conversationId) {
      const res = await listConversationManagedHarnesses(resolveBaseUrl(rt), conversationId);
      const runs = Array.isArray(res.runs) ? res.runs : [];
      rt.setState((prev) => setConversationManagedHarnesses(prev, conversationId, runs));
      return runs;
    },
    async steerManagedHarness(runId, text, options) {
      return steerManagedHarnessRun(resolveBaseUrl(rt), runId, text, options);
    },
    async abortManagedHarness(runId) {
      const res = await abortManagedHarnessRun(resolveBaseUrl(rt), runId);
      if (res?.run) {
        rt.setState((prev) => upsertManagedHarnessRun(prev, res.run));
      }
      return res.run;
    },
    async continueManagedHarness(runId, text, options) {
      const res = await continueManagedHarnessRun(resolveBaseUrl(rt), runId, text, options);
      rt.setState((prev) => {
        let nextState = res.run ? upsertManagedHarnessRun(prev, res.run) : prev;
        if (res.outcome === 'continued' && res.runId && res.runId !== runId) {
          const updatedPanes = nextState.openSubagentPanes.map((pane) => {
            if (pane.managedRunId !== runId) return pane;
            return res.run
              ? { ...buildManagedHarnessPaneEntry(res.run), depth: pane.depth }
              : {
                  ...pane,
                  paneId: `managed:${res.runId}`,
                  managedRunId: res.runId,
                  rootToolCallId: res.runId,
                  pathToolCallIds: [res.runId],
                };
          });
          nextState = { ...nextState, openSubagentPanes: updatedPanes };
        }
        return nextState;
      });
      return res;
    },
    openManagedHarnessPane(run) {
      const entry = buildManagedHarnessPaneEntry(run);
      rt.setState((prev) => ({ ...prev, openSubagentPanes: [entry] }));
    },
  };
}
