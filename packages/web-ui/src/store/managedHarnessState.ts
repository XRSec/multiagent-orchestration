/**
 * Purpose: Pure, immutable state reducers for Broker-managed child harness runs in DaemonState.
 * Context: Keeps daemonState.ts <= 500 lines while providing deterministic snapshot and SSE upsert semantics.
 * Exports/Usage: Export sortManagedHarnessRuns, applyManagedHarnessesSnapshot, upsertManagedHarnessRun, setConversationManagedHarnesses, replaceConversationManagedHarnesses.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../types/index.ts, ./daemonState.ts.
 */
import { compareLocaleText } from '../i18n/index.ts';
import type { DaemonStreamEnvelope, ManagedHarnessRunRecord, NormalizedToolCall } from '../types/index.ts';
import type { DaemonState } from './daemonState.ts';

const MAX_FINISHED_MANAGED_RUNS_PER_CONV = 60;
const CLIENT_PROMPT_PREVIEW_CHARS = 512;
const CLIENT_OUTPUT_TAIL_CHARS = 2048;
const CLIENT_TOOL_SUMMARY_CHARS = 240;

function truncateHead(raw: string, maxChars: number): string {
  return raw.length <= maxChars ? raw : `${raw.slice(0, Math.max(0, maxChars - 1))}…`;
}

function truncateTail(raw: string, maxChars: number): string {
  return raw.length <= maxChars ? raw : `…${raw.slice(raw.length - Math.max(0, maxChars - 1))}`;
}

function compactSingleToolCall(call: NormalizedToolCall): NormalizedToolCall {
  const summary = typeof call.summary === 'string' && call.summary.trim()
    ? truncateHead(call.summary.trim(), CLIENT_TOOL_SUMMARY_CHARS)
    : undefined;
  return {
    toolCallId: call.toolCallId,
    canonicalName: call.canonicalName,
    kind: call.kind,
    ...(call.serverName ? { serverName: call.serverName } : {}),
    toolName: call.toolName,
    arguments: {},
    status: call.status,
    ...(summary ? { summary } : {}),
  };
}

function resolveLatestToolName(run: ManagedHarnessRunRecord, lastCall?: NormalizedToolCall): string | null {
  if (run.latestToolName !== undefined) return run.latestToolName;
  if (!lastCall) return null;
  return lastCall.toolName || lastCall.canonicalName || null;
}

function resolveLatestToolSummary(run: ManagedHarnessRunRecord, latestToolName: string | null, lastCall?: NormalizedToolCall): string | null {
  if (run.latestToolSummary !== undefined) return run.latestToolSummary;
  const raw = typeof lastCall?.summary === 'string' && lastCall.summary.trim() ? lastCall.summary.trim() : (latestToolName ?? '');
  return raw ? truncateHead(raw, CLIENT_TOOL_SUMMARY_CHARS) : null;
}

function resolveToolMeta(run: ManagedHarnessRunRecord, lastCall?: NormalizedToolCall) {
  const calls = Array.isArray(run.toolCalls) ? run.toolCalls : [];
  const latestToolName = resolveLatestToolName(run, lastCall);
  return {
    toolCallCount: run.toolCallCount ?? calls.length,
    latestToolName,
    latestToolSummary: resolveLatestToolSummary(run, latestToolName, lastCall),
  };
}

function resolveCompactedBuffers(run: ManagedHarnessRunRecord): { textBuffer: string; finalOutput: string | null } {
  if (run.status === 'running') {
    const textBuffer = run.textBuffer ? truncateTail(run.textBuffer, CLIENT_OUTPUT_TAIL_CHARS) : '';
    return { textBuffer, finalOutput: run.finalOutput !== null ? truncateTail(run.finalOutput, CLIENT_OUTPUT_TAIL_CHARS) : null };
  }
  const finalSource = run.finalOutput ?? (run.textBuffer || null);
  return { textBuffer: '', finalOutput: finalSource !== null ? truncateTail(finalSource, CLIENT_OUTPUT_TAIL_CHARS) : null };
}

export function compactManagedRunForStore(
  run: ManagedHarnessRunRecord,
  openRunIds?: ReadonlySet<string>,
): ManagedHarnessRunRecord {
  if (openRunIds?.has(run.runId) && run.detailsOmitted !== true) return run;
  const calls = Array.isArray(run.toolCalls) ? run.toolCalls : [];
  const lastCall = calls.length > 0 ? calls[calls.length - 1] : undefined;
  const meta = resolveToolMeta(run, lastCall);
  const buffers = resolveCompactedBuffers(run);
  const { segments: _dropSegments, ...rest } = run;
  return {
    ...rest,
    prompt: truncateHead(run.prompt ?? '', CLIENT_PROMPT_PREVIEW_CHARS),
    thinkingBuffer: '',
    textBuffer: buffers.textBuffer,
    toolCalls: lastCall ? [compactSingleToolCall(lastCall)] : [],
    finalOutput: buffers.finalOutput,
    detailsOmitted: true,
    ...meta,
  };
}

