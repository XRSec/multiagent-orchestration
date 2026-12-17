/**
 * Purpose: Antigravity micro-trajectory components (CollapsedStepGroup, SubagentCluster, PartnerTurnTrajectory).
 * Context: Renders 1px gutter-tree step groups, subagent clusters with role/model/prompt summaries, and inline permission bars.
 * Exports/Usage: Import CollapsedStepGroup, SubagentCluster, HandoffSubagentCluster, PartnerTurnTrajectory from './TrajectoryTree.tsx'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./trajectoryModel.ts, ./ThinkingFold.tsx, ./InlinePermissionBar.tsx.
 */
import { useState, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Users } from 'lucide-react';
import { Badge, type BadgeTone } from '../../components/ui/index.ts';
import type { NormalizedToolCall, PermissionTicketRecord, TaskHandoffRecord } from '../../types/index.ts';
import {
  describeSubagentCall, formatDurationMs, formatThoughtDuration,
  formatToolOutputPreview, summarizeSubagentCluster,
  type StepCallDetail, type TrajectoryStepGroup, type TrajectorySubagentGroup,
} from './trajectoryModel.ts';
import { InlinePermissionBar } from './InlinePermissionBar.tsx';
import { SubagentAnchorStrip } from './SubagentAnchorStrip.tsx';
import { SubagentNestedTrace, resolveSubagentStatusLabel } from './SubagentNestedTrace.tsx';
import { StepCallDetailsPanel } from './StepCommandDetails.tsx';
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
  if (status === 'failed') return <AlertCircle size={12} aria-hidden="true" />;
  if (status === 'pending' || status === 'running') return <span className="mbot-pulse-dot" aria-hidden="true" />;
  return <CheckCircle2 size={12} aria-hidden="true" />;
}

function resolveStepVerbLabel(detail: StepCallDetail): string {
  return detail.mcpLabel ?? (detail.call.toolName || detail.call.canonicalName);
}

function StepFilePill({ target, label, conversationId }: { target: ParsedFileReference; label: string; conversationId?: string }) {
  const { t } = useTranslation('chat');
  const onOpen = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const st = daemonStore.getState();
    const convId = conversationId ?? st.activeConversationId ?? undefined;
    const cwd = convId ? st.conversations.find((c) => c.id === convId)?.cwd : undefined;
    openFileViewer({ filePath: target.filePath, initialLine: target.line, cwd, conversationId: convId });
  };
  return (
    <button
      type="button"
      className="mbot-step-file-pill"
      onClick={onOpen}
      title={t('markdown.openFileTitle', { target: `${target.filePath}${target.line ? `:${target.line}` : ''}` })}
    >
      <span className="mbot-step-file-pill__text">{label}</span>
    </button>
  );
}

function StepRowControls({ status, hasDetails, isOpen }: { status: NormalizedToolCall['status']; hasDetails: boolean; isOpen: boolean }) {
  return (
    <span className="mbot-step-row__controls">
      <Badge tone={statusToTone(status)} size="xs">{status}</Badge>
      {hasDetails ? (isOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />) : null}
    </span>
  );
}

function StepFileHead({ detail, fileTarget, hasDetails, isOpen, onToggle, conversationId }: {
  detail: StepCallDetail;
  fileTarget: ParsedFileReference;
  hasDetails: boolean;
  isOpen: boolean;
  onToggle: () => void;
  conversationId?: string;
}) {
  const { call } = detail;
  const verbLabel = resolveStepVerbLabel(detail);
  const pillLabel = detail.targetSnippet || fileTarget.filePath.split(/[\\/]/).pop() || fileTarget.filePath;
  const labelClass = `mbot-step-row__label ${call.status === 'failed' ? 'mbot-step-row__label--failed' : ''}`;
  const headClass = `mbot-step-row__head mbot-step-row__head--file${hasDetails ? ' mbot-step-row__head--interactive' : ''}`;

  return (
    <div className={headClass} onClick={hasDetails ? onToggle : undefined}>
      <button
        type="button"
        className="mbot-step-row__trigger mbot-step-row__trigger--verb"
        aria-expanded={hasDetails ? isOpen : undefined}
        aria-label={detail.label}
        disabled={!hasDetails}
        onClick={(e) => { e.stopPropagation(); onToggle(); }}
      >
        <span className={labelClass}>
          {renderStepStatusIcon(call.status)}
          <span className="mbot-step-row__name mbot-step-row__name--verb" title={verbLabel}>{verbLabel}</span>
        </span>
      </button>
      <StepFilePill target={fileTarget} label={pillLabel} conversationId={conversationId} />
      <StepRowControls status={call.status} hasDetails={hasDetails} isOpen={isOpen} />
    </div>
  );
}

