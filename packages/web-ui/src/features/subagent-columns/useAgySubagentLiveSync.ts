/**
 * Purpose: React hook and pure helpers for live Antigravity native subagent disk transcript polling (2.5s interval) and snapshot merging.
 * Context: Hydrates AGY invoke_subagent panes in SubagentColumnPane with full thinking, child toolCalls, and finalOutput from disk logs.
 * Exports/Usage: Export isAgySubagentCandidate, mergeAgyLiveSnapshot, useAgySubagentLiveSync, and result/param types.
 * Prerequisites: React 19, ../../api/agySubagentClient.ts, ../../api/subagentSessionClient.ts, ../../store/daemonStore.ts, ../../types/index.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { i18n } from '../../i18n/index.ts';
import {
  fetchAgySubagentSession,
  type AgySubagentSessionRequest,
  type AgySubagentSessionSnapshot,
} from '../../api/agySubagentClient.ts';
import { isClaudeCliSubagentCandidate } from '../../api/subagentSessionClient.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { recordResolvedSubagentStatus } from '../../store/subagentResolvedStatusStore.ts';
import type { NormalizedToolCall, SubagentTrajectory } from '../../types/index.ts';
import type { UseClaudeCliSubagentLiveSyncResult } from './useClaudeCliSubagentLiveSync.ts';

const POLL_INTERVAL_MS = 2_500;
const MAX_UNAVAILABLE_TERMINAL_POLLS = 16;
const AGY_MODEL_PATTERN = /gemini|flash|hydrogen|neon|carbon|agy/i;
const STATUS_ONLY_OUTPUT_PATTERN = /^(?:completed|running|pending|done|ok|success|started|finished)\.?$/i;

export interface UseAgySubagentLiveSyncParams {
  conversationId?: string;
  messageId?: string;
  parentExternalSessionId?: string;
  agyAccountId?: string;
  baseUrl?: string;
  call?: NormalizedToolCall | null;
  subagent: SubagentTrajectory | null;
  roleLabel?: string;
  toolCallId?: string;
  enabled?: boolean;
}

export interface UseAgySubagentLiveSyncResult {
  snapshot: AgySubagentSessionSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  refresh: () => void;
  mergedSubagent: SubagentTrajectory | null;
  isAgyCandidate: boolean;
}

function hasSparseAgyState(subagent: SubagentTrajectory): boolean {
  const noTools = !subagent.toolCalls || subagent.toolCalls.length === 0;
  return noTools || !subagent.finalOutput || subagent.status === 'running';
}

export function isAgySubagentCandidate(
  subagent?: SubagentTrajectory | null,
  call?: NormalizedToolCall | null,
): boolean {
  if (isClaudeCliSubagentCandidate(call, subagent) || (!subagent && !call)) return false;
  if (subagent?.harness === 'agy') return true;
  if (call?.toolName === 'invoke_subagent' || call?.canonicalName === 'invoke_subagent') return true;
  if (subagent?.model && AGY_MODEL_PATTERN.test(subagent.model)) return true;
  return subagent ? hasSparseAgyState(subagent) : false;
}

function pickRicherThinking(baseThinking?: string, snapThinking?: string): string | undefined {
  const snapTrimmed = snapThinking?.trim() ?? '';
  const baseTrimmed = baseThinking?.trim() ?? '';
  if (!snapTrimmed) return baseThinking;
  return !baseTrimmed || snapThinking!.length >= baseThinking!.length ? snapThinking : baseThinking;
}

function pickRicherFinalOutput(baseOutput?: string, snapOutput?: string): string | undefined {
  const snapTrimmed = snapOutput?.trim() ?? '';
  const baseTrimmed = baseOutput?.trim() ?? '';
  if (!snapTrimmed) return baseOutput;
  if (!baseTrimmed || STATUS_ONLY_OUTPUT_PATTERN.test(baseTrimmed) || snapTrimmed.length >= baseTrimmed.length) {
    return snapOutput;
  }
  return baseOutput;
}

function resolveMergedStatus(
  baseStatus: SubagentTrajectory['status'] | undefined,
  snapshot: AgySubagentSessionSnapshot,
): SubagentTrajectory['status'] {
  if (snapshot.isLikelyRunning) return 'running';
  if (snapshot.status === 'completed' || snapshot.status === 'failed') return snapshot.status;
  return baseStatus ?? snapshot.status;
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

function mergeSnapshotMetadata(
  subagent: SubagentTrajectory | null | undefined,
  snapshot: AgySubagentSessionSnapshot,
): Partial<SubagentTrajectory> {
  return {
    agentId: snapshot.childConversationId ?? subagent?.agentId,
    description: subagent?.description || snapshot.prompt,
    prompt: subagent?.prompt || snapshot.prompt,
    model: snapshot.model || subagent?.model,
    startedAt: subagent?.startedAt || snapshot.startedAt,
    completedAt: snapshot.completedAt || subagent?.completedAt,
    durationMs: snapshot.durationMs ?? subagent?.durationMs,
  };
}

export function mergeAgyLiveSnapshot(
  subagent: SubagentTrajectory,
  snapshot: AgySubagentSessionSnapshot | null | undefined,
): SubagentTrajectory;
export function mergeAgyLiveSnapshot(
  subagent: SubagentTrajectory | null | undefined,
  snapshot: AgySubagentSessionSnapshot | null | undefined,
): SubagentTrajectory | null;
export function mergeAgyLiveSnapshot(
  subagent: SubagentTrajectory | null | undefined,
  snapshot: AgySubagentSessionSnapshot | null | undefined,
): SubagentTrajectory | null {
  if (!snapshot?.available) return subagent ?? null;
  const baseCount = subagent?.toolCalls?.length ?? 0;
  const toolCalls = snapshot.toolCalls.length > baseCount || baseCount === 0 ? snapshot.toolCalls : subagent?.toolCalls;
  return stripUndefined({
    ...(subagent ?? {}),
    ...mergeSnapshotMetadata(subagent, snapshot),
    thinking: pickRicherThinking(subagent?.thinking, snapshot.thinking),
    finalOutput: pickRicherFinalOutput(subagent?.finalOutput, snapshot.finalOutput),
    toolCalls,
    harness: subagent?.harness ?? 'agy',
    status: resolveMergedStatus(subagent?.status, snapshot),
  }) as SubagentTrajectory;
}

function buildAgySessionRequest(params: {
  conversationId?: string;
  messageId?: string;
  parentExternalSessionId?: string;
  agyAccountId?: string;
  roleLabel?: string;
  toolCallId?: string;
  call?: NormalizedToolCall | null;
  subagent: SubagentTrajectory | null;
}): AgySubagentSessionRequest {
  const { conversationId, messageId, parentExternalSessionId, agyAccountId, roleLabel, toolCallId, call, subagent } = params;
  return stripUndefined({
    conversationId: conversationId || undefined,
    messageId: messageId || undefined,
    parentExternalSessionId: parentExternalSessionId || undefined,
    agyAccountId: agyAccountId || undefined,
    roleLabel: roleLabel || subagent?.subagentType || undefined,
    promptSnippet: subagent?.prompt ?? subagent?.description ?? undefined,
    startedAt: subagent?.startedAt || undefined,
    toolCallId: toolCallId || call?.toolCallId || undefined,
  }) as AgySubagentSessionRequest;
}

function shouldContinueAgyPolling(params: {
  snapshot: AgySubagentSessionSnapshot | null;
  subagentStatus?: SubagentTrajectory['status'];
  parentCallStatus?: NormalizedToolCall['status'];
  unavailableCount: number;
}): boolean {
  const { snapshot, subagentStatus, parentCallStatus, unavailableCount } = params;
  const subActive = subagentStatus === 'running' || subagentStatus === 'pending';
  if (!snapshot?.available) {
    const parentDone = !subActive && (parentCallStatus === 'completed' || parentCallStatus === 'failed');
    return !(parentDone && unavailableCount >= MAX_UNAVAILABLE_TERMINAL_POLLS);
  }
  if (snapshot.isLikelyRunning || subActive) return true;
  return snapshot.status !== 'completed' && snapshot.status !== 'failed';
}

interface AgyPollLoopOptions {
  baseUrl: string;
  requestRef: { current: AgySubagentSessionRequest };
  statusRef: { current: { subagentStatus?: SubagentTrajectory['status']; callStatus?: NormalizedToolCall['status'] } };
  hasSnapshotRef: { current: boolean };
  setSnapshot: (s: AgySubagentSessionSnapshot) => void;
  setLoading: (v: boolean) => void;
  setRefreshing: (v: boolean) => void;
  setError: (e: string | null) => void;
}

async function executeAgyPollStep(
  opts: AgyPollLoopOptions,
  ctrl: AbortController,
  isInitialOrManual: boolean,
  getState: () => { disposed: boolean; unavailableCount: number },
  setUnavailableCount: (n: number) => void,
  scheduleNext: (snap: AgySubagentSessionSnapshot | null) => void,
): Promise<void> {
  if (isInitialOrManual) {
    if (!opts.hasSnapshotRef.current) opts.setLoading(true);
    opts.setRefreshing(true);
  }
  try {
    const next = await fetchAgySubagentSession(opts.baseUrl, opts.requestRef.current, ctrl.signal);
    if (getState().disposed) return;
    setUnavailableCount(next.available ? 0 : getState().unavailableCount + 1);
    opts.setSnapshot(next);
    opts.setError(null);
    scheduleNext(next);
  } catch (err) {
    if (getState().disposed || ctrl.signal.aborted) return;
    setUnavailableCount(getState().unavailableCount + 1);
    opts.setError(err instanceof Error ? err.message : i18n.t('workspace:subagent.agyLoadFailed'));
    scheduleNext(null);
  } finally {
    if (!getState().disposed) { opts.setLoading(false); opts.setRefreshing(false); }
  }
}

function startAgyPollLoop(opts: AgyPollLoopOptions): () => void {
  let disposed = false;
  let timerId: number | null = null;
  let unavailableCount = 0;
  let activeAbort: AbortController | null = null;

  const scheduleNext = (snap: AgySubagentSessionSnapshot | null): void => {
    const keep = shouldContinueAgyPolling({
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
    void executeAgyPollStep(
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

function useSyncResolvedAgyStatus(snapshot: AgySubagentSessionSnapshot | null, resolvedToolCallId: string): void {
  useEffect(() => {
    if (!snapshot?.available || !resolvedToolCallId) return;
    recordResolvedSubagentStatus(resolvedToolCallId, {
      status: snapshot.status ?? (snapshot.isLikelyRunning ? 'running' : 'completed'),
      isLikelyRunning: Boolean(snapshot.isLikelyRunning),
      ...(snapshot.completedAt ? { completedAt: snapshot.completedAt } : {}),
      ...(snapshot.durationMs !== undefined ? { durationMs: snapshot.durationMs } : {}),
      ...(snapshot.childConversationId ? { childConversationId: snapshot.childConversationId } : {}),
      toolCallCount: snapshot.toolCalls.length,
    });
  }, [snapshot, resolvedToolCallId]);
}

export function useAgySubagentLiveSync(params: UseAgySubagentLiveSyncParams): UseAgySubagentLiveSyncResult {
  const { conversationId, messageId, parentExternalSessionId, agyAccountId, baseUrl, call = null, subagent, roleLabel, toolCallId, enabled } = params;
  const storeBaseUrl = useDaemonStore((state) => state.daemonBaseUrl);
  const resolvedBaseUrl = baseUrl ?? storeBaseUrl;
  const isAgyCandidate = useMemo(() => isAgySubagentCandidate(subagent, call), [subagent, call]);
  const isActive = enabled ?? isAgyCandidate;
  const request = useMemo(
    () => buildAgySessionRequest({ conversationId, messageId, parentExternalSessionId, agyAccountId, roleLabel, toolCallId, call, subagent }),
    [conversationId, messageId, parentExternalSessionId, agyAccountId, roleLabel, toolCallId, call, subagent],
  );
  const requestKey = useMemo(() => JSON.stringify([resolvedBaseUrl, request]), [resolvedBaseUrl, request]);
  const [snapshot, setSnapshot] = useState<AgySubagentSessionSnapshot | null>(null);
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

  useEffect(() => { setSnapshot(null); setError(null); }, [requestKey]);
  useEffect(() => {
    if (!isActive) { setLoading(false); setRefreshing(false); return; }
    return startAgyPollLoop({
      baseUrl: resolvedBaseUrl, requestRef, statusRef, hasSnapshotRef,
      setSnapshot, setLoading, setRefreshing, setError,
    });
  }, [resolvedBaseUrl, isActive, requestKey, manualNonce, parentActive]);

  const resolvedToolCallId = toolCallId || call?.toolCallId || '';
  useSyncResolvedAgyStatus(snapshot, resolvedToolCallId);

  const refresh = useCallback(() => { if (isActive) setManualNonce((n) => n + 1); }, [isActive]);
  const mergedSubagent = useMemo(() => (isActive ? mergeAgyLiveSnapshot(subagent, snapshot) : subagent), [isActive, subagent, snapshot]);
  return { snapshot, loading, refreshing, error, refresh, mergedSubagent, isAgyCandidate };
}

export interface UnifiedSubagentLiveSync {
  active: boolean;
  kind: 'claude' | 'agy' | null;
  loading: boolean;
  refreshing: boolean;
  isLikelyRunning: boolean;
  sourceLabel: string | null;
  refreshLabel: string;
  loadingText: string;
  refreshNow: () => void;
}

function buildClaudeLiveSourceLabel(liveSync: UseClaudeCliSubagentLiveSyncResult): string | null {
  if (liveSync.snapshot?.available && liveSync.snapshot.sessionId) return `Claude ${liveSync.snapshot.sessionId.slice(0, 8)}`;
  if (liveSync.loading) return i18n.t('workspace:subagent.loadingClaudeSession');
  return liveSync.snapshot?.available ? i18n.t('workspace:subagent.claudeSession') : null;
}

function buildAgyLiveSourceLabel(liveSync: UseAgySubagentLiveSyncResult): string | null {
  if (liveSync.snapshot?.available && liveSync.snapshot.childConversationId) return `AGY ${liveSync.snapshot.childConversationId.slice(0, 8)}`;
  if (liveSync.loading) return i18n.t('workspace:subagent.loadingAgySession');
  return liveSync.snapshot?.available ? i18n.t('workspace:subagent.agySession') : null;
}

export function buildUnifiedSubagentLiveSync(
  claudeSync: UseClaudeCliSubagentLiveSyncResult,
  agySync: UseAgySubagentLiveSyncResult,
  agyEligible: boolean,
): UnifiedSubagentLiveSync {
  if (claudeSync.isClaudeCandidate) {
    return {
      active: true, kind: 'claude', loading: claudeSync.loading, refreshing: claudeSync.refreshing,
      isLikelyRunning: Boolean(claudeSync.snapshot?.isLikelyRunning), sourceLabel: buildClaudeLiveSourceLabel(claudeSync),
      refreshLabel: i18n.t('workspace:subagent.refreshClaude'), loadingText: i18n.t('workspace:subagent.loadingClaudeLog'), refreshNow: claudeSync.refreshNow,
    };
  }
  if (agyEligible) {
    return {
      active: true, kind: 'agy', loading: agySync.loading, refreshing: agySync.refreshing,
      isLikelyRunning: Boolean(agySync.snapshot?.isLikelyRunning), sourceLabel: buildAgyLiveSourceLabel(agySync),
      refreshLabel: i18n.t('workspace:subagent.refreshAgy'), loadingText: i18n.t('workspace:subagent.loadingAgyLog'), refreshNow: agySync.refresh,
    };
  }
  return {
    active: false, kind: null, loading: false, refreshing: false, isLikelyRunning: false,
    sourceLabel: null, refreshLabel: '', loadingText: '', refreshNow: () => {},
  };
}