function collectOpenManagedRunIds(state: DaemonState): Set<string> {
  const ids = new Set<string>();
  for (const pane of state.openSubagentPanes) {
    if (pane.managedRunId) ids.add(pane.managedRunId);
  }
  return ids;
}

function mergeIncomingRun(
  existing: ManagedHarnessRunRecord | undefined,
  incoming: ManagedHarnessRunRecord,
  openRunIds: ReadonlySet<string>,
  preserveHydrated: boolean,
): ManagedHarnessRunRecord {
  if (preserveHydrated) return { ...incoming, detailsOmitted: false };
  if (existing && existing.detailsOmitted === false && incoming.detailsOmitted === true) {
    return {
      ...existing,
      status: incoming.status,
      updatedAt: incoming.updatedAt,
      completedAt: incoming.completedAt,
      durationMs: incoming.durationMs,
      contextTokens: incoming.contextTokens,
      errorMessage: incoming.errorMessage,
      externalSessionId: incoming.externalSessionId,
      toolCallCount: incoming.toolCallCount ?? existing.toolCallCount,
      latestToolName: incoming.latestToolName !== undefined ? incoming.latestToolName : existing.latestToolName,
      latestToolSummary: incoming.latestToolSummary !== undefined ? incoming.latestToolSummary : existing.latestToolSummary,
      finalOutput: existing.finalOutput ?? incoming.finalOutput,
      detailsOmitted: false,
    };
  }
  return compactManagedRunForStore(incoming, openRunIds);
}

function capManagedRunList(sortedRuns: ManagedHarnessRunRecord[]): ManagedHarnessRunRecord[] {
  if (sortedRuns.length <= MAX_FINISHED_MANAGED_RUNS_PER_CONV) return sortedRuns;
  const running: ManagedHarnessRunRecord[] = [];
  const finished: ManagedHarnessRunRecord[] = [];
  for (const run of sortedRuns) {
    if (run.status === 'running') running.push(run);
    else if (finished.length < MAX_FINISHED_MANAGED_RUNS_PER_CONV) finished.push(run);
  }
  return running.length + finished.length === sortedRuns.length ? sortedRuns : [...running, ...finished];
}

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
  openRunIds: ReadonlySet<string>,
  preserveHydratedRunId?: string,
): ManagedHarnessRunRecord[] {
  const byId = new Map<string, ManagedHarnessRunRecord>();
  for (const run of existing) {
    if (run && run.runId) byId.set(run.runId, run);
  }
  for (const run of incoming) {
    if (!run || !run.runId) continue;
    byId.set(run.runId, mergeIncomingRun(byId.get(run.runId), run, openRunIds, preserveHydratedRunId === run.runId));
  }
  return capManagedRunList(sortManagedHarnessRuns(Array.from(byId.values())));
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
  const openRunIds = collectOpenManagedRunIds(state);
  const nextByConv: Record<string, ManagedHarnessRunRecord[]> = { ...state.managedHarnessesByConv };
  for (const [convId, incoming] of grouped.entries()) {
    nextByConv[convId] = mergeRunLists(state.managedHarnessesByConv[convId] ?? [], incoming, openRunIds);
  }
  return { ...state, managedHarnessesByConv: nextByConv };
}

export function upsertManagedHarnessRun(
  state: DaemonState,
  run: ManagedHarnessRunRecord,
): DaemonState {
  if (!run || !run.runId || !run.parentConversationId) return state;
  const current = state.managedHarnessesByConv[run.parentConversationId] ?? [];
  const nextList = mergeRunLists(current, [run], collectOpenManagedRunIds(state));
  return {
    ...state,
    managedHarnessesByConv: {
      ...state.managedHarnessesByConv,
      [run.parentConversationId]: nextList,
    },
  };
}

export function upsertHydratedManagedHarnessRun(
  state: DaemonState,
  run: ManagedHarnessRunRecord,
): DaemonState {
  if (!run || !run.runId || !run.parentConversationId) return state;
  const current = state.managedHarnessesByConv[run.parentConversationId] ?? [];
  const nextList = mergeRunLists(current, [run], collectOpenManagedRunIds(state), run.runId);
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
  const openRunIds = collectOpenManagedRunIds(state);
  const existingById = new Map((state.managedHarnessesByConv[conversationId] ?? []).map((r) => [r.runId, r]));
  const compacted = runs
    .filter((r) => Boolean(r && r.runId && (!r.parentConversationId || r.parentConversationId === conversationId)))
    .map((r) => mergeIncomingRun(existingById.get(r.runId), r, openRunIds, openRunIds.has(r.runId) && r.detailsOmitted !== true));
  return {
    ...state,
    managedHarnessesByConv: {
      ...state.managedHarnessesByConv,
      [conversationId]: capManagedRunList(sortManagedHarnessRuns(compacted)),
    },
  };
}

export const replaceConversationManagedHarnesses = setConversationManagedHarnesses;

