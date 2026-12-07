/**
 * Purpose: Pure DOM-free collector for strictly active/running tasks in a conversation (managed harnesses, subagents, commands, tools, handoffs).
 * Context: Powers top-right header pill and bottom-of-chat floating running-tasks orb so users see live background work without scrolling up.
 * Exports/Usage: Export LiveRunningTaskItem, CollectLiveRunningTasksParams, collectLiveRunningTasks, and formatLiveElapsed.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ../workspace-hub/backgroundTasksModel.ts, ./trajectoryModel.ts.
 */
import type {
  ActivePartnerTurn,
  ManagedHarnessRunRecord,
  NormalizedToolCall,
  SubagentPaneEntry,
  TaskHandoffRecord,
} from '../../types/index.ts';
import {
  collectConversationBackgroundTasks,
  type BackgroundTaskItem,
} from '../workspace-hub/backgroundTasksModel.ts';
import { describeStepCall, resolveLiveActionTitle } from './trajectoryModel.ts';

export type LiveRunningTaskKind = 'managed' | 'subagent' | 'command' | 'tool' | 'handoff';

export interface LiveRunningTaskItem {
  readonly id: string;
  readonly kind: LiveRunningTaskKind;
  readonly title: string;
  readonly liveAction?: string;
  readonly role?: string;
  readonly model?: string;
  readonly command?: string;
  readonly brokerManaged?: boolean;
  readonly managedRunId?: string;
  readonly toolCallCount?: number;
  readonly startedAtMs?: number;
  readonly subagentPaneEntry?: SubagentPaneEntry;
}

export interface CollectLiveRunningTasksParams {
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly activeTurns?: Record<string, ActivePartnerTurn>;
  readonly managedRuns?: readonly ManagedHarnessRunRecord[];
  readonly handoffs?: readonly TaskHandoffRecord[];
}

const KIND_RANK: Record<LiveRunningTaskKind, number> = {
  managed: 0,
  subagent: 1,
  command: 2,
  tool: 3,
  handoff: 4,
};

function mapBackgroundToLiveItem(item: BackgroundTaskItem): LiveRunningTaskItem {
  const kind: LiveRunningTaskKind = item.brokerManaged
    ? 'managed'
    : item.kind === 'subagent'
      ? 'subagent'
      : item.kind === 'command'
        ? 'command'
        : 'handoff';
  return {
    id: item.id,
    kind,
    title: item.title,
    ...(item.liveAction ? { liveAction: item.liveAction } : {}),
    ...(item.role ? { role: item.role } : {}),
    ...(item.model ? { model: item.model } : {}),
    ...(item.command ? { command: item.command } : {}),
    ...(item.brokerManaged ? { brokerManaged: true } : {}),
    ...(item.managedRunId ? { managedRunId: item.managedRunId } : {}),
    ...(item.toolCallCount !== undefined ? { toolCallCount: item.toolCallCount } : {}),
    ...(item.startedAtMs !== undefined ? { startedAtMs: item.startedAtMs } : {}),
    ...(item.subagentPaneEntry ? { subagentPaneEntry: item.subagentPaneEntry } : {}),
  };
}

function collectExtraRunningTools(
  params: CollectLiveRunningTasksParams,
  seenIds: ReadonlySet<string>,
): LiveRunningTaskItem[] {
  if (!params.activeTurns) return [];
  const targetThread = params.threadId ?? null;
  const extras: LiveRunningTaskItem[] = [];
  for (const turn of Object.values(params.activeTurns)) {
    if (turn.conversationId !== params.conversationId || (turn.threadId ?? null) !== targetThread) continue;
    if (turn.status !== 'running') continue;
    const startedAtMs = Date.parse(turn.startedAt);
    const validStart = Number.isFinite(startedAtMs) ? startedAtMs : undefined;
    for (const call of Object.values(turn.toolCalls) as NormalizedToolCall[]) {
      if (call.status !== 'running' && call.status !== 'pending') continue;
      if (seenIds.has(call.toolCallId)) continue;
      const detail = describeStepCall(call);
      const liveAction = resolveLiveActionTitle([call]);
      extras.push({
        id: call.toolCallId,
        kind: 'tool',
        title: detail.label || call.toolName || call.canonicalName,
        ...(liveAction ? { liveAction } : {}),
        role: turn.partnerId,
        ...(validStart !== undefined ? { startedAtMs: validStart } : {}),
      });
    }
  }
  return extras;
}

export function collectLiveRunningTasks(params: CollectLiveRunningTasksParams): LiveRunningTaskItem[] {
  const summary = collectConversationBackgroundTasks({
    conversationId: params.conversationId,
    threadId: params.threadId ?? null,
    activeTurns: params.activeTurns,
    managedRuns: params.managedRuns,
    handoffs: params.handoffs,
  });
  const baseItems = summary.running.map(mapBackgroundToLiveItem);
  const seenIds = new Set(baseItems.map((i) => i.id));
  const extraTools = collectExtraRunningTools(params, seenIds);
  return [...baseItems, ...extraTools].sort((a, b) => {
    const rankDiff = KIND_RANK[a.kind] - KIND_RANK[b.kind];
    if (rankDiff !== 0) return rankDiff;
    return (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0);
  });
}

export function formatLiveElapsed(startedAtMs: number | undefined, nowMs: number): string {
  if (startedAtMs === undefined || !Number.isFinite(startedAtMs)) return '';
  const totalSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}
