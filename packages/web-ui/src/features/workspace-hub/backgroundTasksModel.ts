/**
 * Purpose: Pure DOM-free collector, sorter, and search filter for conversation background tasks (subagents, commands, handoffs).
 * Context: Consumes live activeTurnsByScope, persisted messagesByScope trajectories, and handoffsByConv for WorkspaceHubPane.
 * Exports/Usage: Export collectConversationBackgroundTasks, filterBackgroundTasks, countRunningBackgroundTasks, and task DTOs.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ../chat/trajectoryModel.ts.
 */
import type { ActiveBgTaskDiagnostic } from '../../api/agySubagentClient.ts';
import { buildManagedHarnessPaneEntry } from '../../store/daemonStoreManagedHarness.ts';
import {
  extractHistoricalTrajectory,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type HarnessId,
  type ManagedHarnessModelSource,
  type ManagedHarnessRunRecord,
  type ManagedHarnessRunStatus,
  type NormalizedToolCall,
  type SubagentChildToolCall,
  type SubagentPaneEntry,
  type TaskHandoffRecord,
} from '../../types/index.ts';
import { describeSubagentCall, formatToolOutputPreview, isSubagentToolCall, resolveLiveActionTitle } from '../chat/trajectoryModel.ts';
import { extractManagedRunIdFromToolCall } from '../sidebar/sidebarSubagentTree.ts';

export type BackgroundTaskKind = 'subagent' | 'command' | 'handoff';
export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'queued';

export interface BackgroundTaskItem {
  id: string;
  kind: BackgroundTaskKind;
  title: string;
  status: BackgroundTaskStatus;
  command?: string;
  outputText?: string;
  role?: string;
  model?: string;
  startedAtMs?: number;
  finishedAtMs?: number;
  depth: number;
  source: 'live' | 'persisted' | 'handoff' | 'managed';
  subagentPaneEntry?: SubagentPaneEntry;
  handoffId?: string;
  description?: string;
  managedRunId?: string;
  harness?: HarnessId;
  resolvedModel?: string;
  modelSource?: ManagedHarnessModelSource;
  brokerManaged?: boolean;
  contextTokens?: number;
  durationMs?: number;
  toolCallCount?: number;
  rawStatus?: ManagedHarnessRunStatus;
  liveAction?: string;
  activeBgTasks?: readonly ActiveBgTaskDiagnostic[];
}

export interface BackgroundTasksSummary {
  running: BackgroundTaskItem[];
  finished: BackgroundTaskItem[];
  totalCount: number;
  runningCount: number;
}

export interface CollectBackgroundTasksParams {
  conversationId: string;
  threadId?: string | null;
  activeTurns?: Record<string, ActivePartnerTurn>;
  messages?: readonly ChatMessageRecord[];
  handoffs?: readonly TaskHandoffRecord[];
  managedRuns?: readonly ManagedHarnessRunRecord[];
}

interface CallWalkContext {
  conversationId: string;
  threadId: string | null;
  source: 'live' | 'persisted';
  turnId?: string;
  turnStatus?: ActivePartnerTurn['status'];
  messageId?: string;
  fallbackStartedAtMs?: number;
  fallbackFinishedAtMs?: number;
  seenIds: Set<string>;
  seenManagedRunIds: ReadonlySet<string>;
  items: BackgroundTaskItem[];
}

const COMMAND_TOOL_NAMES = new Set([
  'run_command', 'command', 'bash', 'sh', 'shell', 'exec', 'execute_command', 'terminal', 'manage_task',
]);

const COMMAND_ARG_KEYS = ['CommandLine', 'command', 'cmd', 'script', 'TaskName'] as const;
const DESCRIPTION_ARG_KEYS = ['Description', 'description', 'Title', 'title', 'Prompt', 'prompt', 'Task', 'task'] as const;

function parseTimestampMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function truncateLine(text: string, maxLen = 96): string {
  const single = text.replace(/\s+/g, ' ').trim();
  if (!single) return '';
  return single.length <= maxLen ? single : `${single.slice(0, Math.max(1, maxLen - 1))}…`;
}

function pickArgString(args: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return '';
}

function isCommandToolCall(call: NormalizedToolCall | SubagentChildToolCall): boolean {
  const toolKey = (call.toolName || call.canonicalName || '').trim().toLowerCase();
  const canonKey = call.canonicalName.trim().toLowerCase();
  return COMMAND_TOOL_NAMES.has(toolKey) || COMMAND_TOOL_NAMES.has(canonKey);
}

function isSubagentOrChildCall(call: NormalizedToolCall | SubagentChildToolCall): boolean {
  if (call.subagent !== undefined) return true;
  return isSubagentToolCall(call as NormalizedToolCall);
}

function resolveCallStatus(
  rawStatus: string,
  turnStatus?: ActivePartnerTurn['status'],
): BackgroundTaskStatus {
  if (rawStatus === 'failed') return 'failed';
  if (rawStatus === 'completed') return 'completed';
  if (rawStatus === 'running' || rawStatus === 'pending') {
    return turnStatus === 'error' ? 'failed' : 'running';
  }
  return 'completed';
}

function buildPaneEntry(
  ctx: CallWalkContext,
  pathIds: readonly string[],
  roleLabel: string,
  modelLabel: string | null,
): SubagentPaneEntry {
  const rootId = pathIds[0] ?? '';
  const scopeTag = ctx.messageId ?? ctx.turnId ?? 'live';
  return {
    paneId: `${ctx.conversationId}:${scopeTag}:${pathIds.join(':')}`,
    conversationId: ctx.conversationId,
    threadId: ctx.threadId,
    ...(ctx.messageId ? { messageId: ctx.messageId } : {}),
    ...(ctx.turnId ? { turnId: ctx.turnId } : {}),
    rootToolCallId: rootId,
    pathToolCallIds: pathIds,
    depth: Math.max(1, pathIds.length),
    roleLabel,
    ...(modelLabel ? { modelLabel } : {}),
  };
}

