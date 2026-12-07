/**
 * Purpose: Single-layer execution chain fold and flat chronological step/subagent group renderer.
 * Context: Eliminates redundant outer "执行过程" and double-nested step-group wrappers across live and historical trajectories.
 * Exports/Usage: Export ExecutionChainFold, FlatTrajectoryGroups, and their prop interfaces from './trajectoryFold.tsx'.
 * Prerequisites: React 19, lucide-react, ./TrajectoryTree.tsx, ./trajectoryModel.ts, ./trajectory.css.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight } from 'lucide-react';
import type { PermissionTicketRecord } from '../../types/index.ts';
import { StepCallRow, SubagentCallRow, SubagentCluster } from './TrajectoryTree.tsx';
import { formatDurationMs, type ExecutionChainSummary, type TrajectoryGroup } from './trajectoryModel.ts';
import './trajectory.css';

export interface ExecutionChainFoldProps {
  summary: ExecutionChainSummary;
  pendingSignature?: string;
  testId?: string;
  triggerTestId?: string;
  onFirstExpand?: () => void;
  children: ReactNode;
}

export interface FlatTrajectoryGroupsProps {
  groups: readonly TrajectoryGroup[];
  permissionsByCallId?: Record<string, PermissionTicketRecord[]>;
  partnerName?: string;
  conversationId?: string;
  threadId?: string | null;
  messageId?: string;
  turnId?: string;
  startedAt?: string;
  updatedAt?: string;
  durationMs?: number;
}

function buildChainTriggerClass(hasFailure: boolean, hasActive: boolean): string {
  return ['mbot-fold-trigger', hasFailure ? 'mbot-fold-trigger--failed' : hasActive ? 'mbot-fold-trigger--active' : '']
    .filter(Boolean)
    .join(' ');
}

function renderChainLeadIcon(hasFailure: boolean, hasActive: boolean): ReactNode {
  if (hasFailure) return <AlertCircle size={13} aria-hidden="true" />;
  if (hasActive) return <span className="mbot-pulse-dot" aria-hidden="true" />;
  return <CheckCircle2 size={13} aria-hidden="true" />;
}

function hasNewTicketId(prevSig: string, nextSig: string): boolean {
  if (!nextSig) return false;
  if (!prevSig) return true;
  const prevSet = new Set(prevSig.split(',').filter(Boolean));
  return nextSig.split(',').filter(Boolean).some((id) => !prevSet.has(id));
}

function resolveDurationLabel(durationMs?: number, startedAt?: string, updatedAt?: string): string {
  if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs > 0) return formatDurationMs(durationMs);
  if (startedAt && updatedAt) {
    const start = Date.parse(startedAt);
    const end = Date.parse(updatedAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) return formatDurationMs(end - start);
  }
  return '';
}

export function ExecutionChainFold({
  summary,
  pendingSignature = '',
  testId = 'unified-execution-chain',
  triggerTestId = 'execution-chain-trigger',
  onFirstExpand,
  children,
}: ExecutionChainFoldProps) {
  const hasPendingPerm = pendingSignature.length > 0;
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const prevSigRef = useRef(pendingSignature);
  const didFirstExpandRef = useRef(false);

  useEffect(() => {
    if (hasNewTicketId(prevSigRef.current, pendingSignature)) setExpandedOverride(null);
    prevSigRef.current = pendingSignature;
  }, [pendingSignature]);

  const isOpen = expandedOverride ?? hasPendingPerm;
  const handleToggle = () => {
    const next = !isOpen;
    setExpandedOverride(next);
    if (next && onFirstExpand && !didFirstExpandRef.current) {
      didFirstExpandRef.current = true;
      onFirstExpand();
    }
  };

  return (
    <div className="mbot-step-group" data-testid={testId}>
      <button
        type="button"
        data-testid={triggerTestId}
        className={buildChainTriggerClass(summary.hasFailure, summary.hasActive)}
        aria-expanded={isOpen}
        onClick={handleToggle}
      >
        {renderChainLeadIcon(summary.hasFailure, summary.hasActive)}
        {summary.hasActive && summary.liveLabel ? (
          <span key={summary.liveLabel} className="mbot-live-title-shift">{summary.liveLabel}</span>
        ) : (
          <span>{summary.label}</span>
        )}
        {isOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
      </button>
      {isOpen ? <div className="mbot-worked-body">{children}</div> : null}
    </div>
  );
}

function renderFlatGroup(
  group: TrajectoryGroup,
  props: FlatTrajectoryGroupsProps,
  durationLabel: string,
): ReactNode {
  const perms = props.permissionsByCallId ?? {};
  if (group.kind === 'steps') {
    return (
      <div key={group.id} className="mbot-gutter-tree">
        {group.details.map((detail) => (
          <StepCallRow
            key={detail.call.toolCallId} detail={detail} tickets={perms[detail.call.toolCallId] ?? []}
            partnerName={props.partnerName} conversationId={props.conversationId}
          />
        ))}
      </div>
    );
  }
  if (props.conversationId) {
    return (
      <SubagentCluster
        key={group.id} group={group} conversationId={props.conversationId} threadId={props.threadId ?? null}
        messageId={props.messageId} turnId={props.turnId} startedAt={props.startedAt}
        updatedAt={props.updatedAt} durationMs={props.durationMs} permissionsByCallId={perms} partnerName={props.partnerName}
      />
    );
  }
  return (
    <div key={group.id} className="mbot-gutter-tree">
      {group.calls.map((call) => (
        <SubagentCallRow
          key={call.toolCallId} call={call} duration={durationLabel}
          tickets={perms[call.toolCallId] ?? []} partnerName={props.partnerName}
        />
      ))}
    </div>
  );
}

export function FlatTrajectoryGroups(props: FlatTrajectoryGroupsProps) {
  const durationLabel = resolveDurationLabel(props.durationMs, props.startedAt, props.updatedAt);
  return <>{props.groups.map((group) => renderFlatGroup(group, props, durationLabel))}</>;
}
