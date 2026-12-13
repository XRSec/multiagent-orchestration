/**
 * Purpose: Dynamic top-right background tasks pill, solid popover, and bottom-of-chat circular floating orb.
 * Context: Aggregates running harnesses/subagents/commands and needs_attention permission tickets with jump/stop/dismiss controls.
 * Exports/Usage: Export LiveRunningTasksHeaderTrigger and LiveRunningTasksBottomOrb from './LiveRunningTasksIndicator.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../store/runningTasksSelector.ts, ./liveRunningTasksModel.ts.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  ChevronRight,
  GitCommitHorizontal,
  Loader2,
  ShieldAlert,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { selectLiveRunningTasks } from '../../store/runningTasksSelector.ts';
import { useResolvedSubagentStatuses } from '../../store/subagentResolvedStatusStore.ts';
import { toScopeKey } from '../../types/index.ts';
import { openRightSidebarTab } from '../workspace-hub/index.ts';
import { usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import {
  buildTaskTooltip,
  collectWorkbenchBackgroundTasks,
  formatLiveElapsed,
  isBackgroundTasksShortcutEvent,
  resolveCompactTaskLabel,
  shouldArmBackgroundTasksShortcut,
  summarizeBackgroundTasksPill,
  type KeyboardTargetLike,
  type LiveRunningTaskItem,
} from './liveRunningTasksModel.ts';
import './liveRunningTasks.css';

const EMPTY_PERMS = [] as const;
const BLOCKING_MODAL_SELECTOR =
  '.mbot-modal-scrim, .mbot-drawer-scrim, .mbot-file-viewer-scrim, .mbot-cmdk-scrim, [aria-modal="true"], [role="dialog"]:not([data-live-tasks-popover="true"])';

function useSecondTicker(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return nowMs;
}

function useLiveRunningTasks(conversationId: string, threadId: string | null) {
  const scopeKey = toScopeKey(conversationId, threadId);
  const activeTurns = useDaemonStore((s) => s.activeTurnsByScope[scopeKey]);
  const managedRuns = useDaemonStore((s) => s.managedHarnessesByConv[conversationId]);
  const handoffs = useDaemonStore((s) => s.handoffsByConv[conversationId]);
  const pendingPermissions = useDaemonStore((s) => s.permissionsByConv[conversationId] ?? EMPTY_PERMS);
  const resolvedStatuses = useResolvedSubagentStatuses();

  const items = useMemo(
    () => selectLiveRunningTasks({ conversationId, threadId, activeTurns, managedRuns, handoffs, pendingPermissions, resolvedStatuses }),
    [conversationId, threadId, activeTurns, managedRuns, handoffs, pendingPermissions, resolvedStatuses],
  );
  const nowMs = useSecondTicker(items.length > 0);
  return { items, nowMs };
}

function useWorkbenchBackgroundTasks(activeConversationId: string | null, activeThreadId: string | null) {
  const activeTurnsByScope = useDaemonStore((s) => s.activeTurnsByScope);
  const managedHarnessesByConv = useDaemonStore((s) => s.managedHarnessesByConv);
  const handoffsByConv = useDaemonStore((s) => s.handoffsByConv);
  const permissionsByConv = useDaemonStore((s) => s.permissionsByConv);
  const conversations = useDaemonStore((s) => s.conversations);
  const resolvedStatuses = useResolvedSubagentStatuses();
  const [dismissedIds, setDismissedIds] = useState<string[]>([]);

  const rawItems = useMemo(
    () =>
      collectWorkbenchBackgroundTasks({
        activeConversationId,
        activeThreadId,
        activeTurnsByScope,
        managedHarnessesByConv,
        handoffsByConv,
        permissionsByConv,
        conversations,
        selectItems: (p) => selectLiveRunningTasks({ ...p, resolvedStatuses }),
      }),
    [activeConversationId, activeThreadId, activeTurnsByScope, managedHarnessesByConv, handoffsByConv, permissionsByConv, conversations, resolvedStatuses],
  );

  useEffect(() => {
    setDismissedIds((prev) => {
      if (prev.length === 0) return prev;
      const activeSet = new Set(rawItems.map((i) => i.id));
      const next = prev.filter((id) => activeSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [rawItems]);

  const items = useMemo(
    () => (dismissedIds.length === 0 ? rawItems : rawItems.filter((item) => !dismissedIds.includes(item.id))),
    [rawItems, dismissedIds],
  );
  const dismissItem = useCallback((id: string) => setDismissedIds((prev) => (prev.includes(id) ? prev : [...prev, id])), []);
  const nowMs = useSecondTicker(items.length > 0);
  return { items, nowMs, dismissItem };
}

function usePillTransitionPulse(signature: string, active: boolean): boolean {
  const [pulsing, setPulsing] = useState(active);
  const prevSigRef = useRef<string>(signature);

  useEffect(() => {
    if (!active) {
      prevSigRef.current = signature;
      setPulsing(false);
      return;
    }
    if (prevSigRef.current === signature && pulsing) {
      const id = window.setTimeout(() => setPulsing(false), 440);
      return () => window.clearTimeout(id);
    }
    prevSigRef.current = signature;
    setPulsing(true);
    const id = window.setTimeout(() => setPulsing(false), 440);
    return () => window.clearTimeout(id);
  }, [signature, active]);

  return pulsing;
}

function useBackgroundTasksShortcut(taskCount: number, onToggle: () => void): void {
  useEffect(() => {
    if (taskCount <= 0) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isBackgroundTasksShortcutEvent(event)) return;
      const activeTarget = (event.target ?? document.activeElement) as KeyboardTargetLike | null;
      const hasActiveModal = Boolean(document.querySelector(BLOCKING_MODAL_SELECTOR));
      if (!shouldArmBackgroundTasksShortcut({ taskCount, activeTarget, hasActiveModal })) return;
      event.preventDefault();
      onToggle();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [taskCount, onToggle]);
}

function renderTaskKindIcon(item: LiveRunningTaskItem) {
  if (item.kind === 'permission' || item.attentionState === 'needs_attention') {
    return <ShieldAlert size={13} aria-hidden="true" />;
  }
  if (item.kind === 'managed' || item.kind === 'subagent') return <Bot size={13} aria-hidden="true" />;
  if (item.kind === 'command') return <Terminal size={13} aria-hidden="true" />;
  if (item.kind === 'handoff') return <GitCommitHorizontal size={13} aria-hidden="true" />;
  return <Wrench size={13} aria-hidden="true" />;
}

async function stopTaskItem(item: LiveRunningTaskItem): Promise<void> {
  if (item.managedRunId) {
    await daemonStore.abortManagedHarness(item.managedRunId);
    return;
  }
  if (item.daemonSessionId) {
    await daemonStore.abortSession(item.daemonSessionId);
  }
}

function TaskRowActions({
  item,
  stopping,
  onStop,
  onDismiss,
}: {
  readonly item: LiveRunningTaskItem;
  readonly stopping: boolean;
  readonly onStop: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly onDismiss?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const canStop = item.kind !== 'permission' && Boolean(item.managedRunId || item.daemonSessionId);
  return (
    <span className="mbot-live-tasks-row__actions">
      {canStop ? (
        <button
          type="button"
          className="mbot-live-tasks-action mbot-live-tasks-action--stop"
          data-testid={`live-task-stop-${item.id}`}
          title="停止任务"
          aria-label={`停止 ${item.title}`}
          disabled={stopping}
          onClick={onStop}
        >
          <Square size={10} aria-hidden="true" />
        </button>
      ) : null}
      {onDismiss ? (
        <button
          type="button"
          className="mbot-live-tasks-action"
          data-testid={`live-task-dismiss-${item.id}`}
          title="从浮窗收起"
          aria-label={`收起 ${item.title}`}
          onClick={onDismiss}
        >
          <X size={11} aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );
}

function TaskRowContent({
  item,
  nowMs,
  activeConversationId,
  isAttention,
}: {
  readonly item: LiveRunningTaskItem;
  readonly nowMs: number;
  readonly activeConversationId?: string | null;
  readonly isAttention: boolean;
}) {
  const elapsed = formatLiveElapsed(item.startedAtMs, nowMs);
  const label = resolveCompactTaskLabel(item);
  const snippet = item.outputSnippet || item.liveAction;
  const showConvTag = Boolean(item.conversationTitle && item.conversationId && item.conversationId !== activeConversationId);
  return (
    <>
      <span className={`mbot-live-tasks-row__icon${isAttention ? ' mbot-live-tasks-row__icon--attention' : ''}`}>
        {renderTaskKindIcon(item)}
      </span>
      <span className="mbot-live-tasks-row__main">
        <span className="mbot-live-tasks-row__top">
          <span className="mbot-live-tasks-row__title">{label}</span>
          {showConvTag ? <span className="mbot-live-tasks-row__conv">{item.conversationTitle}</span> : null}
        </span>
        {snippet ? <span className="mbot-live-tasks-row__snippet">{snippet}</span> : null}
      </span>
      {elapsed ? <span className="mbot-live-tasks-row__elapsed">{elapsed}</span> : null}
      <ChevronRight size={13} className="mbot-live-tasks-row__arrow" aria-hidden="true" />
    </>
  );
}

function LiveRunningTaskRow({
  item,
  nowMs,
  activeConversationId,
  onSelect,
  onDismiss,
}: {
  readonly item: LiveRunningTaskItem;
  readonly nowMs: number;
  readonly activeConversationId?: string | null;
  readonly onSelect: () => void;
  readonly onDismiss?: (id: string) => void;
}) {
  const [stopping, setStopping] = useState(false);
  const label = resolveCompactTaskLabel(item);
  const isAttention = item.attentionState === 'needs_attention' || item.attentionState === 'error';
  const handleStop = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (stopping) return;
    setStopping(true);
    void stopTaskItem(item).finally(() => setStopping(false));
  };
  const handleDismiss = (event: MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    onDismiss?.(item.id);
  };
  return (
    <div className={`mbot-live-tasks-row-shell${isAttention ? ' mbot-live-tasks-row-shell--attention' : ''}`}>
      <button type="button" className="mbot-live-tasks-row" data-testid="live-running-task-row" title={buildTaskTooltip(item, label)} onClick={onSelect}>
        <TaskRowContent item={item} nowMs={nowMs} activeConversationId={activeConversationId} isAttention={isAttention} />
      </button>
      <TaskRowActions item={item} stopping={stopping} onStop={handleStop} onDismiss={onDismiss ? handleDismiss : undefined} />
    </div>
  );
}

function jumpToTaskTarget(item: LiveRunningTaskItem, activeConversationId?: string | null): void {
  if (item.conversationId && item.conversationId !== activeConversationId) {
    void daemonStore.selectConversation(item.conversationId);
  }
  if (item.subagentPaneEntry) {
    daemonStore.openSubagentPane(item.subagentPaneEntry);
    return;
  }
  if (item.kind !== 'permission') {
    openRightSidebarTab('tasks');
  }
}

function PopoverHeader({ hasAttention, headText, onOpenSidebar }: {
  readonly hasAttention: boolean;
  readonly headText: string;
  readonly onOpenSidebar: () => void;
}) {
  return (
    <div className="mbot-live-tasks-popover__head">
      <span className="mbot-live-tasks-popover__title">
        {hasAttention ? (
          <AlertTriangle size={12} className="mbot-live-tasks-attn-icon" aria-hidden="true" />
        ) : (
          <Loader2 size={12} className="mbot-live-tasks-spin" aria-hidden="true" />
        )}
        <span>{headText}</span>
        <kbd className="mbot-live-tasks-popover__kbd">Alt+B</kbd>
      </span>
      <button type="button" className="mbot-live-tasks-popover__link" onClick={onOpenSidebar}>
        <span>右侧栏全部</span>
        <ArrowUpRight size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function LiveRunningTasksPopover({
  items, nowMs, placement, activeConversationId, onClose, onDismiss,
}: {
  readonly items: readonly LiveRunningTaskItem[];
  readonly nowMs: number;
  readonly placement: 'up' | 'down';
  readonly activeConversationId?: string | null;
  readonly onClose: () => void;
  readonly onDismiss?: (id: string) => void;
}) {
  const summary = summarizeBackgroundTasksPill(items);
  const headText = summary.hasAttention
    ? `${summary.runningCount} 运行 · ${summary.attentionCount} 待处理`
    : `正在运行 · ${items.length}`;

  return (
    <div
      className={`mbot-live-tasks-popover mbot-live-tasks-popover--${placement}`}
      role="dialog"
      aria-label="后台运行任务"
      data-live-tasks-popover="true"
      data-testid="live-running-tasks-popover"
    >
      <PopoverHeader hasAttention={summary.hasAttention} headText={headText} onOpenSidebar={() => { onClose(); openRightSidebarTab('tasks'); }} />
      <div className="mbot-live-tasks-popover__list">
        {items.map((item) => (
          <LiveRunningTaskRow
            key={`${item.conversationId ?? ''}:${item.id}`}
            item={item}
            nowMs={nowMs}
            activeConversationId={activeConversationId}
            onSelect={() => { onClose(); jumpToTaskTarget(item, activeConversationId); }}
            onDismiss={onDismiss}
          />
        ))}
      </div>
    </div>
  );
}

function formatPillLabel(summary: ReturnType<typeof summarizeBackgroundTasksPill>): string {
  if (summary.hasAttention && summary.runningCount > 0) {
    return `${summary.runningCount} 运行 · ${summary.attentionCount} 待处理`;
  }
  if (summary.hasAttention) return `${summary.attentionCount} 待审批`;
  return `${summary.runningCount} 运行中`;
}

function buildHeaderPillClass(open: boolean, hasAttention: boolean, pulsing: boolean): string {
  return [
    'mbot-live-tasks-header-btn',
    open ? 'mbot-live-tasks-header-btn--open' : '',
    hasAttention ? 'mbot-live-tasks-header-btn--attention' : '',
    pulsing ? 'mbot-epitaxy-pill-pulse' : '',
  ].filter(Boolean).join(' ');
}

function HeaderTriggerButton({
  open, pulsing, taskCount, firstLabel, summary, onToggle,
}: {
  readonly open: boolean;
  readonly pulsing: boolean;
  readonly taskCount: number;
  readonly firstLabel: string;
  readonly summary: ReturnType<typeof summarizeBackgroundTasksPill>;
  readonly onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={buildHeaderPillClass(open, summary.hasAttention, pulsing)}
      aria-expanded={open}
      aria-label={`查看 ${taskCount} 个后台任务 (Alt+B)`}
      title={`${formatPillLabel(summary)}：${firstLabel}`}
      data-attention={summary.hasAttention ? 'true' : undefined}
      data-testid="live-tasks-header-trigger"
      onClick={onToggle}
    >
      {summary.hasActive ? <span className="mbot-epitaxy-linear-sweep" aria-hidden="true" /> : null}
      {summary.hasAttention ? (
        <AlertTriangle size={12} className="mbot-live-tasks-attn-icon" aria-hidden="true" />
      ) : (
        <Loader2 size={12} className="mbot-live-tasks-spin" aria-hidden="true" />
      )}
      <span className="mbot-live-tasks-header-btn__label">{formatPillLabel(summary)}</span>
    </button>
  );
}

export function LiveRunningTasksHeaderTrigger({
  conversationId = null,
  activeThreadId = null,
}: {
  readonly conversationId?: string | null;
  readonly activeThreadId?: string | null;
}) {
  const { items, nowMs, dismissItem } = useWorkbenchBackgroundTasks(conversationId, activeThreadId);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const summary = useMemo(() => summarizeBackgroundTasksPill(items), [items]);
  const pulsing = usePillTransitionPulse(summary.transitionSignature, items.length > 0);
  const toggleOpen = useCallback(() => setOpen((v) => !v), []);

  usePopoverDismiss(open, wrapRef, () => setOpen(false));
  useBackgroundTasksShortcut(items.length, toggleOpen);
  useEffect(() => { if (items.length === 0 && open) setOpen(false); }, [items.length, open]);

  if (items.length === 0) return null;
  const firstLabel = items[0] ? resolveCompactTaskLabel(items[0]) : '';
  return (
    <div ref={wrapRef} className="mbot-live-tasks-wrap">
      <HeaderTriggerButton
        open={open} pulsing={pulsing} taskCount={items.length}
        firstLabel={firstLabel} summary={summary} onToggle={toggleOpen}
      />
      {open ? (
        <LiveRunningTasksPopover
          items={items} nowMs={nowMs} placement="down" activeConversationId={conversationId}
          onClose={() => setOpen(false)} onDismiss={dismissItem}
        />
      ) : null}
    </div>
  );
}

export function LiveRunningTasksBottomOrb({
  conversationId,
  threadId = null,
}: {
  readonly conversationId: string;
  readonly threadId?: string | null;
}) {
  const { items, nowMs } = useLiveRunningTasks(conversationId, threadId);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  usePopoverDismiss(open, wrapRef, () => setOpen(false));

  useEffect(() => {
    if (items.length === 0 && open) setOpen(false);
  }, [items.length, open]);

  if (items.length === 0) return null;
  const firstLabel = items[0] ? resolveCompactTaskLabel(items[0]) : '';

  return (
    <div ref={wrapRef} className="mbot-live-tasks-bottom-anchor">
      <button
        type="button"
        className={`mbot-live-tasks-orb${open ? ' mbot-live-tasks-orb--open' : ''}`}
        aria-expanded={open}
        aria-label={`查看 ${items.length} 个正在运行的后台任务`}
        title={`正在运行 (${items.length})：${firstLabel}`}
        data-testid="live-tasks-bottom-orb"
        onClick={() => setOpen((v) => !v)}
      >
        <Loader2 size={15} className="mbot-live-tasks-spin" aria-hidden="true" />
        <span className="mbot-live-tasks-orb__badge">{items.length}</span>
      </button>
      {open ? (
        <LiveRunningTasksPopover
          items={items}
          nowMs={nowMs}
          placement="up"
          activeConversationId={conversationId}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </div>
  );
}
