/**
 * Purpose: Single-source-of-truth selectors reconciling live/persisted background tasks, live orbs, route options, and AGY batch polling items.
 * Context: Converges all workbench running-status readers onto subagentResolvedStatusStore without modifying frozen model modules.
 * Exports/Usage: Export selectReconciledConversationTasks, selectLiveRunningTasks, selectConversationRunningCount, collectUnresolvedAgyBatchItems, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ./subagentResolvedStatusStore.ts, ../types/index.ts.
 */
import type { AgySubagentBatchStatusRequestItem } from '../api/agySubagentClient.ts';
import { extractCommandFromToolCall } from '../api/subagentSessionClient.ts';
import { collectLiveRunningTasks, type CollectLiveRunningTasksParams, type LiveRunningTaskItem } from '../features/chat/liveRunningTasksModel.ts';
import { describeSubagentCall, isDefineSubagentCall, isSubagentToolCall, parseCliSubagentFromCommand } from '../features/chat/trajectoryModel.ts';
import { extractManagedRunIdFromToolCall } from '../features/sidebar/sidebarSubagentTree.ts';
import { collectConversationBackgroundTasks, type BackgroundTaskItem, type BackgroundTasksSummary, type CollectBackgroundTasksParams } from '../features/workspace-hub/backgroundTasksModel.ts';
import { extractHistoricalTrajectory, type ActivePartnerTurn, type ChatMessageRecord, type NormalizedToolCall, type SubagentChildToolCall, type SubagentPaneEntry } from '../types/index.ts';
import { reconcileResolvedBackgroundTasks, type ResolvedSubagentStatusEntry } from './subagentResolvedStatusStore.ts';
import { compareSubagentRouteOptions, getSubagentStatusRank, type SubagentRouteEntryStatus, type SubagentRouteOption } from './subagentRouteModel.ts';

const MAX_AGY_BATCH_ITEMS = 24;
const CLAUDE_MODEL_PATTERN = /claude|sonnet|opus|haiku/i;
const CLAUDE_CMD_PATTERN = /\bclaude\b/i;
const COMMAND_TOOL_NAMES = new Set(['run_command', 'command', 'bash', 'sh', 'shell', 'exec', 'execute_command', 'terminal', 'manage_task']);

export function resolveLeafToolCallId(
  entry?: Pick<SubagentPaneEntry, 'rootToolCallId' | 'pathToolCallIds'> | null,
): string | undefined {
  if (!entry) return undefined;
  const pathIds = entry.pathToolCallIds;
  if (pathIds && pathIds.length > 0) {
    const leaf = pathIds[pathIds.length - 1];
    if (leaf) return leaf;
  }
  return entry.rootToolCallId || undefined;
}

export function isResolvedTerminalStatus(
  toolCallId: string | undefined,
  resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
): boolean {
  if (!toolCallId || !resolvedStatuses || resolvedStatuses.size === 0) return false;
  const entry = resolvedStatuses.get(toolCallId);
  return Boolean(entry && (entry.status === 'completed' || entry.status === 'failed'));
}

function findTerminalEntryForIds(
  ids: readonly (string | undefined)[],
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
): ResolvedSubagentStatusEntry | undefined {
  for (const id of ids) {
    if (!id) continue;
    const entry = resolvedStatuses.get(id);
    if (entry && (entry.status === 'completed' || entry.status === 'failed')) return entry;
  }
  return undefined;
}

function getPaneCandidateIds(pane: SubagentPaneEntry | undefined, itemId?: string): readonly (string | undefined)[] {
  const stripped = itemId && itemId.startsWith('tool:') ? itemId.slice(5) : itemId;
  return [resolveLeafToolCallId(pane), pane?.toolCallId, pane?.rootToolCallId, itemId, stripped];
}

function toReconciledFinishedTask(item: BackgroundTaskItem, resolved: ResolvedSubagentStatusEntry): BackgroundTaskItem {
  const parsedCompleted = resolved.completedAt ? Date.parse(resolved.completedAt) : Number.NaN;
  const finishedAtMs = Number.isFinite(parsedCompleted) ? parsedCompleted : (item.finishedAtMs ?? Date.now());
  const { liveAction: _omitLive, ...rest } = item;
  return {
    ...rest,
    status: resolved.status === 'failed' ? 'failed' : 'completed',
    finishedAtMs,
    ...(resolved.durationMs !== undefined ? { durationMs: resolved.durationMs } : {}),
    ...(resolved.toolCallCount !== undefined ? { toolCallCount: resolved.toolCallCount } : {}),
  };
}

function compareFinishedTasksDesc(a: BackgroundTaskItem, b: BackgroundTaskItem): number {
  return (b.finishedAtMs ?? b.startedAtMs ?? 0) - (a.finishedAtMs ?? a.startedAtMs ?? 0);
}

