/**
 * Purpose: Running-only live background tasks indicators for both top-right header and bottom-of-chat circular floating orb.
 * Context: Compact single-line task rows displaying the clean task/role name and elapsed time without overflow or prompt clutter.
 * Exports/Usage: Export LiveRunningTasksHeaderTrigger and LiveRunningTasksBottomOrb from './LiveRunningTasksIndicator.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../store/subagentResolvedStatusStore.ts, ./liveRunningTasksModel.ts.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Bot,
  ChevronRight,
  GitCommitHorizontal,
  Loader2,
  Terminal,
  Wrench,
} from 'lucide-react';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { selectLiveRunningTasks } from '../../store/runningTasksSelector.ts';
import { useResolvedSubagentStatuses } from '../../store/subagentResolvedStatusStore.ts';
import { toScopeKey } from '../../types/index.ts';
import { openRightSidebarTab } from '../workspace-hub/index.ts';
import { usePopoverDismiss } from './ConversationHeaderBadges.tsx';
import {
  formatLiveElapsed,
  type LiveRunningTaskItem,
} from './liveRunningTasksModel.ts';
import './liveRunningTasks.css';

const RAW_TASK_BRIEF_RE = /^<task_brief>|JOB_ID\s*&/i;

function resolveCompactTaskLabel(item: LiveRunningTaskItem): string {
  const role = item.role?.trim() ?? '';
  const title = item.title.trim();
  if (role && (RAW_TASK_BRIEF_RE.test(title) || !title || (item.kind === 'subagent' && role.includes('[')))) {
    return role;
  }
  return title || role || '后台任务';
}

function buildTaskTooltip(item: LiveRunningTaskItem, label: string): string {
  const parts = [label];
  if (item.model) parts.push(item.model);
  if (item.liveAction && item.liveAction !== label) parts.push(item.liveAction);
  return parts.join(' · ');
}

function useLiveRunningTasks(conversationId: string, threadId: string | null) {
  const scopeKey = toScopeKey(conversationId, threadId);
  const activeTurns = useDaemonStore((s) => s.activeTurnsByScope[scopeKey]);
  const managedRuns = useDaemonStore((s) => s.managedHarnessesByConv[conversationId]);
  const handoffs = useDaemonStore((s) => s.handoffsByConv[conversationId]);
  const resolvedStatuses = useResolvedSubagentStatuses();

  const items = useMemo(
    () => selectLiveRunningTasks({ conversationId, threadId, activeTurns, managedRuns, handoffs, resolvedStatuses }),
    [conversationId, threadId, activeTurns, managedRuns, handoffs, resolvedStatuses],
  );

  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (items.length === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [items.length]);

  return { items, nowMs };
}

function renderTaskKindIcon(kind: LiveRunningTaskItem['kind']) {
  if (kind === 'managed' || kind === 'subagent') return <Bot size={13} aria-hidden="true" />;
  if (kind === 'command') return <Terminal size={13} aria-hidden="true" />;
  if (kind === 'handoff') return <GitCommitHorizontal size={13} aria-hidden="true" />;
  return <Wrench size={13} aria-hidden="true" />;
}

function LiveRunningTaskRow({
  item,
  nowMs,
  onSelect,
}: {
  readonly item: LiveRunningTaskItem;
  readonly nowMs: number;
  readonly onSelect: () => void;
}) {
  const elapsed = formatLiveElapsed(item.startedAtMs, nowMs);
  const label = resolveCompactTaskLabel(item);
  const tooltip = buildTaskTooltip(item, label);
  return (
    <button
      type="button"
      className="mbot-live-tasks-row"
      data-testid="live-running-task-row"
      title={tooltip}
      onClick={onSelect}
    >
      <span className="mbot-live-tasks-row__icon">{renderTaskKindIcon(item.kind)}</span>
      <span className="mbot-live-tasks-row__title">{label}</span>
      {elapsed ? <span className="mbot-live-tasks-row__elapsed">{elapsed}</span> : null}
      <ChevronRight size={13} className="mbot-live-tasks-row__arrow" aria-hidden="true" />
    </button>
  );
}

function LiveRunningTasksPopover({
  items,
  nowMs,
  placement,
  onClose,
}: {
  readonly items: readonly LiveRunningTaskItem[];
  readonly nowMs: number;
  readonly placement: 'up' | 'down';
  readonly onClose: () => void;
}) {
  const handleSelectItem = (item: LiveRunningTaskItem): void => {
    onClose();
    if (item.subagentPaneEntry) {
      daemonStore.openSubagentPane(item.subagentPaneEntry);
      return;
    }
    openRightSidebarTab('tasks');
  };

  return (
    <div
      className={`mbot-live-tasks-popover mbot-live-tasks-popover--${placement}`}
      role="dialog"
      aria-label="正在运行的后台任务"
      data-testid="live-running-tasks-popover"
    >
      <div className="mbot-live-tasks-popover__head">
        <span className="mbot-live-tasks-popover__title">
          <Loader2 size={12} className="mbot-live-tasks-spin" aria-hidden="true" />
          <span>{`正在运行 · ${items.length}`}</span>
        </span>
        <button
          type="button"
          className="mbot-live-tasks-popover__link"
          onClick={() => { onClose(); openRightSidebarTab('tasks'); }}
        >
          <span>右侧栏全部</span>
          <ArrowUpRight size={11} aria-hidden="true" />
        </button>
      </div>
      <div className="mbot-live-tasks-popover__list">
        {items.map((item) => (
          <LiveRunningTaskRow key={item.id} item={item} nowMs={nowMs} onSelect={() => handleSelectItem(item)} />
        ))}
      </div>
    </div>
  );
}

export function LiveRunningTasksHeaderTrigger({
  conversationId,
  activeThreadId,
}: {
  readonly conversationId: string;
  readonly activeThreadId: string | null;
}) {
  const { items, nowMs } = useLiveRunningTasks(conversationId, activeThreadId);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  usePopoverDismiss(open, wrapRef, () => setOpen(false));

  useEffect(() => {
    if (items.length === 0 && open) setOpen(false);
  }, [items.length, open]);

  if (items.length === 0) return null;
  const firstLabel = items[0] ? resolveCompactTaskLabel(items[0]) : '';

  return (
    <div ref={wrapRef} className="mbot-live-tasks-wrap">
      <button
        type="button"
        className={`mbot-live-tasks-header-btn${open ? ' mbot-live-tasks-header-btn--open' : ''}`}
        aria-expanded={open}
        aria-label={`查看 ${items.length} 个正在运行的任务`}
        title={`正在运行：${firstLabel}`}
        data-testid="live-tasks-header-trigger"
        onClick={() => setOpen((v) => !v)}
      >
        <Loader2 size={12} className="mbot-live-tasks-spin" aria-hidden="true" />
        <span>{`${items.length} 运行中`}</span>
      </button>
      {open ? <LiveRunningTasksPopover items={items} nowMs={nowMs} placement="down" onClose={() => setOpen(false)} /> : null}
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
      {open ? <LiveRunningTasksPopover items={items} nowMs={nowMs} placement="up" onClose={() => setOpen(false)} /> : null}
    </div>
  );
}
