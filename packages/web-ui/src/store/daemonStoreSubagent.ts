/**
 * Purpose: Store actions managing the cascading subagent pane stack and persistent Level-3 route visibility/retention.
 * Context: Extracted from daemonStore.ts to maintain <= 500 lines/file while preserving remembered Level-3 stacks across L2 returns.
 * Exports/Usage: Export SubagentStoreActions and buildSubagentPaneActions from './daemonStoreSubagent.ts'.
 * Prerequisites: ../types/index.ts, ./daemonSse.ts, ./storage.ts, ./subagentRouteStore.ts.
 */
import type { SubagentPaneEntry } from '../types/index.ts';
import type { StoreRuntime } from './daemonSse.ts';
import { clampSubagentPaneWidth, writeStoredSubagentPaneWidth } from './storage.ts';
import { subagentRouteStore } from './subagentRouteStore.ts';

export interface SubagentStoreActions {
  openSubagentPane(entry: SubagentPaneEntry): void;
  closeSubagentPaneFromDepth(depth: number): void;
  clearSubagentPanes(): void;
  setSubagentPaneWidth(width: number): void;
}

export function buildSubagentPaneActions(rt: StoreRuntime): SubagentStoreActions {
  return {
    openSubagentPane(entry) {
      const targetDepth = Math.max(1, entry.depth || entry.pathToolCallIds.length || 1);
      const normalized: SubagentPaneEntry = { ...entry, depth: targetDepth };
      let nextPanes: SubagentPaneEntry[] = [];
      rt.setState((prev) => {
        const sameConv = prev.openSubagentPanes.filter((p) => p.conversationId === normalized.conversationId);
        nextPanes = [...sameConv.slice(0, targetDepth - 1), normalized];
        return { ...prev, openSubagentPanes: nextPanes };
      });
      subagentRouteStore.recordOpened(normalized.conversationId, nextPanes);
    },
    closeSubagentPaneFromDepth(depth) {
      const cutoff = Math.max(0, depth - 1);
      const prevPanes = rt.getState().openSubagentPanes;
      if (cutoff >= prevPanes.length) return;
      const nextPanes = prevPanes.slice(0, cutoff);
      const convId = prevPanes[0]?.conversationId;
      rt.setState((prev) => (cutoff >= prev.openSubagentPanes.length ? prev : { ...prev, openSubagentPanes: prev.openSubagentPanes.slice(0, cutoff) }));
      if (!convId) return;
      if (nextPanes.length === 0) subagentRouteStore.parkRoute(convId, prevPanes);
      else subagentRouteStore.recordOpened(convId, nextPanes);
    },
    clearSubagentPanes() {
      const prevPanes = rt.getState().openSubagentPanes;
      const convId = prevPanes[0]?.conversationId;
      if (convId && prevPanes.length > 0) subagentRouteStore.parkRoute(convId, prevPanes);
      rt.setState((prev) => (prev.openSubagentPanes.length === 0 ? prev : { ...prev, openSubagentPanes: [] }));
    },
    setSubagentPaneWidth(width) {
      const clamped = clampSubagentPaneWidth(width);
      writeStoredSubagentPaneWidth(clamped);
      rt.setState((prev) => (prev.subagentPaneWidth === clamped ? prev : { ...prev, subagentPaneWidth: clamped }));
    },
  };
}
