/**
 * Purpose: Frameless historical micro-trajectory block achieving 1:1 visual parity with live PartnerTurnTrajectory.
 * Context: Uses a single-layer ExecutionChainFold with ThinkingFold nested inside, or standalone ThinkingFold when zero calls exist.
 * Exports/Usage: Export HistoricalTrajectoryBlock, MessageTrajectory, ProcessSummaryBar, formatProcessSummaryLine, and prop interfaces.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./ThinkingFold.tsx, ./trajectoryFold.tsx, ./trajectoryModel.ts.
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { HistoricalTrajectoryData, MessageTrajectoryMeta, MessageTrajectoryRef } from '../../types/index.ts';
import { formatProcessSummaryLine } from '../sidebar/sidebarSelectors.ts';
import { ThinkingFold } from './ThinkingFold.tsx';
import { ExecutionChainFold, FlatTrajectoryGroups } from './trajectoryFold.tsx';
import {
  buildTrajectoryGroups,
  describeStepCall,
  extractVisibleSubagentCalls,
  formatDurationMs,
  formatTrajectoryUnavailableReason,
  hasTrajectoryContent,
  parseMessageTrajectoryMeta,
  resolveTrajectoryDurationMs,
  summarizeExecutionChain,
} from './trajectoryModel.ts';
import './trajectory.css';
import './processDrawer.css';

export { formatProcessSummaryLine };

export interface HistoricalTrajectoryBlockProps {
  trajectory: HistoricalTrajectoryData | MessageTrajectoryMeta | null;
  partnerName?: string;
  conversationId?: string;
  threadId?: string | null;
  messageId?: string;
  trajectoryRef?: MessageTrajectoryRef | null;
  embedded?: boolean;
  defaultExpandActionGroups?: boolean;
}

export interface MessageTrajectoryProps {
  trajectory: HistoricalTrajectoryData | MessageTrajectoryMeta;
  fallbackTimestamp?: string;
  partnerName?: string;
  conversationId?: string;
  threadId?: string | null;
}

export function ProcessSummaryBar({
  summary,
  onInspect,
}: {
  summary: string;
  onInspect: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="mbot-process-summary-bar" data-testid="process-summary-bar">
      <span className="mbot-process-summary-bar__text">{summary}</span>
      <button type="button" className="mbot-process-summary-bar__btn" onClick={onInspect}>
        <span>{t('message.inspectProcess')}</span>
        <ArrowUpRight size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

function HistoricalFoldBody(props: {
  effective: HistoricalTrajectoryData | MessageTrajectoryMeta | null;
  groups: ReturnType<typeof buildTrajectoryGroups>;
  lazyLoading: boolean;
  lazyNotice: string | null;
  durationMs: number | undefined;
  partnerName?: string;
  conversationId?: string;
  threadId: string | null;
  messageId?: string;
  grouped?: boolean;
  defaultExpandActionGroups?: boolean;
}) {
  const { t } = useTranslation('chat');
  const {
    effective, groups, lazyLoading, lazyNotice, durationMs, partnerName, conversationId,
    threadId, messageId, grouped, defaultExpandActionGroups,
  } = props;
  const thinkingText = effective?.thinking ?? '';
  const hasThinking = thinkingText.trim().length > 0;
  const modelLabel = effective?.model ?? undefined;

  return (
    <>
      {lazyLoading ? <div className="mbot-process-drawer__status">{t('trajectory.loadingLazy')}</div> : null}
      {lazyNotice ? <div className="mbot-process-drawer__status">{lazyNotice}</div> : null}
      {!hasThinking && modelLabel ? (
        <div className="mbot-trajectory__meta-pills"><Badge tone="neutral" size="xs" mono>{modelLabel}</Badge></div>
      ) : null}
      <ThinkingFold
        thinkingBuffer={thinkingText} isStreamingThinking={false} startedAt={effective?.startedAt}
        updatedAt={effective?.completedAt} durationMs={durationMs} model={modelLabel}
      />
      <FlatTrajectoryGroups
        groups={groups} partnerName={partnerName} conversationId={conversationId} threadId={threadId}
        messageId={messageId} startedAt={effective?.startedAt} updatedAt={effective?.completedAt}
        durationMs={durationMs} grouped={grouped} defaultExpandActionGroups={defaultExpandActionGroups}
      />
    </>
  );
}

function loadLazyTrajectory(
  messageId: string,
  setLazyLoading: (v: boolean) => void,
  setLazyTraj: (v: HistoricalTrajectoryData | MessageTrajectoryMeta | null) => void,
  setLazyNotice: (v: string | null) => void,
): void {
  setLazyLoading(true);
  void daemonStore.fetchMessageTrajectory(messageId)
    .then((res) => {
      const parsed = res.trajectory ? parseMessageTrajectoryMeta({ trajectory: res.trajectory }) ?? res.trajectory : null;
      if (parsed && hasTrajectoryContent(parsed)) setLazyTraj(parsed);
      else if (!res.available) setLazyNotice(formatTrajectoryUnavailableReason(res.reason));
    })
    .catch(() => setLazyNotice(i18n.t('chat:trajectory.loadLazyFailed')))
    .finally(() => setLazyLoading(false));
}

function StandaloneThinkingBlock({
  effective,
  durationMs,
}: {
  effective: HistoricalTrajectoryData | MessageTrajectoryMeta | null;
  durationMs: number | undefined;
}) {
  return (
    <div className="mbot-trajectory" data-testid="message-trajectory">
      <ThinkingFold
        thinkingBuffer={effective?.thinking ?? ''} isStreamingThinking={false}
        startedAt={effective?.startedAt} updatedAt={effective?.completedAt}
        durationMs={durationMs} model={effective?.model ?? undefined}
      />
    </div>
  );
}

function useLazyHistoricalTrajectory(
  trajectory: HistoricalTrajectoryData | MessageTrajectoryMeta | null,
  messageId: string | undefined,
  trajectoryRef: MessageTrajectoryRef | null | undefined,
  autoLoad: boolean,
) {
  const [lazyTraj, setLazyTraj] = useState<HistoricalTrajectoryData | MessageTrajectoryMeta | null>(null);
  const [lazyLoading, setLazyLoading] = useState(false);
  const [lazyNotice, setLazyNotice] = useState<string | null>(null);
  const effective = lazyTraj ?? trajectory;
  const hasInline = hasTrajectoryContent(effective);
  const canFetch = !hasInline && !lazyTraj && !lazyLoading && Boolean(messageId) && Boolean(trajectoryRef);
  const triggerLoad = () => {
    if (canFetch && messageId) loadLazyTrajectory(messageId, setLazyLoading, setLazyTraj, setLazyNotice);
  };
  useEffect(() => {
    if (autoLoad) triggerLoad();
  }, [autoLoad, canFetch, messageId]);
  return { effective, hasInline, lazyLoading, lazyNotice, triggerLoad };
}

function buildLocalizedChainLabel(
  calls: readonly NonNullable<HistoricalTrajectoryData['toolCalls']>[number][],
  durationMs: number | undefined,
): string {
  let filesRead = 0; let editedFiles = 0; let commandsRun = 0; let failed = 0;
  for (const c of calls) {
    if (c.status === 'failed') failed += 1;
    const cat = describeStepCall(c).category;
    if (cat === 'read') filesRead += 1;
    else if (cat === 'edit') editedFiles += 1;
    else if (cat === 'command') commandsRun += 1;
  }
  const subagents = extractVisibleSubagentCalls(calls).length;
  const parts: string[] = [];
  if (filesRead > 0) parts.push(i18n.t('chat:liveTurn.filesRead', { count: filesRead }));
  if (editedFiles > 0) parts.push(i18n.t('chat:liveTurn.editedFiles', { count: editedFiles }));
  if (commandsRun > 0) parts.push(i18n.t('chat:liveTurn.commandsRun', { count: commandsRun }));
  if (subagents > 0) parts.push(i18n.t('chat:liveTurn.subagents', { count: subagents }));
  if (failed > 0) parts.push(i18n.t('chat:liveTurn.failed', { count: failed }));
  if (parts.length === 0) parts.push(i18n.t('chat:liveTurn.toolSteps', { count: calls.length }));
  if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) parts.push(formatDurationMs(durationMs));
  return parts.join(' · ');
}

export function HistoricalTrajectoryBlock({
  trajectory, partnerName, conversationId, threadId = null, messageId, trajectoryRef, embedded = false, defaultExpandActionGroups = false,
}: HistoricalTrajectoryBlockProps) {
  const { effective, hasInline, lazyLoading, lazyNotice, triggerLoad } = useLazyHistoricalTrajectory(
    trajectory, messageId, trajectoryRef, embedded,
  );
  const allCalls = effective?.toolCalls ?? [];
  const groups = useMemo(() => buildTrajectoryGroups(allCalls), [allCalls]);
  if (!hasInline && !trajectoryRef) return null;

  const durationMs = effective ? resolveTrajectoryDurationMs(effective) : undefined;
  const hasThinking = Boolean(effective?.thinking?.trim());
  if (allCalls.length === 0 && hasThinking && !lazyLoading && !lazyNotice) {
    return <StandaloneThinkingBlock effective={effective} durationMs={durationMs} />;
  }
  const foldProps = {
    effective, groups, lazyLoading, lazyNotice, durationMs, partnerName, conversationId,
    threadId, messageId, grouped: embedded, defaultExpandActionGroups,
  };
  if (embedded) {
    return (
      <div className="mbot-trajectory mbot-trajectory--embedded" data-testid="message-trajectory">
        <HistoricalFoldBody {...foldProps} />
      </div>
    );
  }
  const durLabel = durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0 ? formatDurationMs(durationMs) : '';
  const fallbackLabel = durLabel
    ? i18n.t('chat:trajectory.settledProcessWithDuration', { duration: durLabel })
    : i18n.t('chat:trajectory.settledProcess');
  const rawSummary = summarizeExecutionChain(allCalls, { fallbackLabel });
  const summary = allCalls.length > 0 && !rawSummary.hasActive && !i18n.language?.startsWith('en')
    ? { ...rawSummary, label: buildLocalizedChainLabel(allCalls, durationMs) }
    : rawSummary;
  return (
    <div className="mbot-trajectory" data-testid="message-trajectory">
      <ExecutionChainFold summary={summary} testId="historical-execution-chain" triggerTestId="worked-for-collapsible" onFirstExpand={triggerLoad}>
        <HistoricalFoldBody {...foldProps} />
      </ExecutionChainFold>
    </div>
  );
}

export function MessageTrajectory({ trajectory, partnerName, conversationId, threadId = null }: MessageTrajectoryProps) {
  return <HistoricalTrajectoryBlock trajectory={trajectory} partnerName={partnerName} conversationId={conversationId} threadId={threadId} />;
}