function buildSubagentItem(
  call: NormalizedToolCall | SubagentChildToolCall,
  ctx: CallWalkContext,
  pathIds: readonly string[],
): BackgroundTaskItem {
  const summary = describeSubagentCall(call as NormalizedToolCall);
  const status = resolveCallStatus(summary.status, ctx.turnStatus);
  const startedAtMs = parseTimestampMs(call.subagent?.startedAt) ?? ctx.fallbackStartedAtMs;
  const completedFromDuration =
    startedAtMs !== undefined && summary.durationMs !== undefined ? startedAtMs + summary.durationMs : undefined;
  const finishedAtMs =
    status === 'running'
      ? undefined
      : (parseTimestampMs(call.subagent?.completedAt) ?? completedFromDuration ?? ctx.fallbackFinishedAtMs);
  const rawPrompt = summary.promptPreview?.trim() ?? '';
  const useRoleTitle = Boolean(summary.roleLabel && (!rawPrompt || /^<task_brief>|JOB_ID\s*&/i.test(rawPrompt)));
  const title = (useRoleTitle ? summary.roleLabel : rawPrompt) || summary.roleLabel || '子代理任务';
  const liveAction =
    status === 'running' && call.subagent?.toolCalls
      ? resolveLiveActionTitle(call.subagent.toolCalls as readonly NormalizedToolCall[])
      : null;

  return {
    id: call.toolCallId,
    kind: 'subagent',
    title: truncateLine(title, 96),
    status,
    ...(liveAction ? { liveAction } : {}),
    ...(summary.outputPreview ? { outputText: summary.outputPreview } : {}),
    role: summary.roleLabel,
    ...(summary.modelLabel ? { model: summary.modelLabel } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(finishedAtMs !== undefined ? { finishedAtMs } : {}),
    depth: Math.max(1, pathIds.length),
    source: ctx.source,
    subagentPaneEntry: buildPaneEntry(ctx, pathIds, summary.roleLabel, summary.modelLabel),
  };
}

function buildCommandItem(
  call: NormalizedToolCall | SubagentChildToolCall,
  ctx: CallWalkContext,
  depth: number,
): BackgroundTaskItem {
  const command = pickArgString(call.arguments, COMMAND_ARG_KEYS);
  const desc = pickArgString(call.arguments, DESCRIPTION_ARG_KEYS);
  const status = resolveCallStatus(call.status, ctx.turnStatus);
  const outputText = formatToolOutputPreview(call.output, 8000);
  const title = truncateLine(desc || command || call.toolName || '命令执行', 96);

  return {
    id: call.toolCallId,
    kind: 'command',
    title,
    status,
    ...(command ? { command } : {}),
    ...(outputText ? { outputText } : {}),
    ...(ctx.fallbackStartedAtMs !== undefined ? { startedAtMs: ctx.fallbackStartedAtMs } : {}),
    ...(status !== 'running' && ctx.fallbackFinishedAtMs !== undefined
      ? { finishedAtMs: ctx.fallbackFinishedAtMs }
      : {}),
    depth,
    source: ctx.source,
  };
}

function collectCallRecursive(
  call: NormalizedToolCall | SubagentChildToolCall,
  ctx: CallWalkContext,
  parentPath: readonly string[],
): void {
  const isSubagent = isSubagentOrChildCall(call);
  const isCommand = !isSubagent && isCommandToolCall(call);
  const nextPath = isSubagent ? [...parentPath, call.toolCallId] : parentPath;
  const managedRunId = isSubagent && ctx.seenManagedRunIds.size > 0
    ? extractManagedRunIdFromToolCall(call as NormalizedToolCall)
    : null;
  const deduplicatedManaged = Boolean(managedRunId && ctx.seenManagedRunIds.has(managedRunId));

  if ((isSubagent || isCommand) && !deduplicatedManaged && !ctx.seenIds.has(call.toolCallId)) {
    ctx.seenIds.add(call.toolCallId);
    const item = isSubagent
      ? buildSubagentItem(call, ctx, nextPath)
      : buildCommandItem(call, ctx, Math.max(1, parentPath.length + 1));
    ctx.items.push(item);
  }

  const children = call.subagent?.toolCalls;
  if (!children || children.length === 0) return;
  for (const child of children) {
    collectCallRecursive(child, ctx, nextPath);
  }
}

function orderedTurnCalls(turn: ActivePartnerTurn): NormalizedToolCall[] {
  const seen = new Set<string>();
  const list: NormalizedToolCall[] = [];
  for (const id of turn.toolCallOrder) {
    const call = turn.toolCalls[id];
    if (call && !seen.has(id)) {
      seen.add(id);
      list.push(call);
    }
  }
  for (const call of Object.values(turn.toolCalls)) {
    if (!seen.has(call.toolCallId)) {
      seen.add(call.toolCallId);
      list.push(call);
    }
  }
  return list;
}

function collectFromActiveTurns(
  params: CollectBackgroundTasksParams,
  seenIds: Set<string>,
  seenManagedRunIds: ReadonlySet<string>,
  items: BackgroundTaskItem[],
): void {
  if (!params.activeTurns) return;
  const threadId = params.threadId ?? null;
  for (const turn of Object.values(params.activeTurns)) {
    if (turn.conversationId !== params.conversationId) continue;
    if ((turn.threadId ?? null) !== threadId) continue;
    const startedAtMs = parseTimestampMs(turn.startedAt);
    const updatedAtMs = parseTimestampMs(turn.updatedAt);
    const ctx: CallWalkContext = {
      conversationId: params.conversationId,
      threadId,
      source: 'live',
      turnId: turn.turnId,
      turnStatus: turn.status,
      fallbackStartedAtMs: startedAtMs,
      fallbackFinishedAtMs: turn.status === 'running' ? undefined : updatedAtMs,
      seenIds,
      seenManagedRunIds,
      items,
    };
    for (const call of orderedTurnCalls(turn)) {
      collectCallRecursive(call, ctx, []);
    }
  }
}

function collectFromMessages(
  params: CollectBackgroundTasksParams,
  seenIds: Set<string>,
  seenManagedRunIds: ReadonlySet<string>,
  items: BackgroundTaskItem[],
): void {
  if (!params.messages || params.messages.length === 0) return;
  const threadId = params.threadId ?? null;
  for (const msg of params.messages) {
    if (msg.conversationId !== params.conversationId) continue;
    const traj = extractHistoricalTrajectory(msg);
    if (!traj || traj.toolCalls.length === 0) continue;
    const msgTimeMs = parseTimestampMs(msg.createdAt);
    const startedAtMs = parseTimestampMs(traj.startedAt) ?? msgTimeMs;
    const finishedAtMs = parseTimestampMs(traj.completedAt) ?? msgTimeMs;
    const ctx: CallWalkContext = {
      conversationId: params.conversationId,
      threadId: msg.threadId ?? threadId,
      source: 'persisted',
      messageId: msg.id,
      fallbackStartedAtMs: startedAtMs,
      fallbackFinishedAtMs: finishedAtMs,
      seenIds,
      seenManagedRunIds,
      items,
    };
    for (const call of traj.toolCalls) {
      collectCallRecursive(call, ctx, []);
    }
  }
}

function mapManagedTaskStatus(status: ManagedHarnessRunStatus): BackgroundTaskStatus {
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'aborted') return 'failed';
  return 'running';
}

