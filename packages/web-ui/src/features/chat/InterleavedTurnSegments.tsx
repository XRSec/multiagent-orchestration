/**
 * Purpose: Chronological interleaved renderer for thinking, tools, and progress/final text segments within a turn.
 * Context: Shared by ActiveTurnTrajectory (live turn slices) and MessageBubble (persisted historical messages with segments).
 * Exports/Usage: Export InterleavedTurnSegments and InterleavedTurnSegmentsProps from './InterleavedTurnSegments.tsx'.
 * Prerequisites: React 19, ../../types/index.ts, ./trajectoryFold.tsx, ./ThinkingFold.tsx, ./MarkdownContent.tsx, ./interleavedSegments.css.
 */
import { useMemo, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CornerDownRight, HelpCircle } from 'lucide-react';
import { createDaemonClient, DaemonApiError } from '../../api/daemonClient.ts';
import { Badge, showToast } from '../../components/ui/index.ts';
import { i18n } from '../../i18n/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { ManagedHarnessRunRecord, NormalizedToolCall, PermissionTicketRecord, TurnTrajectorySegment } from '../../types/index.ts';
import { extractManagedRunIdFromToolCall } from '../sidebar/sidebarSubagentTree.ts';
import { extractAskQuestionAnswer, extractAskQuestionPreview, isAskQuestionTool } from './askQuestionTimeline.ts';
import { MarkdownContent } from './MarkdownContent.tsx';
import { extractSessionDeepLinks, type SessionDeepLinkChip } from './sessionDeepLinkChips.ts';
import { SubagentAnchorStrip } from './SubagentAnchorStrip.tsx';
import { ThinkingFold } from './ThinkingFold.tsx';
import { ExecutionChainFold, FlatTrajectoryGroups } from './trajectoryFold.tsx';
import { coalesceLiveTurnSegments } from './turnSegmentCoalescer.ts';
import {
  buildPendingTicketsSignature,
  buildTrajectoryGroups,
  summarizeExecutionChain,
  type ExecutionChainSummary,
} from './trajectoryModel.ts';
import './interleavedSegments.css';
import './workbenchLinkChip.css';

export type SegmentPermissionsMap = Record<string, PermissionTicketRecord[] | PermissionTicketRecord>;

export interface InterleavedTurnSegmentsProps {
  segments: readonly TurnTrajectorySegment[];
  toolCallsById: Record<string, NormalizedToolCall>;
  isRunning?: boolean;
  partnerName?: string;
  permissionsByCallId?: SegmentPermissionsMap;
  conversationId?: string;
  threadId?: string | null;
  messageId?: string;
  turnId?: string;
  hasLaterToolsAfterSlice?: boolean;
  compact?: boolean;
  flatTools?: boolean;
  defaultExpandActionGroups?: boolean;
  hideAskInlineSummary?: boolean;
  managedRuns?: readonly ManagedHarnessRunRecord[];
}

function resolveSegmentCalls(
  callIds: readonly string[],
  toolCallsById: Record<string, NormalizedToolCall>,
): NormalizedToolCall[] {
  const calls: NormalizedToolCall[] = [];
  for (const id of callIds) {
    const call = toolCallsById[id];
    if (call) calls.push(call);
  }
  return calls;
}

function normalizePermissionsForCalls(
  calls: readonly NormalizedToolCall[],
  permissionsByCallId?: SegmentPermissionsMap,
): Record<string, PermissionTicketRecord[]> {
  if (!permissionsByCallId) return {};
  const result: Record<string, PermissionTicketRecord[]> = {};
  for (const call of calls) {
    const entry = permissionsByCallId[call.toolCallId];
    if (!entry) continue;
    result[call.toolCallId] = Array.isArray(entry) ? entry : [entry];
  }
  return result;
}

function hasSubsequentToolsSegment(
  segments: readonly TurnTrajectorySegment[],
  currentIdx: number,
  toolCallsById: Record<string, NormalizedToolCall>,
  hasLaterToolsAfterSlice?: boolean,
): boolean {
  if (hasLaterToolsAfterSlice) return true;
  for (let i = currentIdx + 1; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.kind === 'tools' && resolveSegmentCalls(seg.callIds, toolCallsById).length > 0) {
      return true;
    }
  }
  return false;
}

function buildSegmentFoldSummary(calls: readonly NormalizedToolCall[]): ExecutionChainSummary {
  const summary = summarizeExecutionChain(calls);
  const askPreviews = calls
    .map((c) => extractAskQuestionPreview(c))
    .filter((p): p is string => Boolean(p));
  if (askPreviews.length === 0) return summary;
  const allAsk = calls.every((c) => isAskQuestionTool(c));
  const label = allAsk
    ? i18n.t('chat:trajectory.askLabel', { preview: askPreviews[0] })
    : i18n.t('chat:trajectory.askWithSummary', { summary: summary.label, preview: askPreviews[0] });
  return { ...summary, label };
}

