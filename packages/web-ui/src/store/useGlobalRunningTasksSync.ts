/**
 * Purpose: Root App-level global poller syncing unresolved AGY invoke_subagent statuses into subagentResolvedStatusStore.
 * Context: Mounted once in App.tsx so status updates continue even when the Right Sidebar is closed, stopping cleanly when idle.
 * Exports/Usage: Export GLOBAL_AGY_POLL_MS and useGlobalRunningTasksSync.
 * Prerequisites: React 19, ./daemonStore.ts, ./runningTasksSelector.ts, ./subagentResolvedStatusStore.ts, ../api/agySubagentClient.ts.
 */
import { useEffect, useMemo, useRef } from 'react';
import { fetchAgySubagentStatusBatch } from '../api/agySubagentClient.ts';
import { useDaemonStore } from './daemonStore.ts';
import { collectUnresolvedAgyBatchItems } from './runningTasksSelector.ts';
import {
  recordResolvedSubagentStatuses,
  toResolvedSubagentEntries,
  useResolvedSubagentStatuses,
} from './subagentResolvedStatusStore.ts';

export const GLOBAL_AGY_POLL_MS = 3_000;

export function useGlobalRunningTasksSync(): void {
  const activeTurnsByScope = useDaemonStore((s) => s.activeTurnsByScope);
  const messagesByScope = useDaemonStore((s) => s.messagesByScope);
  const baseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const resolvedStatuses = useResolvedSubagentStatuses();

  const items = useMemo(
    () => collectUnresolvedAgyBatchItems(activeTurnsByScope, resolvedStatuses, messagesByScope),
    [activeTurnsByScope, resolvedStatuses, messagesByScope],
  );
  const itemsKey = useMemo(
    () => items.map((item) => item.toolCallId ?? '').filter(Boolean).sort().join('|'),
    [items],
  );
  const itemsRef = useRef(items);
  itemsRef.current = items;

  useEffect(() => {
    if (!itemsKey || !baseUrl) return;
    let cancelled = false;
    let inFlight = false;

    const runPoll = (): void => {
      if (cancelled || inFlight || itemsRef.current.length === 0) return;
      inFlight = true;
      void fetchAgySubagentStatusBatch(baseUrl, itemsRef.current)
        .then((statuses) => {
          if (!cancelled && statuses.length > 0) {
            recordResolvedSubagentStatuses(toResolvedSubagentEntries(statuses));
          }
        })
        .catch(() => { /* ignore transient poll failure */ })
        .finally(() => {
          inFlight = false;
        });
    };

    runPoll();
    const timerId = window.setInterval(runPoll, GLOBAL_AGY_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timerId);
    };
  }, [itemsKey, baseUrl]);
}
