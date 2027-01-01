/**
 * Purpose: Pure, DOM-free tree builder for Level 3 & Level 4+ subagent navigation under sidebar conversation rows.
 * Context: Merges live activeTurns with persisted message trajectories, deduplicating by toolCallId and preserving nested lineage.
 * Exports/Usage: Export SidebarSubagentNode, collectConversationSubagentTree, isSubagentNodeActive, hasRunningSubagentNode, and countSubagentNodes.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../store/subagentPaneSelectors.ts, ../chat/trajectoryModel.ts, ../../types/index.ts.
 */
import { shouldIncludeCompanion } from '../../api/companionClient.ts';
import { buildManagedHarnessPaneEntry } from '../../store/daemonStoreManagedHarness.ts';
import { sortManagedHarnessRuns } from '../../store/managedHarnessState.ts';
import { resolveLeafToolCallId } from '../../store/runningTasksSelector.ts';
import { childToolCallToNormalized, isNestedSubagentChild } from '../../store/subagentPaneSelectors.ts';
import { i18n } from '../../i18n/index.ts';
import type { ResolvedSubagentStatusEntry } from '../../store/subagentResolvedStatusStore.ts';
import {
  extractHistoricalTrajectory,
  type ActivePartnerTurn,
  type ChatMessageRecord,
  type ConversationCompanionSnapshot,
  type ConversationRecord,
  type HarnessId,
  type ManagedHarnessRunRecord,
  type ManagedHarnessRunStatus,
  type NormalizedToolCall,
  type SubagentPaneEntry,
  type SubagentTrajectory,
} from '../../types/index.ts';
import { describeSubagentCall, isDefineSubagentCall, isSubagentToolCall } from '../chat/trajectoryModel.ts';

export interface SidebarSubagentNode {
  id: string;
  conversationId: string;
  depth: number;
  roleLabel: string;
  title: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  modelLabel?: string;
  toolCount: number;
  paneEntry: SubagentPaneEntry;
  children: SidebarSubagentNode[];
  managedRunId?: string;
  harness?: HarnessId;
  brokerManaged?: boolean;
}

interface RootCallSource {
  call: NormalizedToolCall;
  messageId?: string;
  turnId?: string;
}

const MAX_TREE_DEPTH = 6;

function isTrackableSubagentCall(call: NormalizedToolCall): boolean {
  if (call.subagent !== undefined) return true;
  if (isDefineSubagentCall(call)) return false;
  return isSubagentToolCall(call);
}

export function extractManagedRunIdFromToolCall(call: NormalizedToolCall): string | null {
  const out = call.output;
  if (out && typeof out === 'object' && !Array.isArray(out)) {
    const runId = (out as Record<string, unknown>).runId;
    if (typeof runId === 'string' && runId.trim().length > 0) return runId.trim();
  }
  if (typeof out === 'string' && out.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(out) as Record<string, unknown>;
      if (parsed && typeof parsed.runId === 'string' && parsed.runId.trim().length > 0) {
        return parsed.runId.trim();
      }
    } catch {
      return null;
    }
  }
  return null;
}

function mapManagedStatus(status: ManagedHarnessRunStatus): SidebarSubagentNode['status'] {
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'aborted') return 'failed';
  return 'running';
}

function buildManagedSubagentNode(run: ManagedHarnessRunRecord): SidebarSubagentNode {
  const roleLabel = run.role || run.harness;
  const title = compactSingleLine(run.title || run.prompt || roleLabel);
  return {
    id: `${run.parentConversationId}:managed:${run.runId}`,
    conversationId: run.parentConversationId,
    depth: 1,
    roleLabel,
    title,
    status: mapManagedStatus(run.status),
    ...(run.resolvedModel ? { modelLabel: run.resolvedModel } : {}),
    toolCount: run.toolCalls.length,
    paneEntry: buildManagedHarnessPaneEntry(run),
    children: [],
    managedRunId: run.runId,
    harness: run.harness,
    brokerManaged: true,
  };
}

function compactSingleLine(raw: string, maxLen = 72): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function buildNodeEntry(params: {
  conversationId: string;
  rootToolCallId: string;
  pathToolCallIds: readonly string[];
  depth: number;
  roleLabel: string;
  modelLabel: string | null;
  messageId?: string;
  turnId?: string;
  parentPaneId?: string;
}): SubagentPaneEntry {
  const { conversationId, rootToolCallId, pathToolCallIds, depth, roleLabel, modelLabel, messageId, turnId, parentPaneId } = params;
  const leafId = pathToolCallIds[pathToolCallIds.length - 1] ?? rootToolCallId;
  const paneId = parentPaneId
    ? `${parentPaneId}:${leafId}`
    : `${conversationId}:${messageId ?? turnId ?? 'live'}:${rootToolCallId}`;
  return {
    paneId,
    conversationId,
    threadId: null,
    ...(messageId ? { messageId } : {}),
    ...(turnId ? { turnId } : {}),
    rootToolCallId,
    pathToolCallIds,
    depth,
    roleLabel,
    ...(modelLabel ? { modelLabel } : {}),
  };
}

