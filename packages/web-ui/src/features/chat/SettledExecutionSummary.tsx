/**
 * Purpose: Collapsed single-line execution summary bar and inline drawer-launcher for settled partner messages.
 * Context: Collapses intermediate progress prose, thinking, and tool chains into a single toggleable line above the clean final prose card.
 * Exports/Usage: Export partitionSettledSegments, SettledExecutionSummary, and prop/result types from './SettledExecutionSummary.tsx'.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./InterleavedTurnSegments.tsx, ./MessageTrajectory.tsx, ./trajectoryModel.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import type {
  ChatMessageRecord,
  HistoricalTrajectoryData,
  MessageTrajectoryRef,
  NormalizedToolCall,
  TurnTrajectorySegment,
} from '../../types/index.ts';
import { InterleavedTurnSegments } from './InterleavedTurnSegments.tsx';
import { formatProcessSummaryLine, HistoricalTrajectoryBlock } from './MessageTrajectory.tsx';
import {
  formatDurationMs,
  isSubagentToolCall,
  resolveTrajectoryDurationMs,
  summarizeExecutionChain,
} from './trajectoryModel.ts';
import './processDrawer.css';

export interface SettledSegmentPartition {
  processSegments: TurnTrajectorySegment[];
  finalProse: string;
}

function pickRefStr(rec: Record<string, unknown>, key: string): string | undefined {
  const val = rec[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

export function extractTrajectoryRef(meta?: Record<string, unknown>): MessageTrajectoryRef | null {
  const raw = meta?.trajectoryRef;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const harness = pickRefStr(rec, 'harness');
  const externalSessionId = pickRefStr(rec, 'externalSessionId');
  if (!harness || !externalSessionId) return null;
  return { harness, externalSessionId, ...optionalTrajectoryFields(rec) };
}

function optionalTrajectoryFields(rec: Record<string, unknown>) {
  const turnId = pickRefStr(rec, 'turnId');
  const cwd = pickRefStr(rec, 'cwd');
  const agyAccountId = pickRefStr(rec, 'agyAccountId');
  return {
    ...(turnId ? { turnId } : {}),
    ...(typeof rec.epochNo === 'number' ? { epochNo: rec.epochNo } : {}),
    ...(cwd ? { cwd } : {}),
    ...(agyAccountId ? { agyAccountId } : {}),
  };
}

export interface SettledExecutionSummaryProps {
  message: ChatMessageRecord;
  conversationId: string;
  threadId: string | null;
  senderLabel: string;
  trajectory: HistoricalTrajectoryData | null;
  trajectoryRef: MessageTrajectoryRef | null;
  processSegments: readonly TurnTrajectorySegment[];
  toolCallsById: Record<string, NormalizedToolCall>;
  compact?: boolean;
  defaultExpanded?: boolean;
  onInspect?: () => void;
}

function joinNonEmptyTrailingText(segments: readonly TurnTrajectorySegment[]): string {
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.kind !== 'text') continue;
    const trimmed = seg.text.trim();
    if (trimmed.length > 0 && trimmed !== 'NO_REPLY') parts.push(seg.text);
  }
  if (parts.length === 0) return '';
  return parts.length === 1 ? parts[0] : parts.map((p) => p.trim()).join('\n\n');
}

function findLastMeaningfulTextIndex(segments: readonly TurnTrajectorySegment[]): number {
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg.kind !== 'text') continue;
    const trimmed = seg.text.trim();
    if (trimmed.length > 0 && trimmed !== 'NO_REPLY') return i;
  }
  return -1;
}

function isRedundantTrailingToolsTail(
  segments: readonly TurnTrajectorySegment[],
  afterIndex: number,
): boolean {
  if (afterIndex < 0 || afterIndex >= segments.length - 1) return false;
  const seenCallIds = new Set<string>();
  for (let i = 0; i < afterIndex; i += 1) {
    const seg = segments[i];
    if (seg.kind === 'tools') {
      for (const id of seg.callIds) seenCallIds.add(id);
    }
  }
  for (let i = afterIndex + 1; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.kind !== 'tools' || seg.callIds.length === 0) return false;
    if (seg.callIds.some((id) => !seenCallIds.has(id))) return false;
  }
  return true;
}

export function partitionSettledSegments(
  segments: readonly TurnTrajectorySegment[],
  fallbackContent: string,
): SettledSegmentPartition {
  if (segments.length === 0) return { processSegments: [], finalProse: fallbackContent };
  const lastTextIdx = findLastMeaningfulTextIndex(segments);
  const effective = isRedundantTrailingToolsTail(segments, lastTextIdx)
    ? segments.slice(0, lastTextIdx + 1)
    : segments;
  let lastNonTextIdx = -1;
  for (let i = effective.length - 1; i >= 0; i -= 1) {
    if (effective[i].kind !== 'text') {
      lastNonTextIdx = i;
      break;
    }
  }
  const processSegments = lastNonTextIdx >= 0 ? effective.slice(0, lastNonTextIdx + 1) : [];
  const trailing = lastNonTextIdx >= 0 ? effective.slice(lastNonTextIdx + 1) : effective;
  const trailingProse = joinNonEmptyTrailingText(trailing);
  const progress = processSegments.map((s) => s.kind === 'text' ? s.text : '').join('');
  const fallback = progress && fallbackContent.startsWith(progress) ? fallbackContent.slice(progress.length) : fallbackContent;
  const prose = trailingProse.trim() ? trailingProse : fallback;
  return { processSegments, finalProse: prose.replace(/^\s*NO_REPLY(?![a-z0-9_])\s*/, '') };
}

function countProcessSubagents(calls: readonly NormalizedToolCall[]): number {
  let count = 0;
  for (const call of calls) {
    if (isSubagentToolCall(call)) count += 1;
  }
  return count;
}

