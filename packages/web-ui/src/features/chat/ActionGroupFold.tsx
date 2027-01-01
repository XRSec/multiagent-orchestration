/**
 * Purpose: Antigravity-style Level 2 collapsible action-group fold ("查看 6 个文件 · 运行 4 条命令 >") inside expanded Level 1 execution processes.
 * Context: Unifies 3-level process inspection (Level 1 执行过程/执行中 -> Level 2 ActionGroupFold -> Level 3 StepCallRow/SemanticCommandTagRow) across main chat and subagents.
 * Exports/Usage: Export ActionGroupFold, formatActionGroupLabel, splitDetailPhases, and partitionStepChunks from './ActionGroupFold.tsx'.
 * Prerequisites: React 19, lucide-react, ../../i18n/index.ts, ./stepChecklistModel.ts, ./trajectoryModel.ts, ./stepChecklist.css.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, ChevronRight } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { AgyShimmerText, AgyWordDiffText } from './AgyTextMotion.tsx';
import { GroupElapsedClock } from './GroupElapsedClock.tsx';
import { resolveLiveActionTitles } from './liveActionTitle.ts';
import { resolveCommandTagHeadline } from './StepChecklistCard.tsx';
import { extractLatestFocusText } from './stepChecklistModel.ts';
import type { StepCallDetail } from './trajectoryModel.ts';
import './stepChecklist.css';

interface ActionBucketCounts {
  explore: number;
  commands: number;
  edited: number;
  other: number;
  plan: number;
  total: number;
}

function classifyDetailBucket(counts: ActionBucketCounts, d: StepCallDetail): void {
  if (d.category === 'read' || d.category === 'search') counts.explore += 1;
  else if (d.category === 'command') counts.commands += 1;
  else if (d.category === 'edit') counts.edited += 1;
  else if (d.category === 'plan') counts.plan += 1;
  else counts.other += 1;
}

function tallyActionBuckets(details: readonly StepCallDetail[]): ActionBucketCounts {
  const counts: ActionBucketCounts = { explore: 0, commands: 0, edited: 0, other: 0, plan: 0, total: details.length };
  for (const d of details) classifyDetailBucket(counts, d);
  return counts;
}

type SemanticClauseKey =
  | 'chat:trajectory.groupRanCommand'
  | 'chat:trajectory.groupRanCommands'
  | 'chat:trajectory.groupRanCommandInline'
  | 'chat:trajectory.groupRanCommandsInline'
  | 'chat:trajectory.groupEditedFile'
  | 'chat:trajectory.groupEditedFiles'
  | 'chat:trajectory.groupEditedFileInline'
  | 'chat:trajectory.groupEditedFilesInline'
  | 'chat:trajectory.groupUsedTool'
  | 'chat:trajectory.groupUsedTools'
  | 'chat:trajectory.groupUsedToolInline'
  | 'chat:trajectory.groupUsedToolsInline';

function pickBucketClause(
  count: number,
  isFirst: boolean,
  keys: { single: SemanticClauseKey; multi: SemanticClauseKey; singleInline: SemanticClauseKey; multiInline: SemanticClauseKey },
): string {
  if (isFirst) return i18n.t(count === 1 ? keys.single : keys.multi);
  return i18n.t(count === 1 ? keys.singleInline : keys.multiInline);
}

function appendBucketLabels(parts: string[], counts: ActionBucketCounts): void {
  if (counts.explore > 0) {
    parts.push(i18n.t(counts.explore === 1 ? 'chat:trajectory.groupExploredFile' : 'chat:trajectory.groupExploredFiles'));
  }
  if (counts.commands > 0) {
    parts.push(pickBucketClause(counts.commands, parts.length === 0, {
      single: 'chat:trajectory.groupRanCommand',
      multi: 'chat:trajectory.groupRanCommands',
      singleInline: 'chat:trajectory.groupRanCommandInline',
      multiInline: 'chat:trajectory.groupRanCommandsInline',
    }));
  }
  if (counts.edited > 0) {
    parts.push(pickBucketClause(counts.edited, parts.length === 0, {
      single: 'chat:trajectory.groupEditedFile',
      multi: 'chat:trajectory.groupEditedFiles',
      singleInline: 'chat:trajectory.groupEditedFileInline',
      multiInline: 'chat:trajectory.groupEditedFilesInline',
    }));
  }
  if (counts.other > 0) {
    parts.push(pickBucketClause(counts.other, parts.length === 0, {
      single: 'chat:trajectory.groupUsedTool',
      multi: 'chat:trajectory.groupUsedTools',
      singleInline: 'chat:trajectory.groupUsedToolInline',
      multiInline: 'chat:trajectory.groupUsedToolsInline',
    }));
  }
}

function formatActionGroupMetrics(details: readonly StepCallDetail[]): string {
  const counts = tallyActionBuckets(details);
  const parts: string[] = [];
  appendBucketLabels(parts, counts);
  if (parts.length > 0) return parts.join(i18n.t('chat:trajectory.groupListSeparator'));
  return counts.plan > 0
    ? i18n.t('chat:trajectory.groupPlan')
    : i18n.t('chat:trajectory.groupActionCount', { count: counts.total });
}

/** Builds a natural Antigravity-style Level 2 action group summary (preferring focus phrase over semantic buckets). */
export function formatActionGroupLabel(details: readonly StepCallDetail[], phaseTitle?: string): string {
  const cleanTitle = phaseTitle?.trim();
  return cleanTitle || formatActionGroupMetrics(details);
}

