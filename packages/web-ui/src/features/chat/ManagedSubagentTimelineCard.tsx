/**
 * Purpose: Inline timeline card rendering MCP/Broker-managed subagent runs (AGY & Claude Code) with live progress, status, stop control, and one-click Column 3 pane launch.
 * Context: Surfaces background managed_harness_runs directly inside ScopeMessageStream so spawned subagents are visible while running and after completion.
 * Exports/Usage: Export ManagedSubagentTimelineCard and ManagedSubagentTimelineCardProps from './ManagedSubagentTimelineCard.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./trajectoryModel.ts, ./subagentAnchor.css.
 */
import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ArrowRight, CheckCircle2, Square } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import { isSubagentOpenInRightSplit } from '../../store/splitPaneModel.ts';
import { useSplitPaneState } from '../../store/splitPaneStore.ts';
import { isSubagentRouteVisible } from '../../store/subagentRouteModel.ts';
import { useSubagentRouteStore } from '../../store/subagentRouteStore.ts';
import type { ManagedHarnessRunRecord, ManagedHarnessRunStatus } from '../../types/index.ts';
import { SubagentFullPageIconButton } from '../split-pane/SplitPaneHeader.tsx';
import { openManagedSubagentFullPage, openManagedSubagentRespectingSplit } from '../split-pane/subagentOpenAction.ts';
import { extractLatestFocusText } from './stepChecklistModel.ts';
import { describeStepCall, formatDurationMs } from './trajectoryModel.ts';
import './subagentAnchor.css';

export interface ManagedSubagentAnchorCardProps {
  readonly run: ManagedHarnessRunRecord;
}

function isRunActive(status: ManagedHarnessRunStatus): boolean {
  return status === 'running';
}

function harnessShortLabel(harness: string): string {
  if (harness === 'claude-code') return 'CC';
  if (harness === 'agy') return 'AGY';
  return harness.toUpperCase();
}

function resolveStatusTone(status: ManagedHarnessRunStatus): 'thinking' | 'ok' | 'danger' | 'neutral' {
  if (status === 'running') return 'thinking';
  if (status === 'completed') return 'ok';
  return 'danger';
}

type ManagedStatusKey =
  | 'trajectory.statusRunning'
  | 'trajectory.statusCompleted'
  | 'trajectory.statusAborted'
  | 'trajectory.statusFailed';

function resolveStatusKey(status: ManagedHarnessRunStatus): ManagedStatusKey {
  if (status === 'running') return 'trajectory.statusRunning';
  if (status === 'completed') return 'trajectory.statusCompleted';
  if (status === 'aborted') return 'trajectory.statusAborted';
  return 'trajectory.statusFailed';
}

function renderStatusIcon(status: ManagedHarnessRunStatus): ReactNode {
  if (isRunActive(status)) return <span className="mbot-pulse-dot" aria-hidden="true" />;
  if (status === 'completed') {
    return (
      <span className="mbot-subagent-anchor__lead-icon mbot-subagent-anchor__lead-icon--ok" aria-hidden="true">
        <CheckCircle2 size={13} />
      </span>
    );
  }
  return (
    <span className="mbot-subagent-anchor__lead-icon mbot-subagent-anchor__lead-icon--failed" aria-hidden="true">
      <AlertCircle size={13} />
    </span>
  );
}

function lastNonEmptyLine(raw?: string | null): string {
  if (!raw) return '';
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] ?? '';
  return last.length <= 140 ? last : `${last.slice(0, 139)}…`;
}

function resolveActiveRunSubtitle(run: ManagedHarnessRunRecord): string {
  const runningCall = [...run.toolCalls].reverse().find((c) => c.status === 'running' || c.status === 'pending');
  const focus = extractLatestFocusText(run.toolCalls);
  const textTail = lastNonEmptyLine(run.textBuffer);
  const targetCall = runningCall ?? (focus || textTail ? undefined : run.toolCalls[run.toolCalls.length - 1]);
  if (targetCall) {
    const detail = describeStepCall(targetCall);
    return detail.semanticSummary || detail.label;
  }
  return focus || textTail || '';
}

function resolveRunSubtitle(run: ManagedHarnessRunRecord): string {
  if (run.status === 'failed' && run.errorMessage) return lastNonEmptyLine(run.errorMessage);
  if (isRunActive(run.status)) return resolveActiveRunSubtitle(run);
  return lastNonEmptyLine(run.finalOutput || run.textBuffer);
}

function useLiveRunDurationLabel(run: ManagedHarnessRunRecord): string {
  const active = isRunActive(run.status);
  const [nowMs, setNowMs] = useState<number>(() => Date.parse(run.updatedAt) || Date.parse(run.startedAt) || 0);
  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, [active, run.runId]);

  if (typeof run.durationMs === 'number' && Number.isFinite(run.durationMs) && run.durationMs >= 0) {
    return formatDurationMs(run.durationMs);
  }
  const startMs = Date.parse(run.startedAt);
  if (!Number.isFinite(startMs)) return '';
  const endMs = active ? Math.max(nowMs, Date.parse(run.updatedAt) || startMs) : (Date.parse(run.completedAt || run.updatedAt) || startMs);
  return endMs > startMs ? formatDurationMs(endMs - startMs) : '';
}