function pruneResolvedRunningTasks(
  summary: BackgroundTasksSummary,
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
): BackgroundTasksSummary {
  const nextRunning: BackgroundTaskItem[] = [];
  const extraFinished: BackgroundTaskItem[] = [];
  for (const item of summary.running) {
    const terminal = findTerminalEntryForIds(getPaneCandidateIds(item.subagentPaneEntry, item.id), resolvedStatuses);
    if (terminal) extraFinished.push(toReconciledFinishedTask(item, terminal));
    else nextRunning.push(item);
  }
  if (extraFinished.length === 0) return summary;
  const nextFinished = [...extraFinished, ...summary.finished].sort(compareFinishedTasksDesc);
  return { running: nextRunning, finished: nextFinished, totalCount: nextRunning.length + nextFinished.length, runningCount: nextRunning.length };
}

export function selectReconciledConversationTasks(
  params: CollectBackgroundTasksParams & { resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry> },
): BackgroundTasksSummary {
  const raw = collectConversationBackgroundTasks(params);
  const resolvedStatuses = params.resolvedStatuses;
  if (!resolvedStatuses || resolvedStatuses.size === 0 || raw.running.length === 0) return raw;
  return pruneResolvedRunningTasks(reconcileResolvedBackgroundTasks(raw, resolvedStatuses), resolvedStatuses);
}

export function selectLiveRunningTasks(
  params: CollectLiveRunningTasksParams & { resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry> },
): LiveRunningTaskItem[] {
  const raw = collectLiveRunningTasks(params);
  const resolvedStatuses = params.resolvedStatuses;
  if (!resolvedStatuses || resolvedStatuses.size === 0 || raw.length === 0) return raw;
  return raw.filter((item) => !findTerminalEntryForIds(getPaneCandidateIds(item.subagentPaneEntry, item.id), resolvedStatuses));
}

export function selectConversationRunningCount(
  params: CollectBackgroundTasksParams & { resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry> },
): number {
  return selectReconciledConversationTasks(params).runningCount;
}

function parseScopeConversationId(scopeKey: string): string {
  const idx = scopeKey.indexOf('::');
  return idx >= 0 ? scopeKey.slice(0, idx) : scopeKey;
}

function isCliOrNonAgySubagent(call: NormalizedToolCall | SubagentChildToolCall): boolean {
  const toolKey = (call.toolName || call.canonicalName || '').trim().toLowerCase();
  const canonKey = call.canonicalName.trim().toLowerCase();
  if (isDefineSubagentCall(call as NormalizedToolCall)) return true;
  if (COMMAND_TOOL_NAMES.has(toolKey) || COMMAND_TOOL_NAMES.has(canonKey)) return true;
  if (parseCliSubagentFromCommand(call) !== null) return true;
  if ((toolKey === 'send_message' || canonKey === 'send_message') && call.subagent?.harness !== 'agy') return true;
  return Boolean(extractManagedRunIdFromToolCall(call as NormalizedToolCall));
}

function isClaudeBackedSubagent(call: NormalizedToolCall | SubagentChildToolCall, modelLabel: string | null): boolean {
  if (call.subagent?.harness === 'claude-code') return true;
  if (modelLabel && CLAUDE_MODEL_PATTERN.test(modelLabel)) return true;
  const cmd = extractCommandFromToolCall(call as NormalizedToolCall);
  return Boolean(cmd && CLAUDE_CMD_PATTERN.test(cmd));
}

function isEligibleAgyRunningCall(call: NormalizedToolCall | SubagentChildToolCall): boolean {
  const effectiveStatus = call.subagent?.status ?? call.status;
  if (effectiveStatus !== 'running' && effectiveStatus !== 'pending') return false;
  if (isCliOrNonAgySubagent(call)) return false;
  const toolKey = (call.toolName || call.canonicalName || '').trim().toLowerCase();
  const canonKey = call.canonicalName.trim().toLowerCase();
  const isSubagent = toolKey === 'invoke_subagent' || canonKey === 'invoke_subagent' || isSubagentToolCall(call as NormalizedToolCall);
  if (!isSubagent) return false;
  const summary = describeSubagentCall(call as NormalizedToolCall);
  return !isClaudeBackedSubagent(call, summary.modelLabel);
}

function buildAgyRequestItem(
  call: NormalizedToolCall | SubagentChildToolCall,
  conversationId: string,
  messageId?: string,
  fallbackStartedAt?: string,
): AgySubagentBatchStatusRequestItem {
  const summary = describeSubagentCall(call as NormalizedToolCall);
  const prompt = summary.subagent?.description || summary.promptPreview || summary.roleLabel;
  const startedAt = call.subagent?.startedAt || fallbackStartedAt;
  return {
    ...(conversationId ? { conversationId } : {}),
    ...(messageId ? { messageId } : {}),
    toolCallId: call.toolCallId.trim(),
    ...(call.subagent?.agentId ? { childConversationId: call.subagent.agentId } : {}),
    ...(prompt ? { prompt } : {}),
    ...(summary.roleLabel ? { role: summary.roleLabel } : {}),
    ...(startedAt ? { startedAt } : {}),
  };
}

interface AgyBatchWalkContext {
  conversationId: string;
  messageId?: string;
  fallbackStartedAt?: string;
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
  seenIds: Set<string>;
  out: AgySubagentBatchStatusRequestItem[];
}