function extractPhaseTitleFromDetail(detail: StepCallDetail): string | null {
  if (detail.category !== 'plan') return null;
  return extractLatestFocusText([detail.call]);
}

export interface DetailPhaseGroup {
  readonly key: string;
  readonly title?: string;
  readonly details: readonly StepCallDetail[];
}

/** Splits a flat list of step details into chronological phases at `update_focus` / active `update_steps` boundaries. */
export function splitDetailPhases(details: readonly StepCallDetail[]): DetailPhaseGroup[] {
  if (details.length === 0) return [];
  const phases: Array<{ title?: string; items: StepCallDetail[] }> = [];
  let current: { title?: string; items: StepCallDetail[] } = { items: [] };
  for (const detail of details) {
    const nextTitle = extractPhaseTitleFromDetail(detail);
    if (nextTitle && nextTitle !== current.title) {
      if (current.items.length > 0) phases.push(current);
      current = { title: nextTitle, items: [detail] };
    } else {
      current.items.push(detail);
    }
  }
  if (current.items.length > 0) phases.push(current);
  return phases.map((p, idx) => ({
    key: `phase-${idx}-${p.items[0].call.toolCallId}`,
    ...(p.title ? { title: p.title } : {}),
    details: p.items,
  }));
}

function hasNewSignatureId(prevSig: string, nextSig: string): boolean {
  if (!nextSig) return false;
  if (!prevSig) return true;
  const prevSet = new Set(prevSig.split(',').filter(Boolean));
  return nextSig.split(',').filter(Boolean).some((id) => !prevSet.has(id));
}

function renderActionGroupLeadIcon(hasFailure: boolean, hasActive: boolean): ReactNode {
  if (hasFailure) return <AlertCircle size={12} aria-hidden="true" />;
  if (hasActive) return <span className="mbot-pulse-dot" aria-hidden="true" />;
  return null;
}

export interface ActionGroupFoldProps {
  readonly details: readonly StepCallDetail[];
  readonly phaseTitle?: string;
  readonly startedAt?: string;
  readonly pendingSignature?: string;
  readonly defaultExpanded?: boolean;
  readonly testId?: string;
  readonly children: ReactNode;
}

function resolveActiveLiveLabel(details: readonly StepCallDetail[]): string | null {
  const titles = resolveLiveActionTitles(details.map((d) => d.call));
  return titles[0] ?? null;
}

interface ActionGroupViewModel {
  readonly cleanTitle: string | undefined;
  readonly metrics: string;
  readonly hasFailure: boolean;
  readonly hasActive: boolean;
  readonly activeLabel: string | null;
  readonly fullLabel: string;
}

function renderActionGroupText(
  vm: ActionGroupViewModel,
  isOpen: boolean,
  startedAt?: string,
): ReactNode {
  if (vm.activeLabel) {
    return (
      <>
        <AgyShimmerText active={!isOpen} className="mbot-action-group-fold__title">
          <AgyWordDiffText text={vm.activeLabel} animate={!isOpen} />
        </AgyShimmerText>
        <GroupElapsedClock startedAt={startedAt} className="mbot-action-group-fold__elapsed" />
      </>
    );
  }
  if (vm.cleanTitle) {
    return (
      <>
        {vm.hasActive ? (
          <AgyShimmerText active={!isOpen} className="mbot-action-group-fold__title">
            <AgyWordDiffText text={vm.cleanTitle} animate={!isOpen} />
          </AgyShimmerText>
        ) : (
          <span className="mbot-action-group-fold__title">{vm.cleanTitle}</span>
        )}
        {vm.hasActive ? <GroupElapsedClock startedAt={startedAt} className="mbot-action-group-fold__elapsed" /> : null}
      </>
    );
  }
  return <span className="mbot-action-group-fold__label">{vm.metrics}</span>;
}

