/**
 * Purpose: React hook for live disk-backed Claude Code CLI subagent JSONL polling (1.5s active interval) and manual refresh.
 * Context: Hydrates sparse/blank Claude subagent panes in SubagentColumnPane without requiring daemon SSE replay.
 * Exports/Usage: Export useClaudeCliSubagentLiveSync, UseClaudeCliSubagentLiveSyncParams, and UseClaudeCliSubagentLiveSyncResult.
 * Prerequisites: React 19, ../../api/subagentSessionClient.ts, ../../types/index.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { i18n } from '../../i18n/index.ts';
import {
  extractCommandFromToolCall,
  fetchClaudeCliSubagentSession,
  isClaudeCliSubagentCandidate,
  mergeClaudeLiveSnapshot,
  type ClaudeCliSubagentSessionRequest,
  type ClaudeCliSubagentSessionSnapshot,
} from '../../api/subagentSessionClient.ts';
import type { NormalizedToolCall, SubagentTrajectory } from '../../types/index.ts';

const POLL_INTERVAL_MS = 1_500;
const MAX_UNAVAILABLE_TERMINAL_POLLS = 20;

export interface UseClaudeCliSubagentLiveSyncParams {
  baseUrl: string;
  cwd?: string;
  call: NormalizedToolCall | null;
  subagent: SubagentTrajectory | null;
}

export interface UseClaudeCliSubagentLiveSyncResult {
  snapshot: ClaudeCliSubagentSessionSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  refreshNow: () => void;
  mergedSubagent: SubagentTrajectory | null;
  isClaudeCandidate: boolean;
}

function buildClaudeSessionRequest(
  cwd: string | undefined,
  call: NormalizedToolCall | null,
  subagent: SubagentTrajectory | null,
): ClaudeCliSubagentSessionRequest {
  const command = extractCommandFromToolCall(call);
  const promptSnippet = subagent?.prompt ?? subagent?.description;
  return {
    ...(cwd ? { cwd } : {}),
    ...(subagent?.agentId ? { sessionId: subagent.agentId } : {}),
    ...(command ? { command } : {}),
    ...(subagent?.subagentType ? { agentType: subagent.subagentType } : {}),
    ...(promptSnippet ? { promptSnippet } : {}),
    ...(subagent?.startedAt ? { startedAt: subagent.startedAt } : {}),
  };
}

function shouldContinuePolling(params: {
  snapshot: ClaudeCliSubagentSessionSnapshot | null;
  subagentStatus?: SubagentTrajectory['status'];
  parentCallStatus?: NormalizedToolCall['status'];
  unavailableCount: number;
}): boolean {
  const { snapshot, subagentStatus, parentCallStatus, unavailableCount } = params;
  const subActive = subagentStatus === 'running' || subagentStatus === 'pending';
  if (!snapshot || !snapshot.available) {
    const parentTerminal = !subActive && (parentCallStatus === 'completed' || parentCallStatus === 'failed');
    return !(parentTerminal && unavailableCount >= MAX_UNAVAILABLE_TERMINAL_POLLS);
  }
  if (snapshot.isLikelyRunning || subActive) return true;
  if (snapshot.status === 'completed' || snapshot.status === 'failed') return false;
  return true;
}

function resolveRequestKey(baseUrl: string, req: ClaudeCliSubagentSessionRequest): string {
  return JSON.stringify([baseUrl, req.cwd ?? '', req.sessionId ?? '', req.command ?? '', req.agentType ?? '', req.promptSnippet ?? '', req.startedAt ?? '']);
}

interface PollLoopOptions {
  baseUrl: string;
  requestRef: { current: ClaudeCliSubagentSessionRequest };
  statusRef: { current: { subagentStatus?: SubagentTrajectory['status']; callStatus?: NormalizedToolCall['status'] } };
  hasSnapshotRef: { current: boolean };
  setSnapshot: (s: ClaudeCliSubagentSessionSnapshot) => void;
  setLoading: (v: boolean) => void;
  setRefreshing: (v: boolean) => void;
  setError: (e: string | null) => void;
}

async function executeClaudePollStep(
  opts: PollLoopOptions,
  ctrl: AbortController,
  isInitialOrManual: boolean,
  getState: () => { disposed: boolean; unavailableCount: number },
  setUnavailableCount: (n: number) => void,
  scheduleNext: (snap: ClaudeCliSubagentSessionSnapshot | null) => void,
): Promise<void> {
  if (isInitialOrManual && !opts.hasSnapshotRef.current) opts.setLoading(true);
  if (isInitialOrManual) opts.setRefreshing(true);
  try {
    const next = await fetchClaudeCliSubagentSession(opts.baseUrl, opts.requestRef.current, ctrl.signal);
    if (getState().disposed) return;
    setUnavailableCount(next.available ? 0 : getState().unavailableCount + 1);
    opts.setSnapshot(next);
    opts.setError(null);
    scheduleNext(next);
  } catch (err) {
    if (getState().disposed || ctrl.signal.aborted) return;
    setUnavailableCount(getState().unavailableCount + 1);
    opts.setError(err instanceof Error ? err.message : i18n.t('workspace:subagent.claudeLoadFailed'));
    scheduleNext(null);
  } finally {
    if (!getState().disposed) {
      opts.setLoading(false);
      opts.setRefreshing(false);
    }
  }
}

function startClaudePollLoop(opts: PollLoopOptions): () => void {
  let disposed = false;
  let timerId: number | null = null;
  let unavailableCount = 0;
  let activeAbort: AbortController | null = null;

  const scheduleNext = (snap: ClaudeCliSubagentSessionSnapshot | null): void => {
    const keep = shouldContinuePolling({
      snapshot: snap,
      subagentStatus: opts.statusRef.current.subagentStatus,
      parentCallStatus: opts.statusRef.current.callStatus,
      unavailableCount,
    });
    if (keep && !disposed) {
      timerId = window.setTimeout(() => void runPoll(false), POLL_INTERVAL_MS);
    }
  };

  const runPoll = (isInitialOrManual: boolean): void => {
    activeAbort?.abort();
    const ctrl = new AbortController();
    activeAbort = ctrl;
    void executeClaudePollStep(
      opts,
      ctrl,
      isInitialOrManual,
      () => ({ disposed, unavailableCount }),
      (n) => { unavailableCount = n; },
      scheduleNext,
    );
  };

  runPoll(true);
  return () => {
    disposed = true;
    activeAbort?.abort();
    if (timerId !== null) window.clearTimeout(timerId);
  };
}

export function useClaudeCliSubagentLiveSync({
  baseUrl,
  cwd,
  call,
  subagent,
}: UseClaudeCliSubagentLiveSyncParams): UseClaudeCliSubagentLiveSyncResult {
  const isClaudeCandidate = useMemo(() => isClaudeCliSubagentCandidate(call, subagent), [call, subagent]);
  const request = useMemo(() => buildClaudeSessionRequest(cwd, call, subagent), [cwd, call, subagent]);
  const requestKey = useMemo(() => resolveRequestKey(baseUrl, request), [baseUrl, request]);
  const [snapshot, setSnapshot] = useState<ClaudeCliSubagentSessionSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manualNonce, setManualNonce] = useState(0);
  const statusRef = useRef({ subagentStatus: subagent?.status, callStatus: call?.status });
  statusRef.current = { subagentStatus: subagent?.status, callStatus: call?.status };
  const requestRef = useRef(request);
  requestRef.current = request;
  const hasSnapshotRef = useRef(false);
  hasSnapshotRef.current = snapshot !== null;
  const parentActive = subagent?.status === 'running' || subagent?.status === 'pending';

  useEffect(() => {
    setSnapshot(null);
    setError(null);
  }, [requestKey]);

  useEffect(() => {
    if (!isClaudeCandidate) {
      setLoading(false);
      setRefreshing(false);
      return;
    }
    return startClaudePollLoop({
      baseUrl, requestRef, statusRef, hasSnapshotRef, setSnapshot, setLoading, setRefreshing, setError,
    });
  }, [baseUrl, isClaudeCandidate, requestKey, manualNonce, parentActive]);

  const refreshNow = useCallback(() => {
    if (isClaudeCandidate) setManualNonce((n) => n + 1);
  }, [isClaudeCandidate]);

  const mergedSubagent = useMemo(() => mergeClaudeLiveSnapshot(subagent, snapshot), [subagent, snapshot]);
  return { snapshot, loading, refreshing, error, refreshNow, mergedSubagent, isClaudeCandidate };
}
