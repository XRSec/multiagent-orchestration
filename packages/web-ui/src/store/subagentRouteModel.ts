/**
 * Purpose: Pure DOM-free collector, status+updatedAt ranker, and Level-3 route visibility/retention model for breadcrumbs & quick switcher.
 * Context: Merges activeTurns, persisted message trajectories, and Broker managedHarnessesByConv without touching daemonState.ts.
 * Exports/Usage: Export collectConversationSubagentOptions, resolveConversationBreadcrumbRoute, isSubagentRouteVisible, and helpers.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true, verbatimModuleSyntax: true), ../types/index.ts.
 */
import { i18n } from '../i18n/index.ts';
import {
  extractHistoricalTrajectory, type ActivePartnerTurn, type ChatMessageRecord,
  type ConversationCompanionSnapshot, type ConversationRecord, type HarnessId, type ManagedHarnessRunRecord,
  type NormalizedToolCall, type SubagentChildToolCall, type SubagentPaneEntry, type SubagentTrajectory,
} from '../types/index.ts';
import { shouldIncludeCompanion } from '../api/companionClient.ts';
import { describeSubagentCall, isDefineSubagentCall, isSubagentToolCall } from '../features/chat/trajectoryModel.ts';
import { buildCompanionSubagentNode, extractManagedRunIdFromToolCall } from '../features/sidebar/sidebarSubagentTree.ts';
import { buildManagedHarnessPaneEntry } from './daemonStoreManagedHarness.ts';
import { childToolCallToNormalized, isNestedSubagentChild } from './subagentPaneSelectors.ts';

export type SubagentRouteEntryStatus = 'running' | 'pending' | 'failed' | 'completed';

export interface SubagentRouteOption {
  readonly id: string;
  readonly conversationId: string;
  readonly roleLabel: string;
  readonly title: string;
  readonly status: SubagentRouteEntryStatus;
  readonly statusRank: 0 | 1 | 2;
  readonly updatedAtMs: number;
  readonly updatedAtIso?: string;
  readonly depth: number;
  readonly brokerManaged: boolean;
  readonly managedRunId?: string;
  readonly harness?: HarnessId;
  readonly modelLabel?: string;
  readonly lineage: readonly SubagentPaneEntry[];
  readonly paneEntry: SubagentPaneEntry;
  readonly orderIndex: number;
}

export interface SubagentRouteVisibilityState {
  readonly visibleByConv: Readonly<Record<string, boolean>>;
  readonly rememberedPanesByConv: Readonly<Record<string, readonly SubagentPaneEntry[]>>;
}

export interface ResolvedBreadcrumbRoute {
  readonly isL3Active: boolean;
  readonly activePanes: readonly SubagentPaneEntry[];
  readonly rememberedPanes: readonly SubagentPaneEntry[];
  readonly isAutoDefaultRemembered: boolean;
}

export interface CollectSubagentRouteOptionsParams {
  conversationId: string;
  threadId?: string | null;
  activeTurns?: Record<string, ActivePartnerTurn>;
  messages?: readonly ChatMessageRecord[];
  managedRuns?: readonly ManagedHarnessRunRecord[];
  companionSnapshot?: ConversationCompanionSnapshot | null;
  hasCompanion?: boolean;
  conversation?: Pick<ConversationRecord, 'meta'> | null;
}

interface RootCallSource {
  call: NormalizedToolCall;
  messageId?: string;
  turnId?: string;
  turnStatus?: ActivePartnerTurn['status'];
  fallbackUpdatedAtMs: number;
  fallbackUpdatedAtIso?: string;
  orderIndex: number;
}

const MAX_ROUTE_DEPTH = 6;

export function createInitialSubagentRouteState(): SubagentRouteVisibilityState {
  return { visibleByConv: {}, rememberedPanesByConv: {} };
}

export function getSubagentStatusRank(status: string): 0 | 1 | 2 {
  const key = status.trim().toLowerCase();
  if (key === 'running' || key === 'pending' || key === 'queued' || key === 'steered') return 0;
  if (key === 'failed' || key === 'aborted' || key === 'error' || key === 'cancelled') return 1;
  return 2;
}