function formatCallsLabel(calls: readonly NormalizedToolCall[], durLabel: string): string {
  const chain = summarizeExecutionChain(calls);
  const subagentCount = chain.subagentCount || countProcessSubagents(calls);
  const stepCount = chain.stepCount > 0 ? chain.stepCount : calls.length;
  const parts = [i18n.t('chat:trajectory.settledProcess'), i18n.t('chat:trajectory.settledSteps', { count: stepCount })];
  if (subagentCount > 0) parts.push(i18n.t('chat:trajectory.settledSubagents', { count: subagentCount }));
  if (durLabel) parts.push(durLabel);
  return parts.join(' · ');
}

function formatSegmentsOrThinkingLabel(
  trajectory: HistoricalTrajectoryData | null,
  processSegments: readonly TurnTrajectorySegment[],
  durLabel: string,
): string {
  const hasThinking = Boolean(trajectory?.thinking?.trim()) || processSegments.some((s) => s.kind === 'thinking');
  const parts = [
    i18n.t('chat:trajectory.settledProcess'),
    hasThinking ? i18n.t('chat:trajectory.settledThinking') : i18n.t('chat:trajectory.settledSteps', { count: processSegments.length }),
  ];
  if (durLabel) parts.push(durLabel);
  return parts.join(' · ');
}

function isRichSummaryLine(line: string | null): line is string {
  return Boolean(line && line !== '查看执行过程' && line !== i18n.t('chat:trajectory.legacyInspectLine') && line !== 'Worked'); // i18n-ignore
}

function resolveDurationLabelFromTrajectory(trajectory: HistoricalTrajectoryData | null): string {
  const ms = trajectory ? resolveTrajectoryDurationMs(trajectory) : undefined;
  return ms !== undefined && ms > 0 ? formatDurationMs(ms) : '';
}

function buildSettledSummaryLabel(
  message: ChatMessageRecord,
  trajectory: HistoricalTrajectoryData | null,
  processSegments: readonly TurnTrajectorySegment[],
): string {
  const proc = i18n.t('chat:trajectory.settledProcess');
  const summaryLine = formatProcessSummaryLine(message);
  if (isRichSummaryLine(summaryLine)) return `${proc} · ${summaryLine}`;
  const calls = trajectory?.toolCalls ?? [];
  const durLabel = resolveDurationLabelFromTrajectory(trajectory);
  if (calls.length > 0) return formatCallsLabel(calls, durLabel);
  if (processSegments.length > 0 || Boolean(trajectory?.thinking?.trim())) {
    return formatSegmentsOrThinkingLabel(trajectory, processSegments, durLabel);
  }
  return summaryLine ? `${proc} · ${summaryLine}` : proc;
}

function SettledSummaryToggle({
  hasFailure,
  expanded,
  summaryLabel,
  onToggle,
}: {
  hasFailure: boolean;
  expanded: boolean;
  summaryLabel: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`mbot-settled-summary__toggle${hasFailure ? ' mbot-settled-summary__toggle--failed' : ''}`}
      data-testid="settled-summary-toggle"
      aria-expanded={expanded}
      onClick={onToggle}
    >
      {hasFailure ? (
        <AlertCircle size={13} aria-hidden="true" className="mbot-settled-summary__icon--failed" />
      ) : (
        <CheckCircle2 size={13} aria-hidden="true" className="mbot-settled-summary__icon--ok" />
      )}
      <span className="mbot-settled-summary__label">{summaryLabel}</span>
      {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
    </button>
  );
}

function SettledSummaryExpandedBody(props: SettledExecutionSummaryProps) {
  const { message, conversationId, threadId, senderLabel, trajectory, trajectoryRef, processSegments, toolCallsById, compact } = props;
  return (
    <div className="mbot-settled-summary__body" data-testid="settled-summary-expanded-body">
      {typeof message.meta?.progressText === 'string' && !processSegments.some((s) => s.kind === 'text') ? (
        <div data-segment-role="progress" className="chat-content-text">{message.meta.progressText}</div>
      ) : null}
      {processSegments.length > 0 ? (
        <InterleavedTurnSegments
          segments={processSegments}
          toolCallsById={toolCallsById}
          isRunning={false}
          partnerName={senderLabel}
          conversationId={conversationId}
          threadId={threadId}
          messageId={message.id}
          compact={compact}
          flatTools
        />
      ) : (
        <HistoricalTrajectoryBlock
          trajectory={trajectory}
          partnerName={senderLabel}
          conversationId={conversationId}
          threadId={threadId}
          messageId={message.id}
          trajectoryRef={trajectoryRef}
          embedded
        />
      )}
    </div>
  );
}

export function SettledExecutionSummary(props: SettledExecutionSummaryProps) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(Boolean(props.defaultExpanded));
  const calls = props.trajectory?.toolCalls ?? [];
  const hasFailure = calls.some((c) => c.status === 'failed');
  const summaryLabel = buildSettledSummaryLabel(props.message, props.trajectory, props.processSegments);

  return (
    <div className="mbot-settled-summary" data-testid="settled-execution-summary">
      <div className="mbot-settled-summary__bar">
        <SettledSummaryToggle
          hasFailure={hasFailure}
          expanded={expanded}
          summaryLabel={summaryLabel}
          onToggle={() => setExpanded((v) => !v)}
        />
        {props.onInspect ? (
          <button
            type="button"
            className="mbot-settled-summary__inspect"
            data-testid="msg-inspect-process-btn"
            onClick={props.onInspect}
          >
            <span>{t('message.inspectProcess')}</span>
            <ArrowUpRight size={12} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {expanded ? <SettledSummaryExpandedBody {...props} /> : null}
    </div>
  );
}
