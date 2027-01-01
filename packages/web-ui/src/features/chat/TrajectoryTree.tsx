/**
 * Purpose: Antigravity micro-trajectory components (CollapsedStepGroup, SubagentCluster, PartnerTurnTrajectory).
 * Context: Renders 1px gutter-tree step groups, subagent clusters with role/model/prompt summaries, and inline permission bars.
 * Exports/Usage: Import CollapsedStepGroup, SubagentCluster, HandoffSubagentCluster, PartnerTurnTrajectory from './TrajectoryTree.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./trajectoryModel.ts, ./ThinkingFold.tsx, ./InlinePermissionBar.tsx.
 */
import { useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CheckCircle2, ChevronRight, Users } from 'lucide-react';
import { Badge, type BadgeTone } from '../../components/ui/index.ts';
import type { NormalizedToolCall, PermissionTicketRecord, TaskHandoffRecord } from '../../types/index.ts';
import {
  describeSubagentCall, formatDurationMs, formatThoughtDuration,
  formatToolOutputPreview, summarizeSubagentCluster,
  type StepCallDetail, type TrajectoryStepGroup, type TrajectorySubagentGroup,
} from './trajectoryModel.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { SemanticCommandTagRow } from './StepChecklistCard.tsx';
import { formatNonFileStepLabel, resolveStepVerbLabel, StepFileIcon } from './StepFileIcon.tsx';
import { SubagentAnchorStrip } from './SubagentAnchorStrip.tsx';
import { SubagentNestedTrace, resolveSubagentStatusLabel } from './SubagentNestedTrace.tsx';
import { StepCallDetailsPanel } from './StepCommandDetails.tsx';
import { extractCallLineRangeLabel } from './turnSegmentCoalescer.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { extractToolCallFileTarget, openFileViewer, type ParsedFileReference } from '../file-viewer/index.ts';
import '../file-viewer/fileViewer.css';
import './trajectory.css';

function statusToTone(status: string): BadgeTone {
  if (status === 'failed' || status === 'cancelled') return 'danger';
  if (status === 'completed') return 'ok';
  if (status === 'running' || status === 'pending' || status === 'steered') return 'thinking';
  return 'neutral';
}

function buildTriggerClass(hasFailure: boolean, hasActive: boolean): string {
  return ['mbot-fold-trigger', hasFailure ? 'mbot-fold-trigger--failed' : hasActive ? 'mbot-fold-trigger--active' : '']
    .filter(Boolean)
    .join(' ');
}

function renderStatusLeadIcon(hasFailure: boolean, hasActive: boolean, doneKind: 'check' | 'users'): ReactNode {
  if (hasFailure) return <AlertCircle size={13} aria-hidden="true" />;
  if (hasActive) return <span className="mbot-pulse-dot" aria-hidden="true" />;
  return doneKind === 'check' ? <CheckCircle2 size={13} aria-hidden="true" /> : <Users size={13} aria-hidden="true" />;
}

function resolvePositiveDurationLabel(durationMs?: number, startedAt?: string, updatedAt?: string): string {
  if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) return formatDurationMs(durationMs);
  if (startedAt && updatedAt) {
    const start = Date.parse(startedAt);
    const end = Date.parse(updatedAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) return formatDurationMs(end - start);
  }
  return '';
}

function renderStepStatusIcon(status: NormalizedToolCall['status']): ReactNode {
  if (status === 'failed') return <AlertCircle size={13} aria-hidden="true" />;
  if (status === 'pending' || status === 'running') return <span className="mbot-pulse-dot" aria-hidden="true" />;
  return null;
}

function StepFilePill({
  target, label, lineRange, conversationId,
}: {
  target: ParsedFileReference; label: string; lineRange?: string | null; conversationId?: string;
}) {
  const { t } = useTranslation('chat');
  const onOpen = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const st = daemonStore.getState();
    const convId = conversationId ?? st.activeConversationId ?? undefined;
    const cwd = convId ? st.conversations.find((c) => c.id === convId)?.cwd : undefined;
    openFileViewer({ filePath: target.filePath, initialLine: target.line, cwd, conversationId: convId });
  };
  const openTitle = t('markdown.openFileTitle', { target: `${target.filePath}${target.line ? `:${target.line}` : ''}` });
  return (
    <button type="button" className="mbot-step-file-pill" onClick={onOpen} title={openTitle}>
      <StepFileIcon filePath={target.filePath} />
      <span className="mbot-step-file-pill__text">{label}</span>
      {lineRange ? <span className="mbot-step-file-pill__lines">{lineRange}</span> : null}
    </button>
  );
}