function collectSegmentSessionLinks(
  calls: readonly NormalizedToolCall[],
  currentConversationId?: string,
): SessionDeepLinkChip[] {
  const seen = new Set<string>();
  const chips: SessionDeepLinkChip[] = [];
  for (const call of calls) {
    for (const chip of extractSessionDeepLinks(call, { excludeConversationId: currentConversationId })) {
      if (seen.has(chip.conversationId)) continue;
      seen.add(chip.conversationId);
      chips.push(chip);
    }
  }
  return chips;
}

export function filterChipsByKnownConversations(
  chips: readonly SessionDeepLinkChip[],
  conversations: readonly { readonly id: string }[],
): SessionDeepLinkChip[] {
  if (conversations.length === 0) return [...chips];
  const known = new Set(conversations.map((c) => c.id));
  return chips.filter((chip) => known.has(chip.conversationId));
}

async function checkRemoteConversationExists(baseUrl: string, conversationId: string): Promise<boolean> {
  try {
    await createDaemonClient(baseUrl).getConversation(conversationId);
    return true;
  } catch (err) {
    if (err instanceof DaemonApiError && err.status === 404) return false;
    return true;
  }
}

export async function openSessionDeepLinkChip(
  conversationId: string,
  deps?: { verifyConversationExists?: (id: string) => Promise<boolean> },
): Promise<boolean> {
  const state = daemonStore.getState();
  if (state.conversations.length > 0 && !state.conversations.some((c) => c.id === conversationId)) {
    showToast({ kind: 'warning', title: i18n.t('chat:deepLink.sessionNotFound'), detail: conversationId });
    return false;
  }
  const verifier = deps?.verifyConversationExists
    ?? (state.daemonBaseUrl ? (id: string) => checkRemoteConversationExists(state.daemonBaseUrl, id) : null);
  if (verifier && !(await verifier(conversationId))) {
    showToast({ kind: 'warning', title: i18n.t('chat:deepLink.sessionNotFound'), detail: conversationId });
    return false;
  }
  if (daemonStore.getState().activeNav !== 'chat') daemonStore.setActiveNav('chat');
  await daemonStore.selectConversation(conversationId);
  return true;
}

export function handleSessionChipClick(event: MouseEvent<HTMLAnchorElement>, conversationId: string): void {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  void openSessionDeepLinkChip(conversationId);
}

function AskQuestionInlineSummary({
  calls,
  showPreviewWhenNoAnswer,
}: {
  calls: readonly NormalizedToolCall[];
  showPreviewWhenNoAnswer: boolean;
}) {
  const items = calls
    .filter((c) => isAskQuestionTool(c))
    .map((c) => ({
      callId: c.toolCallId,
      preview: extractAskQuestionPreview(c),
      answer: extractAskQuestionAnswer(c),
    }))
    .filter((item) => Boolean(item.answer) || (showPreviewWhenNoAnswer && Boolean(item.preview)));

  if (items.length === 0) return null;
  return (
    <div className="mbot-trajectory__meta-pills" data-testid="ask-question-inline-list" style={{ flexWrap: 'wrap' }}>
      {items.map((item) => (
        <div key={`ask-${item.callId}`} className="mbot-step-row__label" data-testid="ask-question-inline-row">
          <HelpCircle size={12} aria-hidden="true" />
          {item.preview ? <span className="mbot-step-row__name" data-testid="ask-question-preview">{item.preview}</span> : null}
          {item.answer ? <Badge tone="ok" size="xs" data-testid="ask-question-answer">{item.answer}</Badge> : null}
        </div>
      ))}
    </div>
  );
}

function SessionDeepLinksStrip({
  calls,
  currentConversationId,
}: {
  calls: readonly NormalizedToolCall[];
  currentConversationId?: string;
}) {
  const { t } = useTranslation('chat');
  const rawChips = useMemo(
    () => collectSegmentSessionLinks(calls, currentConversationId),
    [calls, currentConversationId],
  );
  const visibleIdsKey = useDaemonStore((s) => {
    if (rawChips.length === 0) return '';
    if (s.conversations.length === 0) return rawChips.map((c) => c.conversationId).join('\0');
    const known = new Set(s.conversations.map((c) => c.id));
    return rawChips.filter((c) => known.has(c.conversationId)).map((c) => c.conversationId).join('\0');
  });
  const chips = useMemo(() => {
    if (rawChips.length === 0 || !visibleIdsKey) return [];
    const visible = new Set(visibleIdsKey.split('\0'));
    return rawChips.filter((c) => visible.has(c.conversationId));
  }, [rawChips, visibleIdsKey]);
  if (chips.length === 0) return null;
  return (
    <div className="mbot-trajectory__meta-pills" data-testid="session-deeplink-strip" style={{ flexWrap: 'wrap' }}>
      {chips.map((chip) => (
        <a
          key={`sess-chip-${chip.conversationId}`}
          href={chip.href}
          className="mbot-workbench-link-chip"
          data-testid="session-deeplink-chip"
          data-conversation-id={chip.conversationId}
          title={chip.href}
          onClick={(e) => handleSessionChipClick(e, chip.conversationId)}
        >
          <span className="mbot-workbench-link-chip__icon"><CornerDownRight size={12} aria-hidden="true" /></span>
          <span className="mbot-workbench-link-chip__label">{chip.label}</span>
          <span className="mbot-workbench-link-chip__kind">{t('deepLink.sessionKind')}</span>
        </a>
      ))}
    </div>
  );
}