function buildChildSubagentNodes(params: {
  subagent: SubagentTrajectory | undefined;
  conversationId: string;
  rootToolCallId: string;
  pathToolCallIds: readonly string[];
  depth: number;
  parentPaneId: string;
  messageId?: string;
  turnId?: string;
}): SidebarSubagentNode[] {
  const { subagent, depth } = params;
  if (!subagent?.toolCalls?.length || depth > MAX_TREE_DEPTH) return [];
  const children: SidebarSubagentNode[] = [];
  for (const child of subagent.toolCalls) {
    if (!isNestedSubagentChild(child)) continue;
    children.push(
      buildSubagentNode({
        call: childToolCallToNormalized(child),
        conversationId: params.conversationId,
        rootToolCallId: params.rootToolCallId,
        pathToolCallIds: [...params.pathToolCallIds, child.toolCallId],
        depth,
        parentPaneId: params.parentPaneId,
        messageId: params.messageId,
        turnId: params.turnId,
      }),
    );
  }
  return children;
}

function buildSubagentNode(params: {
  call: NormalizedToolCall;
  conversationId: string;
  rootToolCallId: string;
  pathToolCallIds: readonly string[];
  depth: number;
  parentPaneId?: string;
  messageId?: string;
  turnId?: string;
}): SidebarSubagentNode {
  const { call, conversationId, rootToolCallId, pathToolCallIds, depth, parentPaneId, messageId, turnId } = params;
  const summary = describeSubagentCall(call);
  const roleLabel = summary.roleLabel;
  const rawTitle = summary.subagent?.description || summary.promptPreview || roleLabel;
  const title = compactSingleLine(rawTitle);
  const paneEntry = buildNodeEntry({
    conversationId, rootToolCallId, pathToolCallIds, depth, roleLabel, modelLabel: summary.modelLabel, messageId, turnId, parentPaneId,
  });
  const children = buildChildSubagentNodes({
    subagent: summary.subagent,
    conversationId,
    rootToolCallId,
    pathToolCallIds,
    depth: depth + 1,
    parentPaneId: paneEntry.paneId,
    messageId,
    turnId,
  });

  return {
    id: `${conversationId}:${pathToolCallIds.join(':')}`,
    conversationId,
    depth,
    roleLabel,
    title,
    status: summary.status,
    ...(summary.modelLabel ? { modelLabel: summary.modelLabel } : {}),
    toolCount: summary.childToolCount,
    paneEntry,
    children,
  };
}

function isDeduplicatedManagedCall(call: NormalizedToolCall, managedRunIds: ReadonlySet<string>): boolean {
  if (managedRunIds.size === 0) return false;
  const runId = extractManagedRunIdFromToolCall(call);
  return Boolean(runId && managedRunIds.has(runId));
}

function collectRootSources(
  conversationId: string,
  messages: readonly ChatMessageRecord[] | undefined,
  activeTurns: Record<string, ActivePartnerTurn> | undefined,
  managedRunIds: ReadonlySet<string>,
): RootCallSource[] {
  const ordered: RootCallSource[] = [];
  const indexById = new Map<string, number>();

  for (const msg of messages ?? []) {
    if (msg.conversationId && msg.conversationId !== conversationId) continue;
    const traj = extractHistoricalTrajectory(msg);
    if (!traj) continue;
    for (const call of traj.toolCalls) {
      if (!isTrackableSubagentCall(call) || isDeduplicatedManagedCall(call, managedRunIds) || indexById.has(call.toolCallId)) continue;
      indexById.set(call.toolCallId, ordered.length);
      ordered.push({ call, messageId: msg.id });
    }
  }

  for (const turn of Object.values(activeTurns ?? {})) {
    if (turn.conversationId && turn.conversationId !== conversationId) continue;
    for (const callId of turn.toolCallOrder) {
      const call = turn.toolCalls[callId];
      if (!call || !isTrackableSubagentCall(call) || isDeduplicatedManagedCall(call, managedRunIds)) continue;
      const existingIdx = indexById.get(call.toolCallId);
      const nextSource: RootCallSource = { call, turnId: turn.turnId };
      if (existingIdx !== undefined) ordered[existingIdx] = nextSource;
      else {
        indexById.set(call.toolCallId, ordered.length);
        ordered.push(nextSource);
      }
    }
  }
  return ordered;
}

