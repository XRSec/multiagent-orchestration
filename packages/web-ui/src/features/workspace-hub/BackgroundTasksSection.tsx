/**
 * Purpose: AGY Hub × Cindy × T3-style Background Tasks section with live running ticker, See-all fold, inline command accordion, and Col 3/4 subagent launcher.
 * Context: Rendered inside WorkspaceHubPane; connects subagent rows directly to daemonStore.openSubagentPane.
 * Exports/Usage: Export BackgroundTasksSection and BackgroundTasksSectionProps from './BackgroundTasksSection.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./backgroundTasksModel.ts.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../i18n/index.ts';
import {
  AlertCircle,
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  GitBranch,
  Layers,
  Loader2,
  Square,
  Terminal,
} from 'lucide-react';
import type { ActiveBgTaskDiagnostic } from '../../api/agySubagentClient.ts';
import { Badge, type BadgeTone } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { isSubagentOpenInRightSplit, type SplitPaneState } from '../../store/splitPaneModel.ts';
import { useSplitPaneState } from '../../store/splitPaneStore.ts';
import {
  useResolvedSubagentStatuses,
  type ResolvedSubagentStatusEntry,
} from '../../store/subagentResolvedStatusStore.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import type { SubagentPaneEntry } from '../../types/index.ts';
import { formatDurationMs } from '../chat/trajectoryModel.ts';
import { SubagentFullPageIconButton } from '../split-pane/SplitPaneHeader.tsx';
import { openSubagentFullPage, openSubagentRespectingSplit } from '../split-pane/subagentOpenAction.ts';
import { BgTaskStallBadge, pickAttentionBgTask } from './BgTaskStallBadge.tsx';
import type { BackgroundTaskItem, BackgroundTasksSummary } from './backgroundTasksModel.ts';
import { getWorkspaceHubState, subscribeWorkspaceHubStore } from './workspaceHubStore.ts';
import './workspaceHubTasks.css';

export interface BackgroundTasksSectionProps {
  summary: BackgroundTasksSummary;
  searchQuery: string;
  openSubagentPanes: readonly SubagentPaneEntry[];
  conversationId?: string | null;
  baseUrl?: string;
  active?: boolean;
}

const selectTasksTabActive = (): boolean => {
  const st = getWorkspaceHubState();
  return st.open && st.activeTab === 'tasks';
};

function useLiveTicker(active: boolean): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return nowMs;
}

function formatTaskElapsed(item: BackgroundTaskItem, nowMs: number): string {
  if (item.startedAtMs === undefined) return '';
  const endMs = item.status === 'running' ? nowMs : item.finishedAtMs;
  if (endMs === undefined || endMs < item.startedAtMs) return '';
  return formatDurationMs(endMs - item.startedAtMs);
}

function TaskKindIcon({ kind }: { kind: BackgroundTaskItem['kind'] }) {
  if (kind === 'subagent') return <Bot size={13} aria-hidden="true" />;
  if (kind === 'command') return <Terminal size={13} aria-hidden="true" />;
  return <GitBranch size={13} aria-hidden="true" />;
}

function TaskStatusIndicator({ status }: { status: BackgroundTaskItem['status'] }) {
  if (status === 'running') return <Loader2 size={13} className="mbot-hub-spin mbot-hub-status--running" aria-hidden="true" />;
  if (status === 'queued') return <Clock size={13} className="mbot-hub-status--queued" aria-hidden="true" />;
  if (status === 'failed') return <AlertCircle size={13} className="mbot-hub-status--failed" aria-hidden="true" />;
  return <CheckCircle2 size={13} className="mbot-hub-status--ok" aria-hidden="true" />;
}

function statusLabel(status: BackgroundTaskItem['status']): string {
  if (status === 'running') return i18n.t('workspace:tasks.statusRunning');
  if (status === 'queued') return i18n.t('workspace:tasks.statusQueued');
  if (status === 'failed') return i18n.t('workspace:tasks.statusFailed');
  return i18n.t('workspace:tasks.statusCompleted');
}

function statusTone(status: BackgroundTaskItem['status']): BadgeTone {
  if (status === 'running') return 'thinking';
  if (status === 'queued') return 'warn';
  if (status === 'failed') return 'danger';
  return 'ok';
}

function formatCompactTokens(tokens?: number): string {
  if (!tokens || tokens <= 0) return '';
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 10000 ? 0 : 1)}k tok`;
  return `${tokens} tok`;
}

function formatHarnessBadge(harness?: BackgroundTaskItem['harness']): string {
  if (harness === 'claude-code') return 'Claude Code';
  if (harness === 'agy') return 'AGY';
  return '';
}

function TaskMetaBadges({ item }: { item: BackgroundTaskItem }) {
  const { t } = useTranslation('workspace');
  const harnessLabel = formatHarnessBadge(item.harness);
  const modelLabel = item.resolvedModel || item.model;
  return (
    <>
      {item.brokerManaged ? (
        <Badge tone="accent" size="xs" title={t('subagent.brokerTooltip')}>{t('subagent.brokerManagedBadge')}</Badge>
      ) : null}
      {harnessLabel ? <Badge tone="info" size="xs">{harnessLabel}</Badge> : null}
      {item.role ? <Badge tone="neutral" size="xs">{item.role}</Badge> : null}
      {modelLabel ? <Badge tone="outline" size="xs" mono>{modelLabel}</Badge> : null}
      {item.rawStatus === 'aborted' ? <Badge tone="warn" size="xs">{t('subagent.statusAborted')}</Badge> : null}
      {item.depth > 1 ? <Badge tone="thinking" size="xs">L{item.depth}</Badge> : null}
    </>
  );
}

function TaskMetaLine({ item, elapsed }: { item: BackgroundTaskItem; elapsed: string }) {
  const { t } = useTranslation('workspace');
  const tokenLabel = formatCompactTokens(item.contextTokens);
  return (
    <span className="mbot-hub-task__meta">
      <TaskMetaBadges item={item} />
      {item.toolCallCount ? <span className="mbot-hub-task__elapsed">{t('tasks.stepCount', { count: item.toolCallCount })}</span> : null}
      {tokenLabel ? <span className="mbot-hub-task__elapsed">{tokenLabel}</span> : null}
      {elapsed ? <span className="mbot-hub-task__elapsed">{elapsed}</span> : null}
    </span>
  );
}

function ManagedTaskStopButton({ runId, title }: { runId: string; title: string }) {
  const { t } = useTranslation('workspace');
  const [stopping, setStopping] = useState(false);
  const handleAbort = (): void => {
    if (stopping) return;
    setStopping(true);
    void daemonStore.abortManagedHarness(runId).finally(() => setStopping(false));
  };
  return (
    <button
      type="button"
      className="mbot-hub-task__stop-btn"
      data-testid={`hub-managed-stop-${runId}`}
      disabled={stopping}
      title={t('tasks.stopManagedTitle')}
      aria-label={t('tasks.stopManagedAria', { title })}
      onClick={handleAbort}
    >
      <Square size={10} aria-hidden="true" />
      <span>{stopping ? t('subagent.stopping') : t('subagent.stop')}</span>
    </button>
  );
}

function SubagentLiveActionSubtitle({
  status,
  liveAction,
}: {
  status: BackgroundTaskItem['status'];
  liveAction?: string;
}) {
  if (status !== 'running' || !liveAction) return null;
  return (
    <span
      key={liveAction}
      className="mbot-hub-task__elapsed mbot-live-title-shift"
      style={{ color: 'var(--accent-thinking)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
      title={liveAction}
      data-testid="hub-task-live-action"
    >
      {liveAction}
    </span>
  );
}

function getTaskToolCallId(item: BackgroundTaskItem): string {
  const pathIds = item.subagentPaneEntry?.pathToolCallIds;
  return (pathIds && pathIds.length > 0 ? pathIds[pathIds.length - 1] : undefined) ?? item.subagentPaneEntry?.rootToolCallId ?? item.id;
}

async function forceStopTaskScope(item: BackgroundTaskItem, conversationId?: string | null): Promise<void> {
  if (item.managedRunId) {
    await daemonStore.abortManagedHarness(item.managedRunId);
    return;
  }
  const activeByScope = daemonStore.getState().activeTurnsByScope;
  const sessionIds = new Set<string>();
  for (const [scopeKey, byPartner] of Object.entries(activeByScope)) {
    if (conversationId && !scopeKey.startsWith(`${conversationId}::`)) continue;
    for (const turn of Object.values(byPartner)) {
      if (turn.daemonSessionId) sessionIds.add(turn.daemonSessionId);
    }
  }
  await Promise.all([...sessionIds].map((id) => daemonStore.abortSession(id)));
}

function SubagentTaskRow({
  item, elapsed, isOpenInColumns, bgTasks, conversationId,
}: {
  item: BackgroundTaskItem; elapsed: string; isOpenInColumns: boolean;
  bgTasks?: readonly ActiveBgTaskDiagnostic[]; conversationId?: string | null;
}) {
  const { t } = useTranslation('workspace');
  const entry = item.subagentPaneEntry;
  const stopRunId = item.brokerManaged && item.status === 'running' ? item.managedRunId : undefined;
  const attentionTask = pickAttentionBgTask(bgTasks);
  return (
    <div className={attentionTask ? 'mbot-hub-task__card' : undefined}>
      <div
        className={`mbot-hub-task__row-shell${isOpenInColumns ? ' mbot-hub-task__row-shell--active' : ''}`}
        data-testid={item.managedRunId ? `hub-managed-task-${item.managedRunId}` : undefined}
      >
        <button
          type="button" className="mbot-hub-task__row" data-testid="hub-subagent-task-row"
          disabled={!entry}
          onClick={(e) => { if (entry) openSubagentRespectingSplit(entry.conversationId, entry, e); }}
        >
          <span className="mbot-hub-task__lead"><TaskKindIcon kind="subagent" /></span>
          <span className="mbot-hub-task__body">
            <span className="mbot-hub-task__title-line">
              <TaskStatusIndicator status={item.status} />
              <span className="mbot-hub-task__title" title={item.title}>{item.title}</span>
            </span>
            <SubagentLiveActionSubtitle status={item.status} liveAction={item.liveAction} />
            <TaskMetaLine item={item} elapsed={elapsed} />
          </span>
          <span className="mbot-hub-task__cta">
            <span>{isOpenInColumns ? t('tasks.ctaExpanded') : t('tasks.ctaColumn')}</span>
            <ArrowRight size={11} aria-hidden="true" />
          </span>
        </button>
        {entry ? (
          <SubagentFullPageIconButton
            testId="hub-subagent-fullpage-btn"
            label={t('tasks.openFullPageAria')}
            onOpenFullPage={() => openSubagentFullPage(entry.conversationId, entry)}
          />
        ) : null}
        {stopRunId ? <ManagedTaskStopButton runId={stopRunId} title={item.title} /> : null}
      </div>
      {attentionTask ? <BgTaskStallBadge tasks={bgTasks} onForceStop={() => forceStopTaskScope(item, conversationId)} /> : null}
    </div>
  );
}

function CommandAccordionDetails({ item }: { item: BackgroundTaskItem }) {
  const { t } = useTranslation('workspace');
  const [copied, setCopied] = useState(false);
  const copyCommand = (): void => {
    const text = item.command || item.title;
    if (!text) return;
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <div className="mbot-hub-task__accordion" data-testid="hub-command-accordion">
      <div className="mbot-hub-task__cmd-bar">
        <code className="mbot-hub-task__cmd-text">$ {item.command || item.title}</code>
        <div className="mbot-hub-task__cmd-actions">
          <Badge tone={statusTone(item.status)} size="xs">{statusLabel(item.status)}</Badge>
          <button type="button" className="mbot-hub-copy-btn" aria-label={t('tasks.copyCommandAria')} onClick={copyCommand}>
            {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
          </button>
        </div>
      </div>
      <pre className="mbot-hub-task__output">{item.outputText || t('tasks.noCommandOutput')}</pre>
    </div>
  );
}

function CommandTaskRow({ item, elapsed, conversationId }: { item: BackgroundTaskItem; elapsed: string; conversationId?: string | null }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="mbot-hub-task__card">
      <button
        type="button"
        className="mbot-hub-task__row"
        data-testid="hub-command-task-row"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="mbot-hub-task__lead">
          <TaskKindIcon kind="command" />
        </span>
        <span className="mbot-hub-task__body">
          <span className="mbot-hub-task__title-line">
            <TaskStatusIndicator status={item.status} />
            <span className="mbot-hub-task__title" title={item.command || item.title}>{item.title}</span>
          </span>
          <TaskMetaLine item={item} elapsed={elapsed} />
        </span>
        <span className="mbot-hub-task__chevron">
          {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        </span>
      </button>
      <BgTaskStallBadge tasks={item.activeBgTasks} onForceStop={() => forceStopTaskScope(item, conversationId)} />
      {expanded ? <CommandAccordionDetails item={item} /> : null}
    </div>
  );
}

function HandoffTaskRow({ item, elapsed }: { item: BackgroundTaskItem; elapsed: string }) {
  const { t } = useTranslation('workspace');
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="mbot-hub-task__card">
      <button
        type="button"
        className="mbot-hub-task__row"
        data-testid="hub-handoff-task-row"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="mbot-hub-task__lead">
          <TaskKindIcon kind="handoff" />
        </span>
        <span className="mbot-hub-task__body">
          <span className="mbot-hub-task__title-line">
            <TaskStatusIndicator status={item.status} />
            <span className="mbot-hub-task__title" title={item.title}>{item.title}</span>
          </span>
          <TaskMetaLine item={item} elapsed={elapsed} />
        </span>
        <span className="mbot-hub-task__chevron">
          {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        </span>
      </button>
      {expanded ? (
        <div className="mbot-hub-task__accordion">
          <div className="mbot-hub-task__handoff-head">
            <Badge tone={statusTone(item.status)} size="xs">{statusLabel(item.status)}</Badge>
            {item.role ? <span className="mbot-hub-task__handoff-role">{t('tasks.handoffTargetPartner', { partner: item.role })}</span> : null}
          </div>
          {item.description ? <p className="mbot-hub-task__handoff-text">{item.description}</p> : null}
          {item.outputText ? <pre className="mbot-hub-task__output">{item.outputText}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}

function TaskItemRow({
  item,
  nowMs,
  openSubagentPanes,
  splitState,
  resolvedStatuses,
  conversationId,
}: {
  item: BackgroundTaskItem;
  nowMs: number;
  openSubagentPanes: readonly SubagentPaneEntry[];
  splitState: SplitPaneState;
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
  conversationId?: string | null;
}) {
  const elapsed = formatTaskElapsed(item, nowMs);
  if (item.kind === 'subagent') {
    const entry = item.subagentPaneEntry;
    const isOpen = Boolean(
      entry &&
        (openSubagentPanes.some(
          (p) =>
            p.paneId === entry.paneId ||
            (Boolean(entry.managedRunId) && p.managedRunId === entry.managedRunId),
        ) ||
          isSubagentOpenInRightSplit(splitState, entry.conversationId, entry.managedRunId ?? entry.rootToolCallId)),
    );
    const bgTasks = item.activeBgTasks ?? resolvedStatuses.get(getTaskToolCallId(item))?.activeBgTasks;
    return <SubagentTaskRow item={item} elapsed={elapsed} isOpenInColumns={isOpen} bgTasks={bgTasks} conversationId={conversationId} />;
  }
  if (item.kind === 'command') {
    return <CommandTaskRow item={item} elapsed={elapsed} conversationId={conversationId} />;
  }
  return <HandoffTaskRow item={item} elapsed={elapsed} />;
}

function FinishedTasksGroup({
  items,
  expanded,
  nowMs,
  openSubagentPanes,
  splitState,
  resolvedStatuses,
  conversationId,
  onToggle,
}: {
  items: readonly BackgroundTaskItem[];
  expanded: boolean;
  nowMs: number;
  openSubagentPanes: readonly SubagentPaneEntry[];
  splitState: SplitPaneState;
  resolvedStatuses: ReadonlyMap<string, ResolvedSubagentStatusEntry>;
  conversationId?: string | null;
  onToggle: () => void;
}) {
  const { t } = useTranslation('workspace');
  if (items.length === 0) return null;
  return (
    <div className="mbot-hub-tasks__group">
      <div className="mbot-hub-tasks__group-head">
        <span className="mbot-hub-tasks__group-label">{t('tasks.finishedGroup', { count: items.length })}</span>
        <button type="button" className="mbot-hub-see-all-btn" onClick={onToggle}>
          {expanded ? t('subagent.collapse') : t('tasks.seeAll', { count: items.length })}
        </button>
      </div>
      {expanded ? (
        <div className="mbot-hub-tasks__list">
          {items.map((item) => (
            <TaskItemRow
              key={item.id} item={item} nowMs={nowMs} openSubagentPanes={openSubagentPanes}
              splitState={splitState} resolvedStatuses={resolvedStatuses} conversationId={conversationId}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function BackgroundTasksSection({
  summary, searchQuery, openSubagentPanes, conversationId, active,
}: BackgroundTasksSectionProps) {
  const { t } = useTranslation('workspace');
  const [userExpandedFinished, setUserExpandedFinished] = useState<boolean | null>(null);
  const hubTasksActive = useSyncExternalStore(subscribeWorkspaceHubStore, selectTasksTabActive, selectTasksTabActive);
  const nowMs = useLiveTicker((active ?? hubTasksActive) && summary.running.length > 0);
  const resolvedStatuses = useResolvedSubagentStatuses();
  const splitState = useSplitPaneState();
  const hasSearch = searchQuery.trim().length > 0;
  const finishedExpanded = hasSearch ? true : (userExpandedFinished ?? summary.running.length === 0);

  return (
    <section className="mbot-hub-section" aria-label={t('tasks.sectionAria')}>
      <header className="mbot-hub-section__header">
        <span className="mbot-hub-section__title"><Layers size={13} aria-hidden="true" /><span>Background Tasks · {summary.totalCount}</span></span>
        {summary.runningCount > 0 ? (
          <Badge tone="thinking" size="xs"><span className="mbot-hub-dot mbot-hub-dot--pulse" aria-hidden="true" /><span>{t('tasks.runningCountBadge', { count: summary.runningCount })}</span></Badge>
        ) : null}
      </header>
      {summary.totalCount === 0 ? <div className="mbot-hub-empty">{hasSearch ? t('tasks.emptyMatched') : t('tasks.emptyNone')}</div> : null}
      {summary.running.length > 0 ? (
        <div className="mbot-hub-tasks__group">
          <div className="mbot-hub-tasks__group-head"><span className="mbot-hub-tasks__group-label">{t('tasks.runningGroup', { count: summary.running.length })}</span></div>
          <div className="mbot-hub-tasks__list">
            {summary.running.map((item) => (
              <TaskItemRow
                key={item.id} item={item} nowMs={nowMs} openSubagentPanes={openSubagentPanes}
                splitState={splitState} resolvedStatuses={resolvedStatuses} conversationId={conversationId}
              />
            ))}
          </div>
        </div>
      ) : null}
      <FinishedTasksGroup
        items={summary.finished} expanded={finishedExpanded} nowMs={nowMs}
        openSubagentPanes={openSubagentPanes} splitState={splitState} resolvedStatuses={resolvedStatuses}
        conversationId={conversationId} onToggle={() => setUserExpandedFinished(!finishedExpanded)}
      />
    </section>
  );
}