function shouldShowStepStatusBadge(status: NormalizedToolCall['status']): boolean {
  return status === 'failed' || status === 'running' || status === 'pending';
}

function StepRowControls({ status, hasDetails, isOpen }: { status: NormalizedToolCall['status']; hasDetails: boolean; isOpen: boolean }) {
  return (
    <span className="mbot-step-row__controls">
      {shouldShowStepStatusBadge(status) ? <Badge tone={statusToTone(status)} size="xs">{status}</Badge> : null}
      {hasDetails ? (
        <ChevronRight size={13} aria-hidden="true" className={`mbot-fold-chevron${isOpen ? ' mbot-fold-chevron--open' : ''}`} />
      ) : null}
    </span>
  );
}

function resolveFilePillLabel(detail: StepCallDetail, fileTarget: ParsedFileReference): string {
  return detail.targetSnippet || fileTarget.filePath.split(/[\\/]/).pop() || fileTarget.filePath;
}

function resolveFileLineRange(call: NormalizedToolCall, fileTarget: ParsedFileReference): string | null {
  return extractCallLineRangeLabel(call) ?? (fileTarget.line ? `#L${fileTarget.line}` : null);
}

function StepFileHead({ detail, fileTarget, hasDetails, isOpen, onToggle, conversationId }: {
  detail: StepCallDetail; fileTarget: ParsedFileReference; hasDetails: boolean;
  isOpen: boolean; onToggle: () => void; conversationId?: string;
}) {
  const { t } = useTranslation('chat');
  const { call } = detail;
  const rawToolName = detail.mcpLabel ?? (call.toolName || call.canonicalName);
  const verbLabel = resolveStepVerbLabel(detail, t);
  const pillLabel = resolveFilePillLabel(detail, fileTarget);
  const lineRange = resolveFileLineRange(call, fileTarget);
  const labelClass = `mbot-step-row__label ${call.status === 'failed' ? 'mbot-step-row__label--failed' : ''}`;
  const headClass = `mbot-step-row__head mbot-step-row__head--file${hasDetails ? ' mbot-step-row__head--interactive' : ''}`;

  return (
    <div className={headClass} data-tool-name={rawToolName} onClick={hasDetails ? onToggle : undefined}>
      <button
        type="button" className="mbot-step-row__trigger mbot-step-row__trigger--verb"
        aria-expanded={hasDetails ? isOpen : undefined} aria-label={detail.label} disabled={!hasDetails}
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
      >
        <span className={labelClass}>
          {renderStepStatusIcon(call.status)}
          <span className="mbot-step-row__name mbot-step-row__name--verb" title={rawToolName}>{verbLabel}</span>
        </span>
      </button>
      <StepFilePill target={fileTarget} label={pillLabel} lineRange={lineRange} conversationId={conversationId} />
      <StepRowControls status={call.status} hasDetails={hasDetails} isOpen={isOpen} />
    </div>
  );
}

function StepPlainHead({ detail, hasDetails, isOpen, onToggle }: {
  detail: StepCallDetail; hasDetails: boolean; isOpen: boolean; onToggle: () => void;
}) {
  const { t } = useTranslation('chat');
  const displayLabel = formatNonFileStepLabel(detail, t);
  const labelClass = `mbot-step-row__label ${detail.call.status === 'failed' ? 'mbot-step-row__label--failed' : ''}`;
  return (
    <div className="mbot-step-row__head">
      <button type="button" className="mbot-step-row__trigger" aria-expanded={hasDetails ? isOpen : undefined} disabled={!hasDetails} onClick={onToggle}>
        <span className={labelClass}>
          {renderStepStatusIcon(detail.call.status)}
          <span className="mbot-step-row__name" title={detail.label}>{displayLabel}</span>
        </span>
        <StepRowControls status={detail.call.status} hasDetails={hasDetails} isOpen={isOpen} />
      </button>
    </div>
  );
}

function renderCommandStepRow(
  detail: StepCallDetail,
  tickets: readonly PermissionTicketRecord[],
  partnerName?: string,
): ReactNode {
  return <SemanticCommandTagRow detail={detail} tickets={tickets} partnerName={partnerName} />;
}