function ManagedCardBadges({ run, durationLabel }: { run: ManagedHarnessRunRecord; durationLabel: string }) {
  const { t } = useTranslation('chat');
  const roleLabel = run.role || run.harness;
  const modelLabel = run.resolvedModel || run.requestedModel || '';
  return (
    <span className="mbot-subagent-anchor__left">
      {renderStatusIcon(run.status)}
      <Badge tone="info" size="xs">{roleLabel}</Badge>
      <Badge tone="neutral" size="xs">{harnessShortLabel(run.harness)}</Badge>
      <Badge tone="neutral" size="xs">{t('trajectory.managedBadge')}</Badge>
      {modelLabel ? <Badge tone="outline" size="xs" mono>{modelLabel}</Badge> : null}
      {run.toolCalls.length > 0 ? <Badge tone="neutral" size="xs">{t('trajectory.subagentToolSteps', { count: run.toolCalls.length })}</Badge> : null}
      {durationLabel ? <span className="mbot-step-row__duration">{durationLabel}</span> : null}
    </span>
  );
}

function ManagedCardStopButton({ runId }: { runId: string }) {
  const { t } = useTranslation('chat');
  const [stopping, setStopping] = useState(false);
  const handleStop = async (event: MouseEvent<HTMLButtonElement>): Promise<void> => {
    event.stopPropagation();
    if (stopping) return;
    setStopping(true);
    try { await daemonStore.abortManagedHarness(runId); }
    finally { setStopping(false); }
  };
  return (
    <button
      type="button"
      className="mbot-managed-anchor__stop"
      disabled={stopping}
      data-testid="managed-subagent-stop-btn"
      onClick={(e) => void handleStop(e)}
    >
      <Square size={10} aria-hidden="true" />
      <span>{stopping ? t('trajectory.stoppingManagedRun') : t('trajectory.stopManagedRun')}</span>
    </button>
  );
}

function useManagedAnchorSelected(run: ManagedHarnessRunRecord): boolean {
  const openSubagentPanes = useDaemonStore((s) => s.openSubagentPanes);
  const routeState = useSubagentRouteStore();
  const splitState = useSplitPaneState();
  if (isSubagentOpenInRightSplit(splitState, run.parentConversationId, run.runId)) return true;
  const firstPane = openSubagentPanes[0] ?? null;
  return Boolean(
    firstPane?.managedRunId === run.runId &&
      isSubagentRouteVisible(openSubagentPanes, routeState, run.parentConversationId),
  );
}

export function ManagedSubagentAnchorCard({ run }: ManagedSubagentAnchorCardProps) {
  const { t } = useTranslation('chat');
  const isSelected = useManagedAnchorSelected(run);
  const active = isRunActive(run.status);
  const durationLabel = useLiveRunDurationLabel(run);
  const titleText = run.title?.trim() || run.role || run.runId;
  const subtitle = resolveRunSubtitle(run);

  return (
    <div
      className={`mbot-subagent-anchor${isSelected ? ' mbot-subagent-anchor--selected' : ''}${active ? ' mbot-subagent-anchor--running' : ''}`}
      data-testid="managed-subagent-anchor-card"
      data-managed-run-id={run.runId}
      data-managed-status={run.status}
    >
      <div className="mbot-subagent-anchor__row">
        <button
          type="button"
          className="mbot-subagent-anchor__btn"
          aria-pressed={isSelected}
          data-testid="managed-subagent-open-btn"
          onClick={(e) => openManagedSubagentRespectingSplit(run, e)}
        >
          <div className="mbot-subagent-anchor__head">
            <ManagedCardBadges run={run} durationLabel={durationLabel} />
            <span className="mbot-subagent-anchor__right">
              <Badge tone={resolveStatusTone(run.status)} size="xs">{t(resolveStatusKey(run.status))}</Badge>
              <span className="mbot-subagent-anchor__cta">
                <span>{isSelected ? t('trajectory.subagentSelected') : t('trajectory.subagentEnter')}</span>
                <ArrowRight size={11} aria-hidden="true" />
              </span>
            </span>
          </div>
          <div className="mbot-managed-anchor__title" title={titleText}>{titleText}</div>
          {subtitle ? <div className="mbot-subagent-anchor__preview" title={subtitle}>{subtitle}</div> : null}
        </button>
        <SubagentFullPageIconButton
          testId="managed-subagent-fullpage-btn"
          label={t('trajectory.openSubagentFullPage')}
          onOpenFullPage={() => openManagedSubagentFullPage(run)}
        />
        {active ? <ManagedCardStopButton runId={run.runId} /> : null}
      </div>
    </div>
  );
}