function findToolSegmentIndexForRun(
  segments: readonly TurnTrajectorySegment[],
  toolCallsById: Record<string, NormalizedToolCall>,
  run: ManagedHarnessRunRecord,
): number {
  let lastToolsIdx = -1;
  let windowToolsIdx = -1;
  const runMs = Date.parse(run.startedAt);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.kind !== 'tools') continue;
    lastToolsIdx = i;
    if (seg.callIds.some((id) => {
      const call = toolCallsById[id];
      return Boolean(call && extractManagedRunIdFromToolCall(call) === run.runId);
    })) return i;
    const segMs = Date.parse(seg.startedAt);
    if (Number.isFinite(runMs) && Number.isFinite(segMs) && segMs <= runMs) windowToolsIdx = i;
  }
  return windowToolsIdx >= 0 ? windowToolsIdx : lastToolsIdx;
}

export function partitionManagedRunsBySegment(
  segments: readonly TurnTrajectorySegment[],
  toolCallsById: Record<string, NormalizedToolCall>,
  managedRuns?: readonly ManagedHarnessRunRecord[],
): { bySegIdx: Record<number, ManagedHarnessRunRecord[]>; unmatched: ManagedHarnessRunRecord[] } {
  const bySegIdx: Record<number, ManagedHarnessRunRecord[]> = {};
  const unmatched: ManagedHarnessRunRecord[] = [];
  if (!managedRuns || managedRuns.length === 0) return { bySegIdx, unmatched };
  for (const run of managedRuns) {
    const idx = findToolSegmentIndexForRun(segments, toolCallsById, run);
    if (idx < 0) unmatched.push(run);
    else (bySegIdx[idx] ??= []).push(run);
  }
  return { bySegIdx, unmatched };
}

function buildFlatGroupsNode(
  calls: readonly NormalizedToolCall[],
  slicePerms: Record<string, PermissionTicketRecord[]>,
  segment: Extract<TurnTrajectorySegment, { kind: 'tools' }>,
  props: InterleavedTurnSegmentsProps,
): ReactNode {
  return (
    <FlatTrajectoryGroups
      groups={buildTrajectoryGroups(calls)}
      permissionsByCallId={slicePerms}
      partnerName={props.partnerName}
      conversationId={props.conversationId}
      threadId={props.threadId ?? null}
      messageId={props.messageId}
      turnId={props.turnId}
      startedAt={segment.startedAt}
      updatedAt={segment.updatedAt}
      grouped={props.flatTools}
      defaultExpandActionGroups={props.defaultExpandActionGroups}
    />
  );
}

function renderToolsSegment(
  segment: Extract<TurnTrajectorySegment, { kind: 'tools' }>,
  idx: number,
  props: InterleavedTurnSegmentsProps,
  segmentManagedRuns: readonly ManagedHarnessRunRecord[],
): ReactNode {
  const calls = resolveSegmentCalls(segment.callIds, props.toolCallsById);
  if (calls.length === 0 && segmentManagedRuns.length === 0) return null;
  const slicePerms = normalizePermissionsForCalls(calls, props.permissionsByCallId);
  const flatGroupsNode = calls.length > 0 ? buildFlatGroupsNode(calls, slicePerms, segment, props) : null;
  const managedStrip = segmentManagedRuns.length > 0 ? (
    <SubagentAnchorStrip
      calls={[]} managedRuns={segmentManagedRuns} conversationId={props.conversationId}
      threadId={props.threadId ?? null} messageId={props.messageId} turnId={props.turnId} partnerName={props.partnerName}
    />
  ) : null;
  if (props.flatTools) {
    return (
      <div key={`seg-tools-${idx}-${segment.startedAt}`} className="mbot-trajectory mbot-trajectory--flat" data-testid={`segment-execution-chain-${idx}`}>
        {flatGroupsNode}
        {managedStrip}
        {!props.hideAskInlineSummary ? <AskQuestionInlineSummary calls={calls} showPreviewWhenNoAnswer /> : null}
        <SessionDeepLinksStrip calls={calls} currentConversationId={props.conversationId} />
      </div>
    );
  }
  const summary = buildSegmentFoldSummary(calls);
  const pendingSignature = buildPendingTicketsSignature(slicePerms);
  return (
    <div key={`seg-tools-${idx}-${segment.startedAt}`} className="mbot-trajectory">
      {flatGroupsNode ? (
        <ExecutionChainFold
          summary={summary}
          pendingSignature={pendingSignature}
          testId={`segment-execution-chain-${idx}`}
          triggerTestId={`segment-execution-chain-trigger-${idx}`}
        >
          {flatGroupsNode}
        </ExecutionChainFold>
      ) : null}
      {managedStrip}
      {!props.hideAskInlineSummary ? <AskQuestionInlineSummary calls={calls} showPreviewWhenNoAnswer={false} /> : null}
      <SessionDeepLinksStrip calls={calls} currentConversationId={props.conversationId} />
    </div>
  );
}