export function StepCallRow({ detail, tickets, partnerName, conversationId }: {
  detail: StepCallDetail; tickets: readonly PermissionTicketRecord[]; partnerName?: string; conversationId?: string;
}) {
  const [rowOpen, setRowOpen] = useState(false);
  const { call } = detail;
  if (detail.category === 'command') return renderCommandStepRow(detail, tickets, partnerName);
  const hasDetails = Object.keys(call.arguments).length > 0 || Boolean(formatToolOutputPreview(call.output));
  const isOpen = rowOpen || tickets.length > 0;
  const fileTarget = extractToolCallFileTarget(call);
  const toggleDetails = () => { if (hasDetails) setRowOpen((v) => !v); };
  const rawToolName = detail.mcpLabel ?? (call.toolName || call.canonicalName);

  return (
    <div className="mbot-step-row" data-tool-name={rawToolName}>
      {fileTarget
        ? <StepFileHead detail={detail} fileTarget={fileTarget} hasDetails={hasDetails} isOpen={isOpen} onToggle={toggleDetails} conversationId={conversationId} />
        : <StepPlainHead detail={detail} hasDetails={hasDetails} isOpen={isOpen} onToggle={toggleDetails} />}
      {isOpen && hasDetails ? <StepCallDetailsPanel detail={detail} /> : null}
      {tickets.map((ticket) => <InlinePermissionBar key={ticket.requestId} ticket={ticket} partnerName={partnerName} />)}
    </div>
  );
}

export interface CollapsedStepGroupProps {
  group: TrajectoryStepGroup;
  permissionsByCallId?: Record<string, PermissionTicketRecord[]>;
  partnerName?: string;
  conversationId?: string;
}