function translateCommandHeadline(
  key: 'trajectory.commandRunning' | 'trajectory.commandFailed' | 'trajectory.commandRan',
  opts: { summary: string },
): string {
  if (key === 'trajectory.commandRunning') return i18n.t('chat:trajectory.commandRunning', opts);
  if (key === 'trajectory.commandFailed') return i18n.t('chat:trajectory.commandFailed', opts);
  return i18n.t('chat:trajectory.commandRan', opts);
}

function formatSettledCommandsHeadline(details: readonly StepCallDetail[]): string | null {
  const nonPlan = details.filter((d) => d.category !== 'plan');
  if (nonPlan.length !== 1 || nonPlan[0].category !== 'command') return null;
  return resolveCommandTagHeadline(nonPlan[0], translateCommandHeadline);
}

function resolveActionGroupViewModel(
  details: readonly StepCallDetail[],
  phaseTitle: string | undefined,
): ActionGroupViewModel {
  const cleanTitle = phaseTitle?.trim() || undefined;
  const nonPlan = details.filter((d) => d.category !== 'plan');
  const scope = nonPlan.length > 0 ? nonPlan : details;
  const hasActive = scope.some((d) => d.call.status === 'running' || d.call.status === 'pending');
  const hasFailure = scope.length > 0 && scope.every((d) => d.call.status === 'failed');
  const activeLabel = hasActive ? resolveActiveLiveLabel(scope) : null;
  const metrics = !cleanTitle && !activeLabel ? (formatSettledCommandsHeadline(details) ?? formatActionGroupMetrics(details)) : '';
  const fullLabel = activeLabel || cleanTitle || metrics;
  return { cleanTitle, metrics, hasFailure, hasActive, activeLabel, fullLabel };
}

export function ActionGroupFold({
  details, phaseTitle, startedAt, pendingSignature = '',
  defaultExpanded = false, testId = 'action-group-fold', children,
}: ActionGroupFoldProps) {
  const hasPendingPerm = pendingSignature.length > 0;
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(defaultExpanded ? true : null);
  const prevSigRef = useRef(pendingSignature);

  useEffect(() => {
    if (hasNewSignatureId(prevSigRef.current, pendingSignature)) setExpandedOverride(null);
    prevSigRef.current = pendingSignature;
  }, [pendingSignature]);

  if (details.length === 0) return null;
  const isOpen = expandedOverride ?? hasPendingPerm;
  const vm = resolveActionGroupViewModel(details, phaseTitle);
  const triggerClass = `mbot-action-group-fold__trigger${vm.hasFailure ? ' mbot-action-group-fold__trigger--failed' : ''}`;
  const chevronClass = `mbot-action-group-fold__chevron mbot-fold-chevron${isOpen ? ' mbot-fold-chevron--open' : ''}`;

  return (
    <div className="mbot-action-group-fold" data-testid={testId}>
      <button
        type="button" className={triggerClass} data-testid="action-group-fold-trigger"
        data-active-group={vm.hasActive ? 'true' : undefined} aria-expanded={isOpen}
        title={vm.fullLabel} onClick={() => setExpandedOverride(!isOpen)}
      >
        {renderActionGroupLeadIcon(vm.hasFailure, vm.hasActive)}
        {renderActionGroupText(vm, isOpen, startedAt)}
        <ChevronRight size={14} aria-hidden="true" className={chevronClass} />
      </button>
      {isOpen ? (
        <div className="mbot-action-group-fold__body" data-testid="action-group-fold-body">
          {children}
        </div>
      ) : null}
    </div>
  );
}

export type PartitionedToolChunk<T> =
  | { readonly kind: 'steps'; readonly key: string; readonly items: readonly T[] }
  | { readonly kind: 'nested'; readonly key: string; readonly item: T };

/** Splits mixed step/nested-subagent lists into contiguous Level 2 step chunks while keeping nested subagent cards inline. */
export function partitionStepChunks<T>(
  items: readonly T[],
  isNested: (item: T) => boolean,
  getKey: (item: T) => string,
): PartitionedToolChunk<T>[] {
  const chunks: PartitionedToolChunk<T>[] = [];
  let buf: T[] = [];
  const flush = () => {
    if (buf.length === 0) return;
    chunks.push({ kind: 'steps', key: `steps-${getKey(buf[0])}`, items: buf });
    buf = [];
  };
  for (const item of items) {
    if (isNested(item)) {
      flush();
      chunks.push({ kind: 'nested', key: `nested-${getKey(item)}`, item });
    } else {
      buf.push(item);
    }
  }
  flush();
  return chunks;
}