export function StepCallRow({ detail, tickets, partnerName, conversationId }: {
  detail: StepCallDetail;
  tickets: readonly PermissionTicketRecord[];
  partnerName?: string;
  conversationId?: string;
}) {
  const [rowOpen, setRowOpen] = useState(false);
  const { call } = detail;
  const hasArgs = Object.keys(call.arguments).length > 0;
  const outputPreview = formatToolOutputPreview(call.output);
  const hasDetails = hasArgs || Boolean(outputPreview);
  const isOpen = rowOpen || tickets.length > 0;
  const fileTarget = extractToolCallFileTarget(call);
  const toggleDetails = () => { if (hasDetails) setRowOpen((v) => !v); };
  const labelClass = `mbot-step-row__label ${call.status === 'failed' ? 'mbot-step-row__label--failed' : ''}`;

  return (
    <div className="mbot-step-row">
      {fileTarget ? (
        <StepFileHead detail={detail} fileTarget={fileTarget} hasDetails={hasDetails} isOpen={isOpen} onToggle={toggleDetails} conversationId={conversationId} />
      ) : (
        <div className="mbot-step-row__head">
          <button type="button" className="mbot-step-row__trigger" aria-expanded={hasDetails ? isOpen : undefined} disabled={!hasDetails} onClick={toggleDetails}>
            <span className={labelClass}>
              {renderStepStatusIcon(call.status)}
              <span className="mbot-step-row__name" title={detail.label}>{detail.label}</span>
            </span>
            <StepRowControls status={call.status} hasDetails={hasDetails} isOpen={isOpen} />
          </button>
        </div>
      )}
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
        {isOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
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
        {hasDetails ? (isOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />) : null}
      </span>
    </button>
  );
}

function hasSubagentTrace(summary: ReturnType<typeof describeSubagentCall>): boolean {
  const sub = summary.subagent;
  return Boolean(sub && (sub.thinking || sub.finalOutput || sub.description || (sub.toolCalls?.length ?? 0) > 0));
}

function SubagentCallDetails({
  call,
  summary,
  hasArgs,
  hasTrace,
}: {
  call: NormalizedToolCall;
  summary: ReturnType<typeof describeSubagentCall>;
  hasArgs: boolean;
  hasTrace: boolean;
}) {
  const { t } = useTranslation('chat');
  const [argsOpen, setArgsOpen] = useState(false);
  const [traceOpen, setTraceOpen] = useState(false);

  return (
    <div className="mbot-step-row__details">
      {(hasTrace || hasArgs) ? (
        <div className="mbot-step-row__controls">
          {hasTrace ? (
            <button type="button" className="mbot-step-args-toggle" onClick={() => setTraceOpen((v) => !v)} aria-expanded={traceOpen}>
              {traceOpen ? t('trajectory.collapseTrace') : t('trajectory.expandTrace')}
            </button>
          ) : null}
          {hasArgs ? (
            <button type="button" className="mbot-step-args-toggle" onClick={() => setArgsOpen((v) => !v)} aria-expanded={argsOpen}>
              {argsOpen ? t('trajectory.collapseArgs') : t('trajectory.showArgs')}
            </button>
          ) : null}
        </div>
      ) : null}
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
        {isOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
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
  const [expanded, setExpanded] = useState(false);
  if (handoffs.length === 0) return null;

  const hasActive = handoffs.some((h) => h.status === 'queued' || h.status === 'running' || h.status === 'steered');
  const hasFailure = handoffs.some((h) => h.status === 'failed');
  const label = `${hasActive ? 'Starting' : 'Started'} ${handoffs.length} ${handoffs.length === 1 ? 'subagent' : 'subagents'}`;

  return (
    <div className="mbot-handoff-cluster">
      <button type="button" className={buildTriggerClass(hasFailure, hasActive)} onClick={() => setExpanded((prev) => !prev)} aria-expanded={expanded}>
        {renderStatusLeadIcon(hasFailure, hasActive, 'users')}
        <span>{label}</span>
        {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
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