export function coalesceManagedBatchEnvelopes(batch: readonly DaemonStreamEnvelope[]): DaemonStreamEnvelope[] {
  const lastIndexByRun = new Map<string, number>();
  for (let i = 0; i < batch.length; i += 1) {
    const env = batch[i]!;
    if (env.payload.type === 'managed_harness_updated' && env.payload.run?.runId) {
      lastIndexByRun.set(env.payload.run.runId, i);
    }
  }
  if (lastIndexByRun.size === 0) return batch as DaemonStreamEnvelope[];
  let maxSeq = 0;
  const out: DaemonStreamEnvelope[] = [];
  for (let i = 0; i < batch.length; i += 1) {
    const env = batch[i]!;
    maxSeq = Math.max(maxSeq, env.seq);
    if (env.payload.type === 'managed_harness_updated' && env.payload.run?.runId) {
      if (lastIndexByRun.get(env.payload.run.runId) !== i) continue;
    }
    out.push(env.seq < maxSeq ? { ...env, seq: maxSeq } : env);
  }
  return out;
}

export interface ManagedSseThrottleOptions {
  readonly throttleMs?: number;
  readonly getState: () => DaemonState;
  readonly scheduleTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;
  readonly onCommit: (envelope: DaemonStreamEnvelope) => void;
}

export function createManagedSseCommitThrottler(opts: ManagedSseThrottleOptions) {
  const throttleMs = opts.throttleMs ?? 250;
  const lastAt = new Map<string, number>();
  const lastStatus = new Map<string, string>();
  const pending = new Map<string, DaemonStreamEnvelope>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const emitNow = (runId: string, env: DaemonStreamEnvelope, status: string) => {
    const t = timers.get(runId);
    if (t !== undefined) { opts.clearTimeoutFn(t); timers.delete(runId); }
    pending.delete(runId);
    lastAt.set(runId, Date.now());
    lastStatus.set(runId, status);
    opts.onCommit(env);
  };
  return {
    enqueue(env: DaemonStreamEnvelope) {
      if (env.payload.type !== 'managed_harness_updated' || !env.payload.run?.runId) { opts.onCommit(env); return; }
      const run = env.payload.run;
      const isOpen = opts.getState().openSubagentPanes.some((p) => p.managedRunId === run.runId);
      const elapsed = Date.now() - (lastAt.get(run.runId) ?? 0);
      if (isOpen || run.status !== 'running' || lastStatus.get(run.runId) !== run.status || elapsed >= throttleMs) {
        emitNow(run.runId, env, run.status);
        return;
      }
      pending.set(run.runId, env);
      if (timers.has(run.runId)) return;
      const t = opts.scheduleTimeout(() => {
        timers.delete(run.runId);
        const latest = pending.get(run.runId);
        if (latest && latest.payload.type === 'managed_harness_updated') emitNow(run.runId, latest, latest.payload.run.status);
      }, Math.max(10, throttleMs - elapsed));
      timers.set(run.runId, t);
    },
    flush() {
      for (const [runId, env] of Array.from(pending.entries())) {
        if (env.payload.type === 'managed_harness_updated') emitNow(runId, env, env.payload.run.status);
      }
    },
    dispose() {
      for (const t of timers.values()) opts.clearTimeoutFn(t);
      timers.clear(); pending.clear(); lastAt.clear(); lastStatus.clear();
    },
  };
}

export interface DebouncedSseStorageOptions {
  readonly debounceMs?: number;
  readonly synchronous?: boolean;
  readonly scheduleTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;
  readonly writeSeq: (baseUrl: string, seq: number) => void;
  readonly writeLastRead: (map: Record<string, number>) => void;
}

export function createDebouncedSseStorage(opts: DebouncedSseStorageOptions) {
  const debounceMs = opts.debounceMs ?? 500;
  let pendingSeq: { baseUrl: string; seq: number } | null = null;
  let pendingReadMap: Record<string, number> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = (): void => {
    if (timer !== null) { opts.clearTimeoutFn(timer); timer = null; }
    if (pendingSeq) { const s = pendingSeq; pendingSeq = null; opts.writeSeq(s.baseUrl, s.seq); }
    if (pendingReadMap) { const m = pendingReadMap; pendingReadMap = null; opts.writeLastRead(m); }
  };
  const schedule = (): void => {
    if (opts.synchronous) { flush(); return; }
    if (timer !== null) return;
    timer = opts.scheduleTimeout(flush, debounceMs);
  };
  const onUnload = () => flush();
  const bindLifecycle = (): (() => void) => {
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : undefined;
    if (!win || typeof win.addEventListener !== 'function') return () => {};
    win.addEventListener('pagehide', onUnload);
    win.addEventListener('beforeunload', onUnload);
    return () => {
      win.removeEventListener('pagehide', onUnload);
      win.removeEventListener('beforeunload', onUnload);
    };
  };
  return {
    scheduleSeq(baseUrl: string, seq: number) { pendingSeq = { baseUrl, seq }; schedule(); },
    scheduleLastRead(map: Record<string, number>) { pendingReadMap = map; schedule(); },
    flush,
    bindLifecycle,
    dispose() { flush(); },
  };
}