export function normalizeSubagentRouteStatus(
  status: string,
  turnStatus?: ActivePartnerTurn['status'],
): SubagentRouteEntryStatus {
  const key = status.trim().toLowerCase();
  if (key === 'failed' || key === 'aborted' || key === 'error' || key === 'cancelled') return 'failed';
  if (key === 'running' || key === 'pending' || key === 'queued' || key === 'steered') {
    if (turnStatus === 'error') return 'failed';
    return key === 'pending' ? 'pending' : 'running';
  }
  return 'completed';
}

export function parseRouteTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function compactSingleLine(raw: string, maxLen = 72): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isSubagentOptionSelected(
  option: SubagentRouteOption,
  targetPane: SubagentPaneEntry | null | undefined,
): boolean {
  if (!targetPane || targetPane.conversationId !== option.conversationId) return false;
  if (option.managedRunId && targetPane.managedRunId === option.managedRunId) return true;
  if (option.paneEntry.paneId === targetPane.paneId) return true;
  return (
    option.paneEntry.rootToolCallId === targetPane.rootToolCallId &&
    sameStringArray(option.paneEntry.pathToolCallIds, targetPane.pathToolCallIds)
  );
}

function isTrackableSubagentCall(call: NormalizedToolCall): boolean {
  if (call.subagent !== undefined) return true;
  if (isDefineSubagentCall(call)) return false;
  return isSubagentToolCall(call);
}

function resolveSubagentTime(
  subagent: SubagentTrajectory | undefined,
  status: SubagentRouteEntryStatus,
  fallbackMs: number,
  fallbackIso?: string,
): { updatedAtMs: number; updatedAtIso?: string } {
  const completedMs = parseRouteTimestampMs(subagent?.completedAt);
  if (completedMs > 0) return { updatedAtMs: completedMs, updatedAtIso: subagent?.completedAt };
  const startedMs = parseRouteTimestampMs(subagent?.startedAt);
  if (startedMs > 0 && subagent?.durationMs !== undefined && status !== 'running' && status !== 'pending') {
    return { updatedAtMs: startedMs + subagent.durationMs, updatedAtIso: subagent.startedAt };
  }
  if (status === 'running' || status === 'pending') {
    return fallbackMs >= startedMs
      ? { updatedAtMs: fallbackMs, ...(fallbackIso ? { updatedAtIso: fallbackIso } : {}) }
      : { updatedAtMs: startedMs, ...(subagent?.startedAt ? { updatedAtIso: subagent.startedAt } : {}) };
  }
  if (startedMs > 0) return { updatedAtMs: startedMs, updatedAtIso: subagent?.startedAt };
  return { updatedAtMs: fallbackMs, ...(fallbackIso ? { updatedAtIso: fallbackIso } : {}) };
}

function collectManagedOptions(
  conversationId: string,
  managedRuns: readonly ManagedHarnessRunRecord[] | undefined,
): { options: SubagentRouteOption[]; runIds: Set<string> } {
  const options: SubagentRouteOption[] = [];
  const runIds = new Set<string>();
  let index = 0;
  for (const run of managedRuns ?? []) {
    if (run.parentConversationId !== conversationId) continue;
    runIds.add(run.runId);
    const paneEntry = buildManagedHarnessPaneEntry(run);
    const status = normalizeSubagentRouteStatus(run.status);
    const updatedAtIso = run.updatedAt || run.completedAt || run.startedAt;
    const roleLabel = run.role || run.harness;
    options.push({
      id: `managed:${run.runId}`,
      conversationId,
      roleLabel,
      title: compactSingleLine(run.title || run.prompt || roleLabel),
      status,
      statusRank: getSubagentStatusRank(status),
      updatedAtMs: parseRouteTimestampMs(updatedAtIso),
      ...(updatedAtIso ? { updatedAtIso } : {}),
      depth: 1,
      brokerManaged: true,
      managedRunId: run.runId,
      harness: run.harness,
      ...(run.resolvedModel ? { modelLabel: run.resolvedModel } : {}),
      lineage: [paneEntry],
      paneEntry,
      orderIndex: index++,
    });
  }
  return { options, runIds };
}

function isDeduplicatedManagedCall(call: NormalizedToolCall, runIds: ReadonlySet<string>): boolean {
  if (runIds.size === 0) return false;
  const runId = extractManagedRunIdFromToolCall(call);
  return Boolean(runId && runIds.has(runId));
}