function tryPushAgyBatchCall(call: NormalizedToolCall | SubagentChildToolCall, ctx: AgyBatchWalkContext): void {
  const toolCallId = call.toolCallId?.trim() ?? '';
  if (!toolCallId || ctx.seenIds.has(toolCallId)) return;
  ctx.seenIds.add(toolCallId);
  if (isEligibleAgyRunningCall(call) && !isResolvedTerminalStatus(toolCallId, ctx.resolvedStatuses)) {
    ctx.out.push(buildAgyRequestItem(call, ctx.conversationId, ctx.messageId, ctx.fallbackStartedAt));
  }
}

function walkCallsForAgyBatch(calls: readonly (NormalizedToolCall | SubagentChildToolCall)[], ctx: AgyBatchWalkContext): void {
  for (const call of calls) {
    if (ctx.out.length >= MAX_AGY_BATCH_ITEMS) return;
    tryPushAgyBatchCall(call, ctx);
    const children = call.subagent?.toolCalls;
    if (children && children.length > 0 && ctx.out.length < MAX_AGY_BATCH_ITEMS) {
      walkCallsForAgyBatch(children, ctx);
    }
  }
}

function orderedTurnCalls(turn: ActivePartnerTurn): NormalizedToolCall[] {
  const seen = new Set<string>();
  const list: NormalizedToolCall[] = [];
  for (const id of turn.toolCallOrder) {
    const call = turn.toolCalls[id];
    if (call && !seen.has(id)) { seen.add(id); list.push(call); }
  }
  for (const call of Object.values(turn.toolCalls)) {
    if (!seen.has(call.toolCallId)) { seen.add(call.toolCallId); list.push(call); }
  }
  return list;
}

function collectTurnScopeBatchItems(
  activeTurnsByScope: Record<string, Record<string, ActivePartnerTurn>>,
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
  seenIds: Set<string>,
  out: AgySubagentBatchStatusRequestItem[],
): void {
  for (const [scopeKey, turnsMap] of Object.entries(activeTurnsByScope)) {
    const scopeConvId = parseScopeConversationId(scopeKey);
    for (const turn of Object.values(turnsMap)) {
      if (turn.status === 'error') continue;
      walkCallsForAgyBatch(orderedTurnCalls(turn), { conversationId: turn.conversationId || scopeConvId, fallbackStartedAt: turn.startedAt, resolvedStatuses, seenIds, out });
      if (out.length >= MAX_AGY_BATCH_ITEMS) return;
    }
  }
}

function collectMessageScopeBatchItems(
  messagesByScope: Record<string, readonly ChatMessageRecord[]>,
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
  seenIds: Set<string>,
  out: AgySubagentBatchStatusRequestItem[],
): void {
  for (const [scopeKey, messages] of Object.entries(messagesByScope)) {
    const scopeConvId = parseScopeConversationId(scopeKey);
    for (const msg of messages) {
      const traj = extractHistoricalTrajectory(msg);
      if (!traj || traj.toolCalls.length === 0) continue;
      walkCallsForAgyBatch(traj.toolCalls, { conversationId: msg.conversationId || scopeConvId, messageId: msg.id, fallbackStartedAt: traj.startedAt ?? msg.createdAt, resolvedStatuses, seenIds, out });
      if (out.length >= MAX_AGY_BATCH_ITEMS) return;
    }
  }
}

export function collectUnresolvedAgyBatchItems(
  activeTurnsByScope: Record<string, Record<string, ActivePartnerTurn>>,
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
  messagesByScope?: Record<string, readonly ChatMessageRecord[]>,
): AgySubagentBatchStatusRequestItem[] {
  const seenIds = new Set<string>();
  const out: AgySubagentBatchStatusRequestItem[] = [];
  collectTurnScopeBatchItems(activeTurnsByScope, resolvedStatuses, seenIds, out);
  if (messagesByScope && out.length < MAX_AGY_BATCH_ITEMS) {
    collectMessageScopeBatchItems(messagesByScope, resolvedStatuses, seenIds, out);
  }
  return out;
}

export function reconcileSubagentRouteOptions(
  options: readonly SubagentRouteOption[],
  resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
): SubagentRouteOption[] {
  if (!resolvedStatuses || resolvedStatuses.size === 0 || options.length === 0) return options as SubagentRouteOption[];
  let changed = false;
  const next: SubagentRouteOption[] = options.map((option) => {
    if (option.status !== 'running' && option.status !== 'pending') return option;
    const terminal = findTerminalEntryForIds(getPaneCandidateIds(option.paneEntry), resolvedStatuses);
    if (!terminal) return option;
    changed = true;
    const status: SubagentRouteEntryStatus = terminal.status === 'failed' ? 'failed' : 'completed';
    return { ...option, status, statusRank: getSubagentStatusRank(status) };
  });
  return changed ? next.sort(compareSubagentRouteOptions) : (options as SubagentRouteOption[]);
}

export function isSubagentPaneResolvedTerminal(
  pane: SubagentPaneEntry,
  resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
): boolean {
  return isResolvedTerminalStatus(resolveLeafToolCallId(pane), resolvedStatuses);
}
