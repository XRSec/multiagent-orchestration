/**
 * Purpose: Solid popover and row action renderers for LiveRunningTasksIndicator.
 * Context: Extracted from LiveRunningTasksIndicator.tsx to keep every module <= 500 lines and every function <= 50 lines.
 * Exports/Usage: Export LiveRunningTasksPopover from './LiveRunningTasksPopover.tsx'.
 * Prerequisites: React 19, react-i18next, lucide-react, ../../store/daemonStore.ts, ./liveRunningTasksModel.ts.
 */
import { useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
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
import { daemonStore } from '../../store/daemonStore.ts';
import { openRightSidebarTab, setRightSidebarMaximized } from '../workspace-hub/index.ts';
import {
  buildTaskTooltip,
  formatLiveElapsed,
  resolveCompactTaskLabel,
  summarizeBackgroundTasksPill,
  type LiveRunningTaskItem,
} from './liveRunningTasksModel.ts';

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
  const { t } = useTranslation('chat');
  const canStop = item.kind !== 'permission' && Boolean(item.managedRunId || item.daemonSessionId);
  return (
    <span className="mbot-live-tasks-row__actions">
      {canStop ? (
        <button
          type="button"
          className="mbot-live-tasks-action mbot-live-tasks-action--stop"
          data-testid={`live-task-stop-${item.id}`}
          title={t('liveTasks.stopTask')}
          aria-label={t('liveTasks.stopAria', { title: item.title })}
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
          title={t('liveTasks.dismissTitle')}
          aria-label={t('liveTasks.dismissAria', { title: item.title })}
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
    setRightSidebarMaximized(false);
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
  const { t } = useTranslation('chat');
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
        <span>{t('liveTasks.viewAllRightSidebar')}</span>
        <ArrowUpRight size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

export function LiveRunningTasksPopover({
  items, nowMs, placement, activeConversationId, onClose, onDismiss,
}: {
  readonly items: readonly LiveRunningTaskItem[];
  readonly nowMs: number;
  readonly placement: 'up' | 'down';
  readonly activeConversationId?: string | null;
  readonly onClose: () => void;
  readonly onDismiss?: (id: string) => void;
}) {
  const { t } = useTranslation('chat');
  const summary = summarizeBackgroundTasksPill(items);
  const headText = summary.hasAttention
    ? t('liveTasks.runningAndAttention', { running: summary.runningCount, attention: summary.attentionCount })
    : t('liveTasks.runningCountHeader', { count: items.length });

  return (
    <div
      className={`mbot-live-tasks-popover mbot-live-tasks-popover--${placement}`}
      role="dialog"
      aria-label={t('liveTasks.popoverAria')}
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