function collectPersistedSources(
  conversationId: string,
  messages: readonly ChatMessageRecord[] | undefined,
  runIds: ReadonlySet<string>,
  ordered: RootCallSource[],
  indexById: Map<string, number>,
): void {
  for (const msg of messages ?? []) {
    if (msg.conversationId && msg.conversationId !== conversationId) continue;
    const traj = extractHistoricalTrajectory(msg);
    if (!traj) continue;
    const fallbackIso = traj.completedAt ?? traj.startedAt ?? msg.createdAt;
    const fallbackMs = parseRouteTimestampMs(fallbackIso);
    for (const call of traj.toolCalls) {
      if (!isTrackableSubagentCall(call) || isDeduplicatedManagedCall(call, runIds) || indexById.has(call.toolCallId)) continue;
      indexById.set(call.toolCallId, ordered.length);
      ordered.push({
        call,
        messageId: msg.id,
        fallbackUpdatedAtMs: fallbackMs,
        ...(fallbackIso ? { fallbackUpdatedAtIso: fallbackIso } : {}),
        orderIndex: ordered.length,
      });
    }
  }
}

function collectLiveSources(
  conversationId: string,
  activeTurns: Record<string, ActivePartnerTurn> | undefined,
  runIds: ReadonlySet<string>,
  ordered: RootCallSource[],
  indexById: Map<string, number>,
): void {
  for (const turn of Object.values(activeTurns ?? {})) {
    if (turn.conversationId && turn.conversationId !== conversationId) continue;
    const fallbackIso = turn.updatedAt || turn.startedAt;
    const fallbackMs = parseRouteTimestampMs(fallbackIso);
    for (const callId of turn.toolCallOrder) {
      const call = turn.toolCalls[callId];
      if (!call || !isTrackableSubagentCall(call) || isDeduplicatedManagedCall(call, runIds)) continue;
      const existingIdx = indexById.get(call.toolCallId);
      const source: RootCallSource = {
        call,
        turnId: turn.turnId,
        turnStatus: turn.status,
        fallbackUpdatedAtMs: fallbackMs,
        ...(fallbackIso ? { fallbackUpdatedAtIso: fallbackIso } : {}),
        orderIndex: existingIdx !== undefined ? ordered[existingIdx]!.orderIndex : ordered.length,
      };
      if (existingIdx !== undefined) ordered[existingIdx] = source;
      else {
        indexById.set(call.toolCallId, ordered.length);
        ordered.push(source);
      }
    }
  }
}

function buildPaneEntryForCall(params: {
  conversationId: string;
  threadId: string | null;
  rootToolCallId: string;
  pathToolCallIds: readonly string[];
  depth: number;
  roleLabel: string;
  modelLabel: string | null;
  messageId?: string;
  turnId?: string;
  parentPaneId?: string;
}): SubagentPaneEntry {
  const leafId = params.pathToolCallIds[params.pathToolCallIds.length - 1] ?? params.rootToolCallId;
  const paneId = params.parentPaneId
    ? `${params.parentPaneId}:${leafId}`
    : `${params.conversationId}:${params.messageId ?? params.turnId ?? 'live'}:${params.rootToolCallId}`;
  return {
    paneId,
    conversationId: params.conversationId,
    threadId: params.threadId,
    ...(params.messageId ? { messageId: params.messageId } : {}),
    ...(params.turnId ? { turnId: params.turnId } : {}),
    rootToolCallId: params.rootToolCallId,
    pathToolCallIds: params.pathToolCallIds,
    depth: params.depth,
    roleLabel: params.roleLabel,
    ...(params.modelLabel ? { modelLabel: params.modelLabel } : {}),
  };
}