function collectFromManagedRuns(
  params: CollectBackgroundTasksParams,
  seenManagedRunIds: Set<string>,
  items: BackgroundTaskItem[],
): void {
  if (!params.managedRuns || params.managedRuns.length === 0) return;
  for (const run of params.managedRuns) {
    if (run.parentConversationId !== params.conversationId) continue;
    seenManagedRunIds.add(run.runId);
    const status = mapManagedTaskStatus(run.status);
    const startedAtMs = parseTimestampMs(run.startedAt);
    const finishedAtMs =
      status === 'running' ? undefined : parseTimestampMs(run.completedAt ?? run.updatedAt);
    const title = truncateLine(run.title || run.prompt || run.role || run.harness, 96);
    const outputText = run.finalOutput || run.textBuffer || run.errorMessage;
    const liveAction = status === 'running' ? resolveLiveActionTitle(run.toolCalls) : null;
    items.push({
      id: `managed:${run.runId}`,
      kind: 'subagent',
      title: title || '托管子 Harness',
      status,
      ...(liveAction ? { liveAction } : {}),
      ...(outputText ? { outputText } : {}),
      role: run.role || run.harness,
      ...(run.resolvedModel ? { model: run.resolvedModel, resolvedModel: run.resolvedModel } : {}),
      ...(run.modelSource ? { modelSource: run.modelSource } : {}),
      harness: run.harness,
      brokerManaged: true,
      managedRunId: run.runId,
      rawStatus: run.status,
      ...(run.contextTokens !== undefined ? { contextTokens: run.contextTokens } : {}),
      ...(run.durationMs !== null && run.durationMs !== undefined ? { durationMs: run.durationMs } : {}),
      toolCallCount: run.toolCalls.length,
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(finishedAtMs !== undefined ? { finishedAtMs } : {}),
      depth: 1,
      source: 'managed',
      subagentPaneEntry: buildManagedHarnessPaneEntry(run),
    });
  }
}

function mapHandoffStatus(status: TaskHandoffRecord['status']): BackgroundTaskStatus {
  if (status === 'queued') return 'queued';
  if (status === 'running' || status === 'steered') return 'running';
  if (status === 'completed') return 'completed';
  return 'failed';
}

