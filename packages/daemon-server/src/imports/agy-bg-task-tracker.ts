/**
 * Purpose: Shared background-task lifecycle tracker for Antigravity CLI subagent JSONL transcripts.
 * Context: Prevents running background shell tasks from being misclassified as completed when PLANNER_RESPONSE emits a waiting message.
 * Exports/Usage: Export ActiveBgTaskEntry, BgTaskTracker, createBgTaskTracker, isRunningBgGenericStep, recordRunningBgTask, and applyBgTaskSystemMessage.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge/contracts.
 */
import { fileURLToPath } from 'node:url';
import type { SubagentChildToolCall } from '@multiagent/agent-bridge/contracts';

export type BgTaskKind = 'task' | 'service';
export type BgTaskTerminalState = 'aborted' | 'interrupted';

export interface BgTaskBinding {
  readonly sessionId?: string;
  readonly scopeKey?: string;
  readonly nowMs?: number;
}

export interface ActiveBgTaskEntry {
  taskId: string;
  kind: BgTaskKind;
  toolCall?: SubagentChildToolCall;
  startedAt?: string;
  logFilePath?: string;
  sessionId?: string;
  scopeKey?: string;
  lastUpdatedAtMs?: number;
}

export interface SettledBgTaskRecord {
  readonly taskId: string;
  readonly kind: BgTaskKind;
  readonly status: BgTaskTerminalState;
  readonly reason: string;
  readonly finishedAt: string;
  readonly sessionId?: string;
  readonly scopeKey?: string;
}

export interface BgTaskTracker {
  activeBgTasks: Map<string, ActiveBgTaskEntry>;
  settledBgTasks?: SettledBgTaskRecord[];
  anonSeq: number;
}

export interface MarkTasksAbortedInput {
  readonly sessionId?: string;
  readonly scopeKey?: string;
  readonly status?: BgTaskTerminalState;
  readonly reason?: string;
  readonly finishedAt?: string;
  readonly includeServices?: boolean;
  readonly maxOutputChars?: number;
}

export interface ReconcileStaleBgTasksInput {
  readonly liveSessionIds?: ReadonlySet<string>;
  readonly liveScopeKeys?: ReadonlySet<string>;
  readonly maxIdleMs?: number;
  readonly nowMs?: number;
  readonly status?: BgTaskTerminalState;
  readonly reason?: string;
  readonly finishedAt?: string;
  readonly includeServices?: boolean;
  readonly maxOutputChars?: number;
}

export interface BgStepLike {
  status?: string;
  content?: string;
  created_at?: string;
}

