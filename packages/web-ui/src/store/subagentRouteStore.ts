/**
 * Purpose: Lightweight external store tracking per-conversation Level-3 visibility and remembered subagent pane stacks.
 * Context: Keeps Level-3 route retention cleanly isolated from daemonState.ts so Lane 2 stays 100% file-disjoint from Lane 3.
 * Exports/Usage: Export subagentRouteStore, useSubagentRouteStore, and SubagentRouteStore from './subagentRouteStore.ts'.
 * Prerequisites: React 19 (useSyncExternalStore), ../types/index.ts, ./subagentRouteModel.ts.
 */
import { useSyncExternalStore } from 'react';
import type { SubagentPaneEntry } from '../types/index.ts';
import {
  applySubagentRouteOpened,
  applySubagentRouteParked,
  createInitialSubagentRouteState,
  type SubagentRouteVisibilityState,
} from './subagentRouteModel.ts';

export interface SubagentRouteStore {
  getState(): SubagentRouteVisibilityState;
  subscribe(listener: () => void): () => void;
  recordOpened(conversationId: string, panes: readonly SubagentPaneEntry[]): void;
  parkRoute(conversationId: string, panesToRemember?: readonly SubagentPaneEntry[]): void;
  reset(): void;
}

function createSubagentRouteStore(): SubagentRouteStore {
  let state = createInitialSubagentRouteState();
  const listeners = new Set<() => void>();

  const setState = (next: SubagentRouteVisibilityState): void => {
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    recordOpened(conversationId, panes) {
      setState(applySubagentRouteOpened(state, conversationId, panes));
    },
    parkRoute(conversationId, panesToRemember) {
      setState(applySubagentRouteParked(state, conversationId, panesToRemember));
    },
    reset() {
      setState(createInitialSubagentRouteState());
    },
  };
}

export const subagentRouteStore = createSubagentRouteStore();

export function useSubagentRouteStore(): SubagentRouteVisibilityState {
  return useSyncExternalStore(
    subagentRouteStore.subscribe,
    subagentRouteStore.getState,
    subagentRouteStore.getState,
  );
}