function collectFromHandoffs(
  params: CollectBackgroundTasksParams,
  items: BackgroundTaskItem[],
): void {
  if (!params.handoffs || params.handoffs.length === 0) return;
  const targetThread = params.threadId ?? null;
  for (const h of params.handoffs) {
    if (h.conversationId !== params.conversationId) continue;
    if (params.threadId !== undefined && (h.threadId ?? null) !== targetThread) continue;
    const status = mapHandoffStatus(h.status);
    const startedAtMs = parseTimestampMs(h.createdAt);
    const updatedAtMs = parseTimestampMs(h.updatedAt);
    const finishedAtMs = status === 'completed' || status === 'failed' ? updatedAtMs : undefined;
    items.push({
      id: `handoff:${h.handoffId}`,
      kind: 'handoff',
      title: truncateLine(h.objective, 96) || `交接给 ${h.toPartnerId}`,
      status,
      role: h.toPartnerId,
      ...(h.resultSummary ? { outputText: h.resultSummary } : {}),
      ...(h.objective ? { description: h.objective } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(finishedAtMs !== undefined ? { finishedAtMs } : {}),
      depth: 1,
      source: 'handoff',
      handoffId: h.handoffId,
    });
  }
}

function runningPriority(item: BackgroundTaskItem): number {
  if (item.kind === 'subagent' && item.status === 'running') return 0;
  if (item.kind === 'command' && item.status === 'running') return 1;
  if (item.kind === 'handoff' && item.status === 'running') return 2;
  return 3;
}

function sortRunningItems(list: readonly BackgroundTaskItem[]): BackgroundTaskItem[] {
  return [...list].sort((a, b) => {
    const prioDiff = runningPriority(a) - runningPriority(b);
    if (prioDiff !== 0) return prioDiff;
    return (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0);
  });
}

function sortFinishedItems(list: readonly BackgroundTaskItem[]): BackgroundTaskItem[] {
  return [...list].sort((a, b) => {
    const timeA = a.finishedAtMs ?? a.startedAtMs ?? 0;
    const timeB = b.finishedAtMs ?? b.startedAtMs ?? 0;
    return timeB - timeA;
  });
}

export function collectConversationBackgroundTasks(params: CollectBackgroundTasksParams): BackgroundTasksSummary {
  const seenIds = new Set<string>();
  const seenManagedRunIds = new Set<string>();
  const allItems: BackgroundTaskItem[] = [];

  collectFromManagedRuns(params, seenManagedRunIds, allItems);
  collectFromActiveTurns(params, seenIds, seenManagedRunIds, allItems);
  collectFromMessages(params, seenIds, seenManagedRunIds, allItems);
  collectFromHandoffs(params, allItems);

  const running = sortRunningItems(allItems.filter((item) => item.status === 'running' || item.status === 'queued'));
  const finished = sortFinishedItems(allItems.filter((item) => item.status === 'completed' || item.status === 'failed'));

  return {
    running,
    finished,
    totalCount: running.length + finished.length,
    runningCount: running.length,
  };
}

function matchesSearchTerms(item: BackgroundTaskItem, terms: readonly string[]): boolean {
  const haystack = [
    item.title,
    item.command,
    item.role,
    item.model,
    item.resolvedModel,
    item.harness,
    item.status,
    item.description,
    item.liveAction,
    item.brokerManaged ? 'broker 托管' : '',
  ]
    .filter((v): v is string => Boolean(v))
    .join(' ')
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function filterBackgroundTasks(summary: BackgroundTasksSummary, query: string): BackgroundTasksSummary {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return summary;
  const running = summary.running.filter((item) => matchesSearchTerms(item, terms));
  const finished = summary.finished.filter((item) => matchesSearchTerms(item, terms));
  return {
    running,
    finished,
    totalCount: running.length + finished.length,
    runningCount: running.length,
  };
}

export function countRunningBackgroundTasks(summary: BackgroundTasksSummary): number {
  return summary.runningCount;
}