const BG_START_RE = /Tool is running as a background task with task id:\s*([^\s"'`<>]+)/i;
const BG_LOG_FILE_RE = /Task logs are available at:\s*(file:\/\/[^\s"'`<>]+|\/[^\s"'`<>]+)/i;
const IS_DAEMON_KEY_RE = /^is_?daemon$/i;
const SERVICE_COMMAND_RE =
  /(?:\b(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?dev\b|\b(?:next|nuxt|astro|tauri|remix)\s+dev\b|\bvite\b(?!\s+(?:build|optimize)\b)|\bdocker(?:\s+|-)compose\s+up\b|\btail\s+-[A-Za-z]*f\b|\bnodemon\b|\btsx\s+watch\b|\bnode\s+--watch\b|(?:^|\s)--watch(?:-poll)?(?:\s|=|$))/i;
const COMMAND_ARG_KEYS = ['CommandLine', 'commandLine', 'command', 'cmd', 'script'] as const;
const BG_FINISH_QUOTED_RE = /Task id\s+["']([^"']+)["']\s+finished with result:/i;
const BG_FINISH_SENDER_RE = /sender=([^\s,;\]]+)[\s\S]*?(?:finished with result:|exited|cancelled|canceled|failed)/i;
const NON_ZERO_EXIT_RE = /(?:exit(?:ed)?\s+(?:with\s+)?(?:code|status)\s*[:=]?\s*|exit_code\s*[:=]\s*)([1-9]\d*)/i;
const FAILED_WORD_RE = /\b(?:failed|cancelled|canceled|timed out|killed)\b/i;

export function createBgTaskTracker(): BgTaskTracker {
  return { activeBgTasks: new Map(), anonSeq: 0 };
}

function trimTaskId(raw: string): string {
  return raw.replace(/[.,;:!?)\]]+$/g, '').trim();
}

function readCommandFromArgs(toolArgs: unknown): string | undefined {
  if (!toolArgs || typeof toolArgs !== 'object') return undefined;
  const rec = toolArgs as Record<string, unknown>;
  for (const key of COMMAND_ARG_KEYS) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

function hasIsDaemonFlag(toolArgs: unknown): boolean {
  if (!toolArgs || typeof toolArgs !== 'object') return false;
  for (const [key, val] of Object.entries(toolArgs as Record<string, unknown>)) {
    if (!IS_DAEMON_KEY_RE.test(key)) continue;
    if (val === true) return true;
    if (typeof val === 'string' && val.trim().toLowerCase() === 'true') return true;
  }
  return false;
}

export function classifyBgTaskKind(toolArgs: unknown, commandLine?: string): BgTaskKind {
  if (hasIsDaemonFlag(toolArgs)) return 'service';
  const cmd = commandLine?.trim() || readCommandFromArgs(toolArgs);
  return cmd && SERVICE_COMMAND_RE.test(cmd) ? 'service' : 'task';
}

export function extractBgTaskLogPath(content?: string): string | undefined {
  if (!content) return undefined;
  const match = BG_LOG_FILE_RE.exec(content);
  const raw = match?.[1] ? trimTaskId(match[1]) : '';
  if (!raw) return undefined;
  if (!raw.startsWith('file://')) return raw;
  try {
    return fileURLToPath(raw);
  } catch {
    return undefined;
  }
}

export function hasActiveBlockingBgTasks(tracker: BgTaskTracker): boolean {
  for (const entry of tracker.activeBgTasks.values()) {
    if (entry.kind === 'task') return true;
  }
  return false;
}

export function extractRunningBgTaskId(content?: string): string | undefined {
  if (!content) return undefined;
  const match = BG_START_RE.exec(content);
  const cleaned = match?.[1] ? trimTaskId(match[1]) : '';
  return cleaned || undefined;
}

export function isRunningBgGenericStep(step: BgStepLike): boolean {
  if (step.status === 'ERROR') return false;
  if (step.status === 'RUNNING') return true;
  return Boolean(extractRunningBgTaskId(step.content));
}

function resolveEntryTiming(step: BgStepLike, binding?: BgTaskBinding): { startedAt?: string; lastUpdatedAtMs?: number } {
  const startedAt = typeof step.created_at === 'string' && step.created_at.trim() ? step.created_at.trim() : undefined;
  const parsedStart = startedAt ? Date.parse(startedAt) : Number.NaN;
  const lastUpdatedAtMs = binding?.nowMs ?? (Number.isFinite(parsedStart) ? parsedStart : undefined);
  return { ...(startedAt ? { startedAt } : {}), ...(lastUpdatedAtMs !== undefined ? { lastUpdatedAtMs } : {}) };
}

function buildActiveBgTaskEntry(
  taskId: string,
  step: BgStepLike,
  target: SubagentChildToolCall | undefined,
  binding?: BgTaskBinding,
): ActiveBgTaskEntry {
  const logFilePath = extractBgTaskLogPath(step.content);
  const sessionId = binding?.sessionId?.trim();
  const scopeKey = binding?.scopeKey?.trim();
  return {
    taskId,
    kind: classifyBgTaskKind(target?.arguments),
    ...(target ? { toolCall: target } : {}),
    ...(logFilePath ? { logFilePath } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(scopeKey ? { scopeKey } : {}),
    ...resolveEntryTiming(step, binding),
  };
}

export function recordRunningBgTask(
  tracker: BgTaskTracker,
  step: BgStepLike,
  target: SubagentChildToolCall | undefined,
  outputText: string,
  maxOutputChars: number,
  binding?: BgTaskBinding,
): void {
  const extracted = extractRunningBgTaskId(step.content);
  const taskId = extracted ?? target?.toolCallId ?? `__bg_anon_${++tracker.anonSeq}`;
  if (target) {
    target.status = 'running';
    if (outputText) target.output = outputText.slice(0, maxOutputChars);
  }
  tracker.activeBgTasks.set(taskId, buildActiveBgTaskEntry(taskId, step, target, binding));
}

function extractCompletedTaskId(content: string): string | undefined {
  const quoted = BG_FINISH_QUOTED_RE.exec(content);
  if (quoted?.[1]) return trimTaskId(quoted[1]);
  const sender = BG_FINISH_SENDER_RE.exec(content);
  if (sender?.[1]) return trimTaskId(sender[1]);
  return undefined;
}

function findMatchingBgKey(activeBgTasks: Map<string, ActiveBgTaskEntry>, taskId: string): string | undefined {
  if (activeBgTasks.has(taskId)) return taskId;
  const suffix = `/${taskId}`;
  for (const key of activeBgTasks.keys()) {
    if (key.endsWith(suffix) || taskId.endsWith(`/${key}`)) return key;
  }
  return undefined;
}

function isBgCompletionFailure(content: string): boolean {
  if (NON_ZERO_EXIT_RE.test(content)) return true;
  return FAILED_WORD_RE.test(content) && !/exit(?:ed)?\s+(?:with\s+)?(?:code|status)\s*[:=]?\s*0\b/i.test(content);
}

export function applyBgTaskSystemMessage(
  tracker: BgTaskTracker,
  content: string | undefined,
  maxOutputChars: number,
): { matched: boolean; failed: boolean } {
  if (!content) return { matched: false, failed: false };
  const taskId = extractCompletedTaskId(content);
  if (!taskId) return { matched: false, failed: false };
  const key = findMatchingBgKey(tracker.activeBgTasks, taskId);
  const entry = key ? tracker.activeBgTasks.get(key) : undefined;
  if (key) tracker.activeBgTasks.delete(key);
  const failed = isBgCompletionFailure(content);
  if (entry?.toolCall) {
    entry.toolCall.status = failed ? 'failed' : 'completed';
    const summary = content.trim();
    if (summary) entry.toolCall.output = summary.slice(0, maxOutputChars);
  }
  return { matched: Boolean(entry), failed };
}

function settleBgTaskEntry(
  tracker: BgTaskTracker,
  key: string,
  entry: ActiveBgTaskEntry,
  opts: { status: BgTaskTerminalState; reason: string; finishedAt: string; maxOutputChars: number },
): SettledBgTaskRecord {
  tracker.activeBgTasks.delete(key);
  if (entry.toolCall) {
    entry.toolCall.status = 'failed';
    if (entry.toolCall.subagent && (entry.toolCall.subagent.status === 'running' || entry.toolCall.subagent.status === 'pending')) {
      entry.toolCall.subagent = {
        ...entry.toolCall.subagent,
        status: 'failed',
        completedAt: entry.toolCall.subagent.completedAt ?? opts.finishedAt,
      };
    }
    const note = `[${opts.status}:${opts.reason}] finishedAt=${opts.finishedAt}`;
    const prev = entry.toolCall.output?.trim();
    entry.toolCall.output = (prev ? `${prev}\n${note}` : note).slice(0, opts.maxOutputChars);
  }
  const record: SettledBgTaskRecord = {
    taskId: entry.taskId,
    kind: entry.kind,
    status: opts.status,
    reason: opts.reason,
    finishedAt: opts.finishedAt,
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.scopeKey ? { scopeKey: entry.scopeKey } : {}),
  };
  tracker.settledBgTasks ??= [];
  tracker.settledBgTasks.push(record);
  return record;
}

function matchesSessionOrScope(entry: ActiveBgTaskEntry, sessionId?: string, scopeKey?: string): boolean {
  if (sessionId && entry.sessionId === sessionId) return true;
  if (scopeKey && entry.scopeKey === scopeKey) return true;
  return false;
}

interface SettlementConfig {
  readonly status: BgTaskTerminalState;
  readonly reason: string;
  readonly finishedAt: string;
  readonly maxOutputChars: number;
  readonly includeServices: boolean;
}

function resolveSettlementConfig(
  opts: { status?: BgTaskTerminalState; reason?: string; finishedAt?: string; maxOutputChars?: number; includeServices?: boolean },
  defaults: { status: BgTaskTerminalState; reason: string; nowMs?: number },
): SettlementConfig {
  return {
    status: opts.status ?? defaults.status,
    reason: opts.reason?.trim() || defaults.reason,
    finishedAt: opts.finishedAt?.trim() || new Date(defaults.nowMs ?? Date.now()).toISOString(),
    maxOutputChars: opts.maxOutputChars ?? 4_000,
    includeServices: opts.includeServices !== false,
  };
}

function settleMatchingBgTasks(
  tracker: BgTaskTracker,
  cfg: SettlementConfig,
  predicate: (entry: ActiveBgTaskEntry) => boolean,
): SettledBgTaskRecord[] {
  const settled: SettledBgTaskRecord[] = [];
  for (const [key, entry] of [...tracker.activeBgTasks.entries()]) {
    if (!cfg.includeServices && entry.kind === 'service') continue;
    if (!predicate(entry)) continue;
    settled.push(settleBgTaskEntry(tracker, key, entry, cfg));
  }
  return settled;
}

export function markTasksAbortedForSession(
  tracker: BgTaskTracker,
  input: MarkTasksAbortedInput,
): SettledBgTaskRecord[] {
  const sessionId = input.sessionId?.trim() || undefined;
  const scopeKey = input.scopeKey?.trim() || undefined;
  if (!sessionId && !scopeKey) return [];
  const defaultStatus: BgTaskTerminalState = input.reason === 'disconnect' ? 'interrupted' : 'aborted';
  const cfg = resolveSettlementConfig(input, { status: defaultStatus, reason: 'abnormal_exit' });
  return settleMatchingBgTasks(tracker, cfg, (entry) => matchesSessionOrScope(entry, sessionId, scopeKey));
}

function isIdleExpired(entry: ActiveBgTaskEntry, maxIdleMs: number | undefined, nowMs: number): boolean {
  if (maxIdleMs === undefined || maxIdleMs < 0) return false;
  const parsedStart = entry.startedAt ? Date.parse(entry.startedAt) : Number.NaN;
  const refMs = entry.lastUpdatedAtMs ?? (Number.isFinite(parsedStart) ? parsedStart : undefined);
  return refMs !== undefined && nowMs - refMs >= maxIdleMs;
}

function isStaleBgEntry(entry: ActiveBgTaskEntry, input: ReconcileStaleBgTasksInput, nowMs: number): boolean {
  const sessionGone = Boolean(input.liveSessionIds && entry.sessionId && !input.liveSessionIds.has(entry.sessionId));
  const scopeGone = Boolean(input.liveScopeKeys && entry.scopeKey && !input.liveScopeKeys.has(entry.scopeKey));
  return sessionGone || scopeGone || isIdleExpired(entry, input.maxIdleMs, nowMs);
}

export function reconcileStaleRunningTasks(
  tracker: BgTaskTracker,
  input: ReconcileStaleBgTasksInput,
): SettledBgTaskRecord[] {
  const nowMs = input.nowMs ?? Date.now();
  const cfg = resolveSettlementConfig(input, { status: 'interrupted', reason: 'stale_reconciled', nowMs });
  return settleMatchingBgTasks(tracker, cfg, (entry) => isStaleBgEntry(entry, input, nowMs));
}

export function listSettledBgTasks(tracker: BgTaskTracker): readonly SettledBgTaskRecord[] {
  return tracker.settledBgTasks ?? [];
}