function buildCallRouteOption(params: {
  call: NormalizedToolCall;
  source: RootCallSource;
  conversationId: string;
  threadId: string | null;
  rootToolCallId: string;
  pathIds: readonly string[];
  ancestors: readonly SubagentPaneEntry[];
  depth: number;
  parentPaneId?: string;
  orderIndex: number;
}): { option: SubagentRouteOption; summary: ReturnType<typeof describeSubagentCall> } {
  const summary = describeSubagentCall(params.call);
  const status = normalizeSubagentRouteStatus(summary.status, params.source.turnStatus);
  const time = resolveSubagentTime(summary.subagent, status, params.source.fallbackUpdatedAtMs, params.source.fallbackUpdatedAtIso);
  const paneEntry = buildPaneEntryForCall({
    conversationId: params.conversationId,
    threadId: params.threadId,
    rootToolCallId: params.rootToolCallId,
    pathToolCallIds: params.pathIds,
    depth: params.depth,
    roleLabel: summary.roleLabel,
    modelLabel: summary.modelLabel,
    messageId: params.source.messageId,
    turnId: params.source.turnId,
    parentPaneId: params.parentPaneId,
  });
  const lineage = [...params.ancestors, paneEntry];
  const option: SubagentRouteOption = {
    id: `${params.conversationId}:${params.pathIds.join(':')}`,
    conversationId: params.conversationId,
    roleLabel: summary.roleLabel,
    title: compactSingleLine(summary.subagent?.description || summary.promptPreview || summary.roleLabel),
    status,
    statusRank: getSubagentStatusRank(status),
    updatedAtMs: time.updatedAtMs,
    ...(time.updatedAtIso ? { updatedAtIso: time.updatedAtIso } : {}),
    depth: params.depth,
    brokerManaged: false,
    ...(summary.modelLabel ? { modelLabel: summary.modelLabel } : {}),
    lineage,
    paneEntry,
    orderIndex: params.orderIndex,
  };
  return { option, summary };
}

function appendCallOptionsRecursive(params: {
  call: NormalizedToolCall;
  source: RootCallSource;
  conversationId: string;
  threadId: string | null;
  rootToolCallId: string;
  pathIds: readonly string[];
  ancestors: readonly SubagentPaneEntry[];
  depth: number;
  parentPaneId?: string;
  options: SubagentRouteOption[];
  nextOrder: () => number;
}): void {
  if (params.depth > MAX_ROUTE_DEPTH) return;
  const { option, summary } = buildCallRouteOption({ ...params, orderIndex: params.nextOrder() });
  params.options.push(option);
  for (const child of summary.subagent?.toolCalls ?? []) {
    if (!isNestedSubagentChild(child)) continue;
    appendCallOptionsRecursive({
      ...params,
      call: childToolCallToNormalized(child),
      pathIds: [...params.pathIds, child.toolCallId],
      ancestors: option.lineage,
      depth: params.depth + 1,
      parentPaneId: option.paneEntry.paneId,
    });
  }
}

