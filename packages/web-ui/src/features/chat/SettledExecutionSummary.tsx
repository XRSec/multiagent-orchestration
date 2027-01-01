/**
 * Purpose: Collapsed single-line execution summary bar and inline drawer-launcher for settled partner messages.
 * Context: Collapses intermediate progress prose, thinking, and tool chains into a single toggleable line above the clean final prose card.
 * Exports/Usage: Export stripProtocolNoReply, partitionSettledSegments, SettledExecutionSummary, and prop/result types from './SettledExecutionSummary.tsx'.
 * Prerequisites: React 19, lucide-react, ../../types/index.ts, ./InterleavedTurnSegments.tsx, ./MessageTrajectory.tsx, ./trajectoryModel.ts.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, ArrowUpRight, CheckCircle2, ChevronRight } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import type {
  ChatMessageRecord,
  HistoricalToolCall,
  HistoricalTrajectoryData,
  ManagedHarnessRunRecord,
  MessageTrajectoryRef,
  NormalizedToolCall,
  TurnTrajectorySegment,
} from '../../types/index.ts';
import { InterleavedTurnSegments } from './InterleavedTurnSegments.tsx';
import { formatProcessSummaryLine, HistoricalTrajectoryBlock } from './MessageTrajectory.tsx';
import { StepChecklistCard } from './StepChecklistCard.tsx';
import { extractLatestStepChecklist } from './stepChecklistModel.ts';
import { StepProgressRing } from './StepProgressRing.tsx';
import { SubagentAnchorStrip } from './SubagentAnchorStrip.tsx';
import {
  extractVisibleSubagentCalls,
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
  managedRuns?: readonly ManagedHarnessRunRecord[];
  compact?: boolean;
  defaultExpanded?: boolean;
  defaultExpandActionGroups?: boolean;
  hasSettledAskAnswers?: boolean;
  onInspect?: () => void;
}

const LEADING_NO_REPLY_RE = /^(?:\s*NO_REPLY(?![a-z0-9_])\s*)+/;
const TRAILING_WS_NO_REPLY_RE = /\s+NO_REPLY\s*$/;
const TRAILING_PUNCT_NO_REPLY_RE = /([.!?;)\]\x22\u3002\uff01\uff1f\uff1b\uff09\u3011\u201d])NO_REPLY\s*$/;

function scanTrailingProseOutsideFences(text: string): { unclosedFence: boolean; proseTail: string } {
  let openFenceLen = 0;
  let proseLines: string[] = [];
  for (const line of text.split('\n')) {
    const fence = line.match(/^\s*(\x60{3,})/);
    if (fence) {
      if (openFenceLen === 0) {
        openFenceLen = fence[1].length;
        continue;
      }
      if (fence[1].length >= openFenceLen && /^\s*\x60{3,}\s*$/.test(line)) {
        openFenceLen = 0;
        proseLines = [];
        continue;
      }
    }
    if (openFenceLen === 0) proseLines.push(line);
  }
  return { unclosedFence: openFenceLen > 0, proseTail: proseLines.join('\n') };
}

function hasUnclosedInlineBacktick(text: string): boolean {
  let openTicks = 0;
  for (const match of text.matchAll(/\x60+/g)) {
    const len = match[0].length;
    if (openTicks === 0) openTicks = len;
    else if (len === openTicks) openTicks = 0;
  }
  return openTicks > 0;
}

function isEndInsideCodeContext(text: string): boolean {
  const { unclosedFence, proseTail } = scanTrailingProseOutsideFences(text);
  if (unclosedFence) return true;
  const lastParagraph = proseTail.split(/\r?\n[ \t]*\r?\n/).at(-1) ?? '';
  return hasUnclosedInlineBacktick(lastParagraph);
}

export function stripProtocolNoReply(text: string): string {
  let result = text.replace(LEADING_NO_REPLY_RE, '');
  if (!result || isEndInsideCodeContext(result)) return result;
  while (true) {
    if (TRAILING_WS_NO_REPLY_RE.test(result)) {
      result = result.replace(TRAILING_WS_NO_REPLY_RE, '');
      continue;
    }
    if (TRAILING_PUNCT_NO_REPLY_RE.test(result)) {
      result = result.replace(TRAILING_PUNCT_NO_REPLY_RE, '$1');
      continue;
    }
    break;
  }
  return result;
}

function joinNonEmptyTrailingText(segments: readonly TurnTrajectorySegment[]): string {
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.kind !== 'text') continue;
    if (stripProtocolNoReply(seg.text).trim().length > 0) parts.push(seg.text);
  }
  if (parts.length === 0) return '';
  return parts.length === 1 ? parts[0] : parts.map((p) => p.trim()).join('\n\n');
}

function findLastMeaningfulTextIndex(segments: readonly TurnTrajectorySegment[]): number {
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg.kind !== 'text') continue;
    if (stripProtocolNoReply(seg.text).trim().length > 0) return i;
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
  if (segments.length === 0) {
    return { processSegments: [], finalProse: stripProtocolNoReply(fallbackContent) };
  }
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
  return { processSegments, finalProse: stripProtocolNoReply(prose) };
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
  return Boolean(
    line && line !== '查看执行过程' && line !== i18n.t('chat:trajectory.legacyInspectLine') && line !== 'Worked' && !line.startsWith('Worked for ') && line !== i18n.t('sidebar:selectors.processWorked'), // i18n-ignore
  );
}

function resolveDurationLabelFromTrajectory(trajectory: HistoricalTrajectoryData | null): string {
  const ms = trajectory ? resolveTrajectoryDurationMs(trajectory) : undefined;
  return ms !== undefined && ms > 0 ? formatDurationMs(ms) : '';
}

function readCountField(ps: Record<string, unknown>, key: string): number {
  const val = ps[key];
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0;
}

const STRUCTURED_COUNT_KEYS = [
  ['filesRead', 'chat:liveTurn.filesRead'],
  ['editedFiles', 'chat:liveTurn.editedFiles'],
  ['commandsRun', 'chat:liveTurn.commandsRun'],
] as const;

function extractProcessSummaryRecord(meta?: Record<string, unknown>): Record<string, unknown> | null {
  const raw = meta?.processSummary;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function buildStructuredSummaryFromMeta(meta?: Record<string, unknown>): string | null {
  const ps = extractProcessSummaryRecord(meta);
  if (!ps) return null;
  const parts: string[] = [];
  for (const [field, key] of STRUCTURED_COUNT_KEYS) {
    const count = readCountField(ps, field);
    if (count > 0) parts.push(i18n.t(key, { count }));
  }
  const toolCount = readCountField(ps, 'toolCount');
  if (parts.length === 0 && toolCount === 0) return null;
  if (parts.length === 0) parts.push(i18n.t('chat:trajectory.settledSteps', { count: toolCount }));
  const failedTools = readCountField(ps, 'failedTools');
  if (failedTools > 0) parts.push(i18n.t('chat:liveTurn.failed', { count: failedTools }));
  const durMs = readCountField(ps, 'durationMs');
  if (durMs > 0) parts.push(formatDurationMs(durMs));
  return [i18n.t('chat:trajectory.settledProcess'), ...parts].join(' · ');
}

function buildSettledSummaryLabel(
  message: ChatMessageRecord,
  trajectory: HistoricalTrajectoryData | null,
  processSegments: readonly TurnTrajectorySegment[],
): string {
  const structured = buildStructuredSummaryFromMeta(message.meta);
  if (structured) return structured;
  const calls = trajectory?.toolCalls ?? [];
  const durLabel = resolveDurationLabelFromTrajectory(trajectory);
  if (calls.length > 0) return formatCallsLabel(calls, durLabel);
  if (processSegments.length > 0 || Boolean(trajectory?.thinking?.trim())) {
    return formatSegmentsOrThinkingLabel(trajectory, processSegments, durLabel);
  }
  const proc = i18n.t('chat:trajectory.settledProcess');
  const summaryLine = formatProcessSummaryLine(message);
  if (isRichSummaryLine(summaryLine)) return `${proc} · ${summaryLine}`;
  return summaryLine ? `${proc} · ${summaryLine}` : proc;
}

function SettledSummaryToggle({
  hasFailure,
  hasRunningSubagent,
  expanded,
  summaryLabel,
  onToggle,
}: {
  hasFailure: boolean;
  hasRunningSubagent: boolean;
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
      ) : hasRunningSubagent ? (
        <span className="mbot-pulse-dot" aria-hidden="true" />
      ) : (
        <CheckCircle2 size={13} aria-hidden="true" className="mbot-settled-summary__icon--ok" />
      )}
      <span className="mbot-settled-summary__label">{summaryLabel}</span>
      <ChevronRight
        size={14}
        aria-hidden="true"
        className={`mbot-fold-chevron${expanded ? ' mbot-fold-chevron--open' : ''}`}
      />
    </button>
  );
}

function isNativeSubagentRunning(call: NormalizedToolCall): boolean {
  const status = (call as HistoricalToolCall).subagent?.status ?? call.status;
  return status === 'running' || status === 'pending';
}

function renderSettledFallbackManagedStrip(
  props: SettledExecutionSummaryProps,
  hasSegments: boolean,
) {
  const { message, conversationId, threadId, senderLabel, managedRuns = [] } = props;
  if (hasSegments || managedRuns.length === 0) return null;
  return (
    <SubagentAnchorStrip
      calls={[]}
      managedRuns={managedRuns}
      conversationId={conversationId}
      threadId={threadId}
      messageId={message.id}
      partnerName={senderLabel}
    />
  );
}

function SettledSummaryExpandedBody(props: SettledExecutionSummaryProps & { hideChecklist?: boolean }) {
  const {
    message, conversationId, threadId, senderLabel, trajectory, trajectoryRef, processSegments,
    toolCallsById, managedRuns = [], compact, defaultExpandActionGroups = false, hideChecklist = false,
  } = props;
  const settledCalls = trajectory?.toolCalls?.length ? trajectory.toolCalls : Object.values(toolCallsById);
  const checklistItems = extractLatestStepChecklist(settledCalls);
  const hasSegments = processSegments.length > 0;
  const hasProgressText = typeof message.meta?.progressText === 'string' && !processSegments.some((s) => s.kind === 'text');
  return (
    <div className="mbot-settled-summary__body" data-testid="settled-summary-expanded-body">
      {renderSettledFallbackManagedStrip(props, hasSegments)}
      {!hideChecklist && checklistItems.length > 0 ? <StepChecklistCard items={checklistItems} /> : null}
      {hasProgressText ? (
        <div data-segment-role="progress" className="mbot-msg-bubble mbot-msg-bubble--progress chat-content-text">
          {String(message.meta?.progressText ?? '')}
        </div>
      ) : null}
      {hasSegments ? (
        <InterleavedTurnSegments
          segments={processSegments} toolCallsById={toolCallsById} isRunning={false} partnerName={senderLabel}
          conversationId={conversationId} threadId={threadId} messageId={message.id} compact={compact}
          flatTools managedRuns={managedRuns} defaultExpandActionGroups={defaultExpandActionGroups}
          hideAskInlineSummary={props.hasSettledAskAnswers}
        />
      ) : (
        <HistoricalTrajectoryBlock
          trajectory={trajectory} partnerName={senderLabel} conversationId={conversationId} threadId={threadId}
          messageId={message.id} trajectoryRef={trajectoryRef} embedded defaultExpandActionGroups={defaultExpandActionGroups}
        />
      )}
    </div>
  );
}

export function SettledExecutionSummary(props: SettledExecutionSummaryProps) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(Boolean(props.defaultExpanded));
  const [planExpanded, setPlanExpanded] = useState(false);
  const calls = props.trajectory?.toolCalls ?? [];
  const checklistItems = extractLatestStepChecklist(calls.length > 0 ? calls : Object.values(props.toolCallsById));
  const doneSteps = checklistItems.filter((item) => item.status === 'done').length;
  const hasFailure = calls.some((c) => c.status === 'failed');
  const hasRunningSubagent = (props.managedRuns ?? []).some((r) => r.status === 'running')
    || extractVisibleSubagentCalls(calls).some(isNativeSubagentRunning);
  const summaryLabel = buildSettledSummaryLabel(props.message, props.trajectory, props.processSegments);

  return (
    <div className="mbot-settled-summary" data-testid="settled-execution-summary">
      <div className="mbot-settled-summary__bar">
        <SettledSummaryToggle
          hasFailure={hasFailure}
          hasRunningSubagent={hasRunningSubagent}
          expanded={expanded}
          summaryLabel={summaryLabel}
          onToggle={() => setExpanded((v) => !v)}
        />
        {checklistItems.length > 0 ? (
          <StepProgressRing
            done={doneSteps}
            total={checklistItems.length}
            expanded={planExpanded}
            onToggle={() => setPlanExpanded((v) => !v)}
          />
        ) : null}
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
      {planExpanded && checklistItems.length > 0 ? <StepChecklistCard items={checklistItems} /> : null}
      {expanded ? <SettledSummaryExpandedBody {...props} hideChecklist={planExpanded} /> : null}
    </div>
  );
}
