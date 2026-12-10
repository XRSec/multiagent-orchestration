/**
 * Purpose: Frameless historical micro-trajectory block achieving 1:1 visual parity with live PartnerTurnTrajectory.
 * Context: Uses a single-layer ExecutionChainFold with ThinkingFold nested inside, or standalone ThinkingFold when zero calls exist.
 * Exports/Usage: Export HistoricalTrajectoryBlock, MessageTrajectory, ProcessSummaryBar, formatProcessSummaryLine, and prop interfaces.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./ThinkingFold.tsx, ./trajectoryFold.tsx, ./trajectoryModel.ts.
 */
import { useMemo, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Badge } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import type { HistoricalTrajectoryData, MessageTrajectoryMeta, MessageTrajectoryRef } from '../../types/index.ts';
import { formatProcessSummaryLine } from '../sidebar/sidebarSelectors.ts';
import { ThinkingFold } from './ThinkingFold.tsx';
import { ExecutionChainFold, FlatTrajectoryGroups } from './trajectoryFold.tsx';
import {
  buildTrajectoryGroups,
  formatTrajectoryUnavailableReason,
  formatWorkedSummaryLabel,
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
  return (
    <div className="mbot-process-summary-bar" data-testid="process-summary-bar">
      <span className="mbot-process-summary-bar__text">{summary}</span>
      <button type="button" className="mbot-process-summary-bar__btn" onClick={onInspect}>
        <span>看过程</span>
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
}) {
  const { effective, groups, lazyLoading, lazyNotice, durationMs, partnerName, conversationId, threadId, messageId } = props;
  const thinkingText = effective?.thinking ?? '';
  const hasThinking = thinkingText.trim().length > 0;
  const modelLabel = effective?.model ?? undefined;

  return (
    <>
      {lazyLoading ? <div className="mbot-process-drawer__status">正在加载轨迹...</div> : null}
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
        messageId={messageId} startedAt={effective?.startedAt} updatedAt={effective?.completedAt} durationMs={durationMs}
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
    .catch(() => setLazyNotice('加载工具轨迹失败'))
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

export function HistoricalTrajectoryBlock({
  trajectory,
  partnerName,
  conversationId,
  threadId = null,
  messageId,
  trajectoryRef,
}: HistoricalTrajectoryBlockProps) {
  const [lazyTraj, setLazyTraj] = useState<HistoricalTrajectoryData | MessageTrajectoryMeta | null>(null);
  const [lazyLoading, setLazyLoading] = useState(false);
  const [lazyNotice, setLazyNotice] = useState<string | null>(null);
  const effective = lazyTraj ?? trajectory;
  const allCalls = effective?.toolCalls ?? [];
  const groups = useMemo(() => buildTrajectoryGroups(allCalls), [allCalls]);
  const hasInline = hasTrajectoryContent(effective);
  if (!hasInline && !trajectoryRef) return null;

  const durationMs = effective ? resolveTrajectoryDurationMs(effective) : undefined;
  const hasThinking = Boolean(effective?.thinking?.trim());
  if (allCalls.length === 0 && hasThinking && !lazyLoading && !lazyNotice) {
    return <StandaloneThinkingBlock effective={effective} durationMs={durationMs} />;
  }

  const handleFirstExpand = () => {
    if (!hasInline && !lazyTraj && !lazyLoading && messageId && trajectoryRef) {
      loadLazyTrajectory(messageId, setLazyLoading, setLazyTraj, setLazyNotice);
    }
  };
  const fallbackLabel = formatWorkedSummaryLabel(durationMs, effective?.startedAt, effective?.completedAt);
  const summary = summarizeExecutionChain(allCalls, { fallbackLabel });

  return (
    <div className="mbot-trajectory" data-testid="message-trajectory">
      <ExecutionChainFold summary={summary} testId="historical-execution-chain" triggerTestId="worked-for-collapsible" onFirstExpand={handleFirstExpand}>
        <HistoricalFoldBody
          effective={effective} groups={groups} lazyLoading={lazyLoading} lazyNotice={lazyNotice} durationMs={durationMs}
          partnerName={partnerName} conversationId={conversationId} threadId={threadId} messageId={messageId}
        />
      </ExecutionChainFold>
    </div>
  );
}

export function MessageTrajectory({ trajectory, partnerName, conversationId, threadId = null }: MessageTrajectoryProps) {
  return <HistoricalTrajectoryBlock trajectory={trajectory} partnerName={partnerName} conversationId={conversationId} threadId={threadId} />;
}