export function compareSubagentRouteOptions(a: SubagentRouteOption, b: SubagentRouteOption): number {
  if (a.statusRank !== b.statusRank) return a.statusRank - b.statusRank;
  if (a.updatedAtMs !== b.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
  if (a.orderIndex !== b.orderIndex) return b.orderIndex - a.orderIndex;
  return a.depth - b.depth;
}

function buildCompanionRouteOption(
  conversationId: string,
  orderIndex: number,
  snapshot?: ConversationCompanionSnapshot | null,
): SubagentRouteOption {
  const node = buildCompanionSubagentNode(conversationId, snapshot);
  const updatedAtIso = snapshot?.session.updatedAt ?? snapshot?.entries[snapshot.entries.length - 1]?.createdAt;
  return {
    id: `companion:${conversationId}`, conversationId, roleLabel: node.roleLabel, title: node.title,
    status: 'completed', statusRank: 2, updatedAtMs: parseRouteTimestampMs(updatedAtIso),
    ...(updatedAtIso ? { updatedAtIso } : {}), depth: 1, brokerManaged: false,
    ...(node.harness ? { harness: node.harness } : {}), ...(node.modelLabel ? { modelLabel: node.modelLabel } : {}),
    lineage: [node.paneEntry], paneEntry: node.paneEntry, orderIndex,
  };
}

export function collectConversationSubagentOptions(params: CollectSubagentRouteOptionsParams): SubagentRouteOption[] {
  const { options, runIds } = collectManagedOptions(params.conversationId, params.managedRuns);
  const sources: RootCallSource[] = [];
  const indexById = new Map<string, number>();
  collectPersistedSources(params.conversationId, params.messages, runIds, sources, indexById);
  collectLiveSources(params.conversationId, params.activeTurns, runIds, sources, indexById);

  let seq = options.length;
  const threadId = params.threadId ?? null;
  for (const src of sources) {
    appendCallOptionsRecursive({
      call: src.call,
      source: src,
      conversationId: params.conversationId,
      threadId,
      rootToolCallId: src.call.toolCallId,
      pathIds: [src.call.toolCallId],
      ancestors: [],
      depth: 1,
      options,
      nextOrder: () => seq++,
    });
  }
  if (shouldIncludeCompanion(params)) {
    options.push(buildCompanionRouteOption(params.conversationId, seq++, params.companionSnapshot));
  }
  return options.sort(compareSubagentRouteOptions);
}

export function applySubagentRouteOpened(
  state: SubagentRouteVisibilityState,
  conversationId: string,
  panes: readonly SubagentPaneEntry[],
): SubagentRouteVisibilityState {
  const convPanes = panes.filter((p) => p.conversationId === conversationId).sort((a, b) => a.depth - b.depth);
  if (convPanes.length === 0) return state;
  return {
    visibleByConv: { ...state.visibleByConv, [conversationId]: true },
    rememberedPanesByConv: { ...state.rememberedPanesByConv, [conversationId]: convPanes },
  };
}

export function applySubagentRouteParked(
  state: SubagentRouteVisibilityState,
  conversationId: string,
  panesToRemember?: readonly SubagentPaneEntry[],
): SubagentRouteVisibilityState {
  const filtered = (panesToRemember ?? []).filter((p) => p.conversationId === conversationId).sort((a, b) => a.depth - b.depth);
  const existing = state.rememberedPanesByConv[conversationId] ?? [];
  const nextRemembered = filtered.length > 0 ? filtered : existing;
  return {
    visibleByConv: { ...state.visibleByConv, [conversationId]: false },
    rememberedPanesByConv:
      nextRemembered.length > 0
        ? { ...state.rememberedPanesByConv, [conversationId]: nextRemembered }
        : state.rememberedPanesByConv,
  };
}

export function isSubagentRouteVisible(
  openSubagentPanes: readonly SubagentPaneEntry[],
  routeState: SubagentRouteVisibilityState,
  conversationId: string | null,
): boolean {
  if (!conversationId) return false;
  if (!openSubagentPanes.some((p) => p.conversationId === conversationId)) return false;
  return routeState.visibleByConv[conversationId] !== false;
}

export function resolveConversationBreadcrumbRoute(params: {
  conversationId: string;
  openSubagentPanes: readonly SubagentPaneEntry[];
  routeState: SubagentRouteVisibilityState;
  rankedOptions: readonly SubagentRouteOption[];
}): ResolvedBreadcrumbRoute {
  const { conversationId, openSubagentPanes, routeState, rankedOptions } = params;
  const convOpen = openSubagentPanes.filter((p) => p.conversationId === conversationId).sort((a, b) => a.depth - b.depth);
  const isL3Active = convOpen.length > 0 && routeState.visibleByConv[conversationId] !== false;
  if (isL3Active) {
    return { isL3Active: true, activePanes: convOpen, rememberedPanes: convOpen, isAutoDefaultRemembered: false };
  }
  const explicit = routeState.rememberedPanesByConv[conversationId] ?? [];
  if (explicit.length > 0) {
    return { isL3Active: false, activePanes: [], rememberedPanes: explicit, isAutoDefaultRemembered: false };
  }
  const topOption = rankedOptions[0];
  if (topOption) {
    return { isL3Active: false, activePanes: [], rememberedPanes: topOption.lineage, isAutoDefaultRemembered: true };
  }
  return { isL3Active: false, activePanes: [], rememberedPanes: [], isAutoDefaultRemembered: false };
}

export function formatRelativeUpdateTime(updatedAtMs: number, nowMs: number): string {
  if (!updatedAtMs || !Number.isFinite(updatedAtMs)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000));
  if (diffSec < 10) return i18n.t('workspace:store.justNow');
  if (diffSec < 60) return i18n.t('workspace:store.secondsAgo', { count: diffSec });
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return i18n.t('workspace:store.minutesAgo', { count: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return i18n.t('workspace:store.hoursAgo', { count: diffHr });
  return i18n.t('workspace:store.daysAgo', { count: Math.floor(diffHr / 24) });
}