function renderTextSegment(
  segment: Extract<TurnTrajectorySegment, { kind: 'text' }>,
  idx: number,
  isProgress: boolean,
  isStreaming: boolean,
): ReactNode {
  const text = segment.text.replace(/^\s*NO_REPLY(?![a-z0-9_])\s*/, '');
  const trimmed = text.trim();
  if (!trimmed || trimmed === 'NO_REPLY') return null;
  if (isProgress) {
    return (
      <div
        key={`seg-text-${idx}-${segment.startedAt}`}
        className="mbot-msg-bubble mbot-msg-bubble--progress"
        data-segment-role="progress"
      >
        <MarkdownContent content={text} streaming={isStreaming} />
      </div>
    );
  }
  return (
    <div
      key={`seg-text-${idx}-${segment.startedAt}`}
      className="mbot-msg-bubble mbot-msg-bubble--partner"
      data-segment-role="final"
    >
      <MarkdownContent content={text} streaming={isStreaming} />
    </div>
  );
}

function renderThinkingSegment(
  segment: Extract<TurnTrajectorySegment, { kind: 'thinking' }>,
  idx: number,
  isStreamingThinking: boolean,
): ReactNode {
  if (!segment.text.trim()) return null;
  return (
    <div key={`seg-thinking-${idx}-${segment.startedAt}`} className="mbot-trajectory">
      <ThinkingFold
        thinkingBuffer={segment.text}
        isStreamingThinking={isStreamingThinking}
        startedAt={segment.startedAt}
        updatedAt={segment.updatedAt}
      />
    </div>
  );
}

function renderInterleavedSegment(
  seg: TurnTrajectorySegment,
  idx: number,
  props: InterleavedTurnSegmentsProps,
  segmentManagedRuns: readonly ManagedHarnessRunRecord[],
): ReactNode {
  const { segments, toolCallsById, isRunning = false, hasLaterToolsAfterSlice } = props;
  if (seg.kind === 'tools') return renderToolsSegment(seg, idx, props, segmentManagedRuns);
  const isTrailing = Boolean(isRunning && idx === segments.length - 1);
  if (seg.kind === 'thinking') return renderThinkingSegment(seg, idx, isTrailing);
  const isProgress = Boolean(props.flatTools && !isRunning) || hasSubsequentToolsSegment(segments, idx, toolCallsById, hasLaterToolsAfterSlice);
  return renderTextSegment(seg, idx, isProgress, isTrailing);
}

export function InterleavedTurnSegments(props: InterleavedTurnSegmentsProps) {
  const { segments, compact = false, flatTools = false } = props;
  const effectiveSegments = flatTools ? coalesceLiveTurnSegments(segments, props.toolCallsById) : segments;
  const { bySegIdx, unmatched } = partitionManagedRunsBySegment(effectiveSegments, props.toolCallsById, props.managedRuns);
  const nodes: ReactNode[] = [];

  for (let idx = 0; idx < effectiveSegments.length; idx += 1) {
    const node = renderInterleavedSegment(
      effectiveSegments[idx],
      idx,
      { ...props, segments: effectiveSegments },
      bySegIdx[idx] ?? [],
    );
    if (node) nodes.push(node);
  }
  if (unmatched.length > 0) {
    nodes.push(
      <SubagentAnchorStrip
        key="seg-managed-unmatched"
        calls={[]} managedRuns={unmatched} conversationId={props.conversationId}
        threadId={props.threadId ?? null} messageId={props.messageId} turnId={props.turnId} partnerName={props.partnerName}
      />,
    );
  }

  if (nodes.length === 0) return null;
  return (
    <div className={`mbot-interleaved-segments${compact ? ' mbot-interleaved-segments--compact' : ''}`} data-testid="interleaved-turn-segments">
      {nodes}
    </div>
  );
}