export function buildCompanionSubagentNode(
  conversationId: string,
  snapshot?: ConversationCompanionSnapshot | null,
): SidebarSubagentNode {
  const harness = snapshot?.session.harness ?? undefined;
  const modelLabel = snapshot?.session.model ?? undefined;
  const paneEntry: SubagentPaneEntry = {
    paneId: `${conversationId}:companion`,
    conversationId,
    threadId: null,
    rootToolCallId: '__companion__',
    pathToolCallIds: ['__companion__'],
    depth: 1,
    roleLabel: i18n.t('sidebar:subagent.companionRoleLabel'),
    kind: 'companion',
    ...(modelLabel ? { modelLabel } : {}),
    ...(harness ? { harness } : {}),
  };
  return {
    id: `${conversationId}:companion`,
    conversationId,
    depth: 1,
    roleLabel: i18n.t('sidebar:subagent.companionRoleLabel'),
    title: 'companion',
    status: 'completed',
    ...(modelLabel ? { modelLabel } : {}),
    toolCount: 0,
    paneEntry,
    children: [],
    ...(harness ? { harness } : {}),
  };
}

function findResolvedTerminalNodeStatus(
  node: SidebarSubagentNode,
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
): 'completed' | 'failed' | undefined {
  if (node.brokerManaged || node.paneEntry.kind === 'managed') return undefined;
  const leafId = resolveLeafToolCallId(node.paneEntry);
  const directId = node.paneEntry.toolCallId;
  const entry =
    (leafId ? resolvedStatuses.get(leafId) : undefined) ??
    (directId ? resolvedStatuses.get(directId) : undefined);
  if (entry && (entry.status === 'completed' || entry.status === 'failed')) return entry.status;
  return undefined;
}

function reconcileSubagentNode(
  node: SidebarSubagentNode,
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>,
): SidebarSubagentNode {
  const nextChildren = node.children.map((child) => reconcileSubagentNode(child, resolvedStatuses));
  const terminalStatus =
    node.status === 'running' || node.status === 'pending'
      ? findResolvedTerminalNodeStatus(node, resolvedStatuses)
      : undefined;
  if (!terminalStatus && nextChildren.every((c, idx) => c === node.children[idx])) return node;
  return {
    ...node,
    ...(terminalStatus ? { status: terminalStatus } : {}),
    children: nextChildren,
  };
}

export function collectConversationSubagentTree(params: {
  conversationId: string;
  activeTurns?: Record<string, ActivePartnerTurn>;
  messages?: readonly ChatMessageRecord[];
  managedRuns?: readonly ManagedHarnessRunRecord[];
  companionSnapshot?: ConversationCompanionSnapshot | null;
  hasCompanion?: boolean;
  conversation?: Pick<ConversationRecord, 'meta'> | null;
  resolvedStatuses?: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
}): SidebarSubagentNode[] {
  const scopedRuns = (params.managedRuns ?? []).filter((r) => r.parentConversationId === params.conversationId);
  const managedNodes = sortManagedHarnessRuns(scopedRuns).map(buildManagedSubagentNode);
  const managedRunIds = new Set(managedNodes.map((n) => n.managedRunId).filter((id): id is string => Boolean(id)));
  const sources = collectRootSources(params.conversationId, params.messages, params.activeTurns, managedRunIds);
  const rawNodes = sources.map((src) =>
    buildSubagentNode({
      call: src.call,
      conversationId: params.conversationId,
      rootToolCallId: src.call.toolCallId,
      pathToolCallIds: [src.call.toolCallId],
      depth: 1,
      messageId: src.messageId,
      turnId: src.turnId,
    }),
  );
  const companionNodes = shouldIncludeCompanion(params)
    ? [buildCompanionSubagentNode(params.conversationId, params.companionSnapshot)]
    : [];
  const nodes = [...managedNodes, ...rawNodes, ...companionNodes];
  const resolvedStatuses = params.resolvedStatuses;
  if (!resolvedStatuses || resolvedStatuses.size === 0) return nodes;
  return nodes.map((node) => reconcileSubagentNode(node, resolvedStatuses));
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isSubagentNodeActive(node: SidebarSubagentNode, openPanes: readonly SubagentPaneEntry[]): boolean {
  return openPanes.some(
    (pane) =>
      pane.conversationId === node.conversationId &&
      ((Boolean(node.managedRunId) && pane.managedRunId === node.managedRunId) ||
        pane.paneId === node.paneEntry.paneId ||
        (pane.rootToolCallId === node.paneEntry.rootToolCallId &&
          pane.depth === node.paneEntry.depth &&
          sameStringArray(pane.pathToolCallIds, node.paneEntry.pathToolCallIds))),
  );
}

export function hasRunningSubagentNode(nodes: readonly SidebarSubagentNode[]): boolean {
  return nodes.some(
    (node) => node.status === 'running' || node.status === 'pending' || hasRunningSubagentNode(node.children),
  );
}

export function countSubagentNodes(nodes: readonly SidebarSubagentNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total += 1 + countSubagentNodes(node.children);
  }
  return total;
}