export function CollapsedStepGroup({ group, permissionsByCallId = {}, partnerName, conversationId }: CollapsedStepGroupProps) {
  const [expanded, setExpanded] = useState(false);
  const hasPendingPerm = group.calls.some((c) => (permissionsByCallId[c.toolCallId]?.length ?? 0) > 0);
  const isOpen = expanded || hasPendingPerm;

  return (
    <div className="mbot-step-group">
      <button type="button" className={buildTriggerClass(group.hasFailure, group.hasActive)} onClick={() => setExpanded((prev) => !prev)} aria-expanded={isOpen}>
        {renderStatusLeadIcon(group.hasFailure, group.hasActive, 'check')}
        <span>{group.summary}</span>
        <ChevronRight size={14} aria-hidden="true" className={`mbot-fold-chevron${isOpen ? ' mbot-fold-chevron--open' : ''}`} />
      </button>
      {isOpen ? (
        <div className="mbot-gutter-tree">
          {group.details.map((detail) => (
            <StepCallRow
              key={detail.call.toolCallId}
              detail={detail}
              tickets={permissionsByCallId[detail.call.toolCallId] ?? []}
              partnerName={partnerName}
              conversationId={conversationId}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function SubagentCallHead({
  summary,
  resolvedDuration,
  hasDetails,
  isOpen,
  onToggleOpen,
}: {
  summary: ReturnType<typeof describeSubagentCall>;
  resolvedDuration: string;
  hasDetails: boolean;
  isOpen: boolean;
  onToggleOpen: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <button
      type="button"
      className="mbot-step-row__trigger"
      onClick={() => { if (hasDetails) onToggleOpen(); }}
      aria-expanded={hasDetails ? isOpen : undefined}
      disabled={!hasDetails}
    >
      <span className="mbot-step-row__label">
        <Badge tone={summary.isDefine ? 'neutral' : 'info'} size="xs">
          {summary.isDefine ? `define · ${summary.roleLabel}` : summary.roleLabel}
        </Badge>
        {summary.modelLabel ? <Badge tone="outline" size="xs" mono>{summary.modelLabel}</Badge> : null}
        {summary.childToolCount > 0 ? <Badge tone="neutral" size="xs">{t('trajectory.subagentToolSteps', { count: summary.childToolCount })}</Badge> : null}
        {resolvedDuration ? <span className="mbot-step-row__duration">{resolvedDuration}</span> : null}
      </span>
      <span className="mbot-step-row__controls">
        <Badge tone={statusToTone(summary.status)} size="xs">{resolveSubagentStatusLabel(summary.status)}</Badge>
        {hasDetails ? (
          <ChevronRight size={13} aria-hidden="true" className={`mbot-fold-chevron${isOpen ? ' mbot-fold-chevron--open' : ''}`} />
        ) : null}
      </span>
    </button>
  );
}

function hasSubagentTrace(summary: ReturnType<typeof describeSubagentCall>): boolean {
  const sub = summary.subagent;
  return Boolean(sub && (sub.thinking || sub.finalOutput || sub.description || (sub.toolCalls?.length ?? 0) > 0));
}

function SubagentDetailToggles({
  hasTrace, hasArgs, traceOpen, argsOpen, onToggleTrace, onToggleArgs,
}: {
  hasTrace: boolean; hasArgs: boolean; traceOpen: boolean; argsOpen: boolean;
  onToggleTrace: () => void; onToggleArgs: () => void;
}) {
  const { t } = useTranslation('chat');
  if (!hasTrace && !hasArgs) return null;
  return (
    <div className="mbot-step-row__controls">
      {hasTrace ? (
        <button type="button" className="mbot-step-args-toggle" onClick={onToggleTrace} aria-expanded={traceOpen}>
          {traceOpen ? t('trajectory.collapseTrace') : t('trajectory.expandTrace')}
        </button>
      ) : null}
      {hasArgs ? (
        <button type="button" className="mbot-step-args-toggle" onClick={onToggleArgs} aria-expanded={argsOpen}>
          {argsOpen ? t('trajectory.collapseArgs') : t('trajectory.showArgs')}
        </button>
      ) : null}
    </div>
  );
}

function SubagentCallDetails({
  call, summary, hasArgs, hasTrace,
}: {
  call: NormalizedToolCall; summary: ReturnType<typeof describeSubagentCall>; hasArgs: boolean; hasTrace: boolean;
}) {
  const [argsOpen, setArgsOpen] = useState(false);
  const [traceOpen, setTraceOpen] = useState(false);
  return (
    <div className="mbot-step-row__details">
      <SubagentDetailToggles
        hasTrace={hasTrace} hasArgs={hasArgs} traceOpen={traceOpen} argsOpen={argsOpen}
        onToggleTrace={() => setTraceOpen((v) => !v)} onToggleArgs={() => setArgsOpen((v) => !v)}
      />
      {!traceOpen && summary.promptPreview ? <div className="mbot-subagent-prompt chat-content-text">{summary.promptPreview}</div> : null}
      {traceOpen && hasTrace ? <SubagentNestedTrace subagent={summary.subagent} objectiveFallback={summary.promptPreview} outputFallback={summary.outputPreview} /> : null}
      {argsOpen ? <pre className="mbot-step-json">{JSON.stringify(call.arguments, null, 2)}</pre> : null}
      {!traceOpen && summary.outputPreview ? <div className="mbot-step-output">{summary.outputPreview}</div> : null}
    </div>
  );
}

export function SubagentCallRow({
  call,
  duration,
  tickets,
  partnerName,
}: {
  call: NormalizedToolCall;
  duration: string;
  tickets: readonly PermissionTicketRecord[];
  partnerName?: string;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const hasArgs = Object.keys(call.arguments).length > 0;
  const summary = describeSubagentCall(call);
  const resolvedDuration = summary.durationMs !== undefined ? formatDurationMs(summary.durationMs) : duration;
  const hasTrace = hasSubagentTrace(summary);
  const hasDetails = hasArgs || hasTrace || Boolean(summary.promptPreview) || Boolean(summary.outputPreview);
  const isOpen = detailsOpen || tickets.length > 0;

  return (
    <div className="mbot-step-row mbot-step-row--subagent">
      <SubagentCallHead summary={summary} resolvedDuration={resolvedDuration} hasDetails={hasDetails} isOpen={isOpen} onToggleOpen={() => setDetailsOpen((v) => !v)} />
      {isOpen && hasDetails ? <SubagentCallDetails call={call} summary={summary} hasArgs={hasArgs} hasTrace={hasTrace} /> : null}
      {tickets.map((ticket) => (
        <InlinePermissionBar key={ticket.requestId} ticket={ticket} partnerName={partnerName} />
      ))}
    </div>
  );
}

export interface SubagentClusterProps {
  group: TrajectorySubagentGroup;
  conversationId?: string;
  threadId?: string | null;
  messageId?: string;
  turnId?: string;
  startedAt?: string;
  updatedAt?: string;
  durationMs?: number;
  permissionsByCallId?: Record<string, PermissionTicketRecord[]>;
  partnerName?: string;
}

function InlineSubagentClusterFallback({
  group,
  duration,
  permissionsByCallId,
  partnerName,
}: {
  group: TrajectorySubagentGroup;
  duration: string;
  permissionsByCallId: Record<string, PermissionTicketRecord[]>;
  partnerName?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const hasPendingPerm = group.calls.some((c) => (permissionsByCallId[c.toolCallId]?.length ?? 0) > 0);
  const isOpen = expanded || hasPendingPerm;

  return (
    <div className="mbot-subagent-cluster">
      <button type="button" className={buildTriggerClass(group.hasFailure, group.hasActive)} onClick={() => setExpanded((prev) => !prev)} aria-expanded={isOpen}>
        {renderStatusLeadIcon(group.hasFailure, group.hasActive, 'users')}
        <span>{summarizeSubagentCluster(group.calls, group.hasActive)}</span>
        <ChevronRight size={14} aria-hidden="true" className={`mbot-fold-chevron${isOpen ? ' mbot-fold-chevron--open' : ''}`} />
      </button>
      {isOpen ? (
        <div className="mbot-gutter-tree">
          {group.calls.map((call) => (
            <SubagentCallRow key={call.toolCallId} call={call} duration={duration} tickets={permissionsByCallId[call.toolCallId] ?? []} partnerName={partnerName} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function SubagentCluster(props: SubagentClusterProps) {
  const { group, conversationId, threadId = null, messageId, turnId, startedAt, updatedAt, durationMs, permissionsByCallId = {}, partnerName } = props;
  const duration = resolvePositiveDurationLabel(durationMs, startedAt, updatedAt);

  if (conversationId) {
    return (
      <SubagentAnchorStrip
        calls={group.calls} conversationId={conversationId} threadId={threadId}
        messageId={messageId} turnId={turnId} fallbackDuration={duration}
        permissionsByCallId={permissionsByCallId} partnerName={partnerName}
      />
    );
  }
  return <InlineSubagentClusterFallback group={group} duration={duration} permissionsByCallId={permissionsByCallId} partnerName={partnerName} />;
}

export function HandoffSubagentCluster({
  handoffs,
  partnerNames,
}: {
  handoffs: readonly TaskHandoffRecord[];
  partnerNames: Record<string, string>;
}) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(false);
  if (handoffs.length === 0) return null;

  const hasActive = handoffs.some((h) => h.status === 'queued' || h.status === 'running' || h.status === 'steered');
  const hasFailure = handoffs.some((h) => h.status === 'failed');
  const label = t(hasActive ? 'trajectory.handoffStarting' : 'trajectory.handoffStarted', { count: handoffs.length });

  return (
    <div className="mbot-handoff-cluster">
      <button type="button" className={buildTriggerClass(hasFailure, hasActive)} onClick={() => setExpanded((prev) => !prev)} aria-expanded={expanded}>
        {renderStatusLeadIcon(hasFailure, hasActive, 'users')}
        <span>{label}</span>
        <ChevronRight size={14} aria-hidden="true" className={`mbot-fold-chevron${expanded ? ' mbot-fold-chevron--open' : ''}`} />
      </button>
      {expanded ? (
        <div className="mbot-gutter-tree">
          {handoffs.map((h) => (
            <div key={h.handoffId} className="mbot-step-row">
              <div className="mbot-step-row__head">
                <div className="mbot-step-row__label">
                  <Badge tone="neutral" size="xs">
                    {partnerNames[h.fromPartnerId] ?? h.fromPartnerId} → {partnerNames[h.toPartnerId] ?? h.toPartnerId}
                  </Badge>
                  <span className="mbot-step-row__duration">{formatThoughtDuration(h.createdAt, h.updatedAt)}</span>
                </div>
                <Badge tone={statusToTone(h.status)} size="xs">{h.status}</Badge>
              </div>
              <div className="mbot-step-output">{h.resultSummary || h.objective}</div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const PARTNER_TONE_PALETTE = [
  { bg: 'var(--status-info-soft)', fg: 'var(--status-info)' },
  { bg: 'var(--status-ok-soft)', fg: 'var(--status-ok)' },
  { bg: 'var(--accent-thinking-soft)', fg: 'var(--accent-thinking)' },
  { bg: 'var(--status-warn-soft)', fg: 'var(--status-warn)' },
] as const;

export function getPartnerAvatarStyle(partnerId: string): { backgroundColor: string; color: string } {
  let hash = 0;
  for (let i = 0; i < partnerId.length; i += 1) hash = (hash * 31 + partnerId.charCodeAt(i)) >>> 0;
  const entry = PARTNER_TONE_PALETTE[hash % PARTNER_TONE_PALETTE.length];
  return { backgroundColor: entry.bg, color: entry.fg };
}

export function getPartnerInitials(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return 'P';
  const words = trimmed.split(/[\s_-]+/).filter(Boolean);
  return words.length >= 2 ? `${words[0][0]}${words[1][0]}`.toUpperCase() : trimmed.slice(0, 2).toUpperCase();
}

export { PartnerTurnTrajectory, type PartnerTurnTrajectoryProps } from './ActiveTurnTrajectory.tsx';
