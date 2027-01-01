/**
 * Purpose: Pure DOM-free collector for active/running background tasks, attention permission tickets, and shortcut arming guards.
 * Context: Powers top-right header dynamic pill, solid popover, and bottom-of-chat orb without scrolling up.
 * Exports/Usage: Export LiveRunningTaskItem, collectLiveRunningTasks, collectWorkbenchBackgroundTasks, shortcut guards, and formatLiveElapsed.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ../workspace-hub/backgroundTasksModel.ts, ./trajectoryModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type {
  ActivePartnerTurn,
  ConversationRecord,
  ManagedHarnessRunRecord,
  NormalizedToolCall,
  PermissionTicketRecord,
  SubagentPaneEntry,
  TaskHandoffRecord,
} from '../../types/index.ts';
import { toScopeKey } from '../../types/index.ts';
import {
  collectConversationBackgroundTasks,
  type BackgroundTaskItem,
} from '../workspace-hub/backgroundTasksModel.ts';
import { describeStepCall, resolveLiveActionTitle } from './trajectoryModel.ts';

export type LiveRunningTaskKind = 'managed' | 'subagent' | 'command' | 'tool' | 'handoff' | 'permission';
export type LiveRunningTaskAttentionState = 'running' | 'needs_attention' | 'error';

export interface LiveRunningTaskItem {
  readonly id: string;
  readonly kind: LiveRunningTaskKind;
  readonly title: string;
  readonly attentionState?: LiveRunningTaskAttentionState;
  readonly liveAction?: string;
  readonly outputSnippet?: string;
  readonly role?: string;
  readonly model?: string;
  readonly command?: string;
  readonly brokerManaged?: boolean;
  readonly managedRunId?: string;
  readonly toolCallCount?: number;
  readonly startedAtMs?: number;
  readonly subagentPaneEntry?: SubagentPaneEntry;
  readonly conversationId?: string;
  readonly threadId?: string | null;
  readonly conversationTitle?: string;
  readonly permissionRequestId?: string;
  readonly permissionToolName?: string;
  readonly daemonSessionId?: string;
}

export interface CollectLiveRunningTasksParams {
  readonly conversationId: string;
  readonly threadId?: string | null;
  readonly activeTurns?: Record<string, ActivePartnerTurn>;
  readonly managedRuns?: readonly ManagedHarnessRunRecord[];
  readonly handoffs?: readonly TaskHandoffRecord[];
  readonly pendingPermissions?: readonly PermissionTicketRecord[];
  readonly conversationTitle?: string;
}

export interface CollectWorkbenchBackgroundTasksParams {
  readonly activeConversationId: string | null;
  readonly activeThreadId?: string | null;
  readonly activeTurnsByScope: Record<string, Record<string, ActivePartnerTurn>>;
  readonly managedHarnessesByConv: Record<string, readonly ManagedHarnessRunRecord[]>;
  readonly handoffsByConv: Record<string, readonly TaskHandoffRecord[]>;
  readonly permissionsByConv: Record<string, readonly PermissionTicketRecord[]>;
  readonly conversations?: readonly ConversationRecord[];
  readonly selectItems?: (params: CollectLiveRunningTasksParams) => LiveRunningTaskItem[];
}

export interface BackgroundTasksPillSummary {
  readonly totalCount: number;
  readonly runningCount: number;
  readonly attentionCount: number;
  readonly hasAttention: boolean;
  readonly hasActive: boolean;
  readonly transitionSignature: string;
}

export interface KeyboardTargetLike {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
  readonly className?: string;
  readonly classList?: { readonly contains?: (token: string) => boolean };
  readonly getAttribute?: (name: string) => string | null;
  readonly closest?: (selector: string) => unknown;
}

export interface BackgroundTasksShortcutKeyEvent {
  readonly key?: string;
  readonly code?: string;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
  readonly defaultPrevented?: boolean;
}

export interface ShouldArmBackgroundTasksShortcutInput {
  readonly taskCount: number;
  readonly activeTarget?: KeyboardTargetLike | null;
  readonly hasActiveModal?: boolean;
}

const KIND_RANK: Record<LiveRunningTaskKind, number> = {
  permission: 0,
  managed: 1,
  subagent: 2,
  command: 3,
  tool: 4,
  handoff: 5,
};

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const EDITABLE_CLOSEST_SELECTOR = [
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[contenteditable="plaintext-only"]',
  '.xterm',
  '[aria-modal="true"]',
  '[role="dialog"]:not([data-live-tasks-popover="true"])',
  '.mbot-modal-scrim',
  '.mbot-drawer-scrim',
  '.mbot-file-viewer-scrim',
  '.mbot-cmdk-scrim',
].join(', ');

function truncateSnippet(raw: string | undefined, maxLen = 110): string | undefined {
  if (!raw) return undefined;
  const line = raw.replace(/\s+/g, ' ').trim();
  if (!line) return undefined;
  return line.length <= maxLen ? line : `${line.slice(0, maxLen - 1)}…`;
}

function resolveBgTaskAttentionSnippet(item: BackgroundTaskItem): { attention: boolean; snippet?: string } {
  const diag = item.activeBgTasks?.find((t) => t.likelyInteractivePrompt || t.likelyStalled);
  const tail = diag?.tailLines?.[diag.tailLines.length - 1];
  const rawSnippet = tail || item.outputText || item.liveAction || item.command;
  return {
    attention: Boolean(diag),
    snippet: truncateSnippet(rawSnippet),
  };
}

function resolveSessionIdForItem(item: BackgroundTaskItem, activeTurns?: Record<string, ActivePartnerTurn>): string | undefined {
  if (!activeTurns || item.brokerManaged) return undefined;
  for (const turn of Object.values(activeTurns)) {
    if (turn.status !== 'running' || !turn.daemonSessionId) continue;
    if (item.role && turn.partnerId === item.role) return turn.daemonSessionId;
    if (turn.toolCalls[item.id]) return turn.daemonSessionId;
  }
  return undefined;
}

function mapBackgroundToLiveItem(item: BackgroundTaskItem, params: CollectLiveRunningTasksParams): LiveRunningTaskItem {
  const kind: LiveRunningTaskKind = item.brokerManaged
    ? 'managed'
    : item.kind === 'subagent'
      ? 'subagent'
      : item.kind === 'command'
        ? 'command'
        : 'handoff';
  const { attention, snippet } = resolveBgTaskAttentionSnippet(item);
  const daemonSessionId = resolveSessionIdForItem(item, params.activeTurns);
  return {
    id: item.id,
    kind,
    title: item.title,
    attentionState: attention ? 'needs_attention' : 'running',
    ...(item.liveAction ? { liveAction: item.liveAction } : {}),
    ...(snippet ? { outputSnippet: snippet } : {}),
    ...(item.role ? { role: item.role } : {}),
    ...(item.model ? { model: item.model } : {}),
    ...(item.command ? { command: item.command } : {}),
    ...(item.brokerManaged ? { brokerManaged: true } : {}),
    ...(item.managedRunId ? { managedRunId: item.managedRunId } : {}),
    ...(item.toolCallCount !== undefined ? { toolCallCount: item.toolCallCount } : {}),
    ...(item.startedAtMs !== undefined ? { startedAtMs: item.startedAtMs } : {}),
    ...(item.subagentPaneEntry ? { subagentPaneEntry: item.subagentPaneEntry } : {}),
    conversationId: params.conversationId,
    threadId: params.threadId ?? null,
    ...(params.conversationTitle ? { conversationTitle: params.conversationTitle } : {}),
    ...(daemonSessionId ? { daemonSessionId } : {}),
  };
}

function collectExtraRunningTools(params: CollectLiveRunningTasksParams, seenIds: ReadonlySet<string>): LiveRunningTaskItem[] {
  if (!params.activeTurns) return [];
  const targetThread = params.threadId ?? null;
  const extras: LiveRunningTaskItem[] = [];
  for (const turn of Object.values(params.activeTurns)) {
    if (turn.conversationId !== params.conversationId || (turn.threadId ?? null) !== targetThread) continue;
    if (turn.status !== 'running') continue;
    const startedAtMs = Date.parse(turn.startedAt);
    const validStart = Number.isFinite(startedAtMs) ? startedAtMs : undefined;
    for (const call of Object.values(turn.toolCalls) as NormalizedToolCall[]) {
      if ((call.status !== 'running' && call.status !== 'pending') || seenIds.has(call.toolCallId)) continue;
      const detail = describeStepCall(call);
      const liveAction = resolveLiveActionTitle([call]);
      const snippet = truncateSnippet(liveAction || detail.label);
      extras.push({
        id: call.toolCallId,
        kind: 'tool',
        title: detail.semanticSummary || detail.label || call.toolName || call.canonicalName,
        attentionState: 'running',
        ...(liveAction ? { liveAction } : {}),
        ...(snippet ? { outputSnippet: snippet } : {}),
        role: turn.partnerId,
        ...(validStart !== undefined ? { startedAtMs: validStart } : {}),
        conversationId: params.conversationId,
        threadId: targetThread,
        ...(params.conversationTitle ? { conversationTitle: params.conversationTitle } : {}),
        ...(turn.daemonSessionId ? { daemonSessionId: turn.daemonSessionId } : {}),
      });
    }
  }
  return extras;
}

function collectPendingPermissionItems(params: CollectLiveRunningTasksParams): LiveRunningTaskItem[] {
  if (!params.pendingPermissions || params.pendingPermissions.length === 0) return [];
  const targetThread = params.threadId ?? null;
  const items: LiveRunningTaskItem[] = [];
  for (const ticket of params.pendingPermissions) {
    if (ticket.status !== 'pending' || ticket.conversationId !== params.conversationId) continue;
    if (targetThread !== null && (ticket.threadId ?? null) !== targetThread) continue;
    const createdMs = Date.parse(ticket.createdAt);
    const snippet = truncateSnippet(ticket.summary || ticket.toolName);
    items.push({
      id: `perm:${ticket.requestId}`,
      kind: 'permission',
      title: ticket.summary?.trim() || ticket.toolName || i18n.t('chat:liveTasks.pendingApprovalFallback'),
      attentionState: 'needs_attention',
      liveAction: i18n.t('chat:liveTasks.needsApprovalAction', { toolName: ticket.toolName }),
      ...(snippet ? { outputSnippet: snippet } : {}),
      role: ticket.partnerId,
      ...(Number.isFinite(createdMs) ? { startedAtMs: createdMs } : {}),
      conversationId: ticket.conversationId,
      threadId: ticket.threadId ?? null,
      ...(params.conversationTitle ? { conversationTitle: params.conversationTitle } : {}),
      permissionRequestId: ticket.requestId,
      permissionToolName: ticket.toolName,
      daemonSessionId: ticket.daemonSessionId,
    });
  }
  return items;
}

function compareLiveItems(a: LiveRunningTaskItem, b: LiveRunningTaskItem): number {
  const aAttn = a.attentionState === 'needs_attention' || a.attentionState === 'error' ? 0 : 1;
  const bAttn = b.attentionState === 'needs_attention' || b.attentionState === 'error' ? 0 : 1;
  if (aAttn !== bAttn) return aAttn - bAttn;
  const rankDiff = KIND_RANK[a.kind] - KIND_RANK[b.kind];
  if (rankDiff !== 0) return rankDiff;
  return (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0);
}

export function collectLiveRunningTasks(params: CollectLiveRunningTasksParams): LiveRunningTaskItem[] {
  const summary = collectConversationBackgroundTasks({
    conversationId: params.conversationId,
    threadId: params.threadId ?? null,
    activeTurns: params.activeTurns,
    managedRuns: params.managedRuns,
    handoffs: params.handoffs,
  });
  const baseItems = summary.running.map((item) => mapBackgroundToLiveItem(item, params));
  const seenIds = new Set(baseItems.map((i) => i.id));
  const extraTools = collectExtraRunningTools(params, seenIds);
  const permItems = collectPendingPermissionItems(params);
  return [...permItems, ...baseItems, ...extraTools].sort(compareLiveItems);
}

function collectScopeEntries(params: CollectWorkbenchBackgroundTasksParams): Array<{ conversationId: string; threadId: string | null }> {
  const seen = new Set<string>();
  const out: Array<{ conversationId: string; threadId: string | null }> = [];
  const add = (cid: string | null | undefined, tid: string | null): void => {
    if (!cid) return;
    const key = toScopeKey(cid, tid);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ conversationId: cid, threadId: tid });
  };
  add(params.activeConversationId, params.activeThreadId ?? null);
  for (const key of Object.keys(params.activeTurnsByScope)) {
    const idx = key.indexOf('::');
    const cid = idx >= 0 ? key.slice(0, idx) : key;
    const rawThread = idx >= 0 ? key.slice(idx + 2) : 'root';
    add(cid, !rawThread || rawThread === 'root' ? null : rawThread);
  }
  for (const cid of Object.keys(params.managedHarnessesByConv)) add(cid, null);
  for (const cid of Object.keys(params.handoffsByConv)) add(cid, null);
  for (const cid of Object.keys(params.permissionsByConv)) add(cid, null);
  return out;
}

export function collectWorkbenchBackgroundTasks(params: CollectWorkbenchBackgroundTasksParams): LiveRunningTaskItem[] {
  const titleByConv = new Map((params.conversations ?? []).map((c) => [c.id, c.title]));
  const select = params.selectItems ?? collectLiveRunningTasks;
  const deduped = new Map<string, LiveRunningTaskItem>();
  for (const scope of collectScopeEntries(params)) {
    const scopeKey = toScopeKey(scope.conversationId, scope.threadId);
    const items = select({
      conversationId: scope.conversationId,
      threadId: scope.threadId,
      activeTurns: params.activeTurnsByScope[scopeKey],
      managedRuns: params.managedHarnessesByConv[scope.conversationId],
      handoffs: params.handoffsByConv[scope.conversationId],
      pendingPermissions: params.permissionsByConv[scope.conversationId],
      conversationTitle: titleByConv.get(scope.conversationId),
    });
    for (const item of items) {
      const dedupeKey = `${item.conversationId ?? scope.conversationId}:${item.id}`;
      if (!deduped.has(dedupeKey)) deduped.set(dedupeKey, item);
    }
  }
  return [...deduped.values()].sort((a, b) => {
    const aAttn = a.attentionState === 'needs_attention' || a.attentionState === 'error';
    const bAttn = b.attentionState === 'needs_attention' || b.attentionState === 'error';
    if (aAttn !== bAttn) return aAttn ? -1 : 1;
    const aActive = a.conversationId === params.activeConversationId ? 0 : 1;
    const bActive = b.conversationId === params.activeConversationId ? 0 : 1;
    return aActive !== bActive ? aActive - bActive : compareLiveItems(a, b);
  });
}

export function summarizeBackgroundTasksPill(items: readonly LiveRunningTaskItem[]): BackgroundTasksPillSummary {
  let attentionCount = 0;
  let runningCount = 0;
  for (const item of items) {
    if (item.attentionState === 'needs_attention' || item.attentionState === 'error') attentionCount += 1;
    else runningCount += 1;
  }
  const hasAttention = attentionCount > 0;
  const hasActive = runningCount > 0;
  const sig = items.map((i) => `${i.id}:${i.attentionState ?? 'running'}`).join('|');
  return {
    totalCount: items.length,
    runningCount,
    attentionCount,
    hasAttention,
    hasActive,
    transitionSignature: `${items.length}:${attentionCount}:${runningCount}:${sig}`,
  };
}

export function isEditableKeyboardTarget(target: KeyboardTargetLike | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  if (target.tagName && EDITABLE_TAGS.has(target.tagName.toUpperCase())) return true;
  const ce = target.getAttribute?.('contenteditable');
  if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
  if (target.getAttribute?.('role') === 'textbox') return true;
  if (target.classList?.contains?.('xterm') || target.classList?.contains?.('xterm-helper-textarea')) return true;
  if (typeof target.className === 'string' && /\bxterm(?:-helper-textarea)?\b/.test(target.className)) return true;
  if (target.closest?.(EDITABLE_CLOSEST_SELECTOR)) return true;
  return false;
}

export function isBackgroundTasksShortcutEvent(event: BackgroundTasksShortcutKeyEvent): boolean {
  if (event.isComposing || event.repeat || event.defaultPrevented) return false;
  const isB = event.code === 'KeyB' || event.key?.toLowerCase() === 'b';
  if (!isB) return false;
  const isAltB = Boolean(event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey);
  const isModShiftB = Boolean((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey);
  return isAltB || isModShiftB;
}

export function shouldArmBackgroundTasksShortcut(input: ShouldArmBackgroundTasksShortcutInput): boolean {
  if (input.taskCount <= 0 || input.hasActiveModal) return false;
  return !isEditableKeyboardTarget(input.activeTarget);
}

const RAW_TASK_BRIEF_RE = /^<task_brief>|JOB_ID\s*&/i;

export function resolveCompactTaskLabel(item: LiveRunningTaskItem): string {
  const role = item.role?.trim() ?? '';
  const title = item.title.trim();
  if (role && (RAW_TASK_BRIEF_RE.test(title) || !title || (item.kind === 'subagent' && role.includes('[')))) {
    return role;
  }
  return title || role || i18n.t('chat:liveTasks.backgroundTaskFallback');
}

export function buildTaskTooltip(item: LiveRunningTaskItem, label: string): string {
  const parts = [label];
  if (item.conversationTitle) parts.push(item.conversationTitle);
  if (item.model) parts.push(item.model);
  if (item.liveAction && item.liveAction !== label) parts.push(item.liveAction);
  return parts.join(' · ');
}

export function formatLiveElapsed(startedAtMs: number | undefined, nowMs: number): string {
  if (startedAtMs === undefined || !Number.isFinite(startedAtMs)) return '';
  const totalSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}
