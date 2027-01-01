/**
 * Purpose: Chat-aligned Subagent route & column view with clamped user prompt bubble, partner meta header, collapsible execution steps, and frameless prose.
 * Context: Renders inside ChatTimelinePane (routeMode) or cascading columns; reads reactive state from daemonStore and live Claude JSONL sync.
 * Exports/Usage: Export SubagentColumnPane and SubagentColumnPaneProps from './SubagentColumnPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../store/subagentPaneSelectors.ts, ./SubagentConversationPrimitives.tsx.
 */
import { useEffect, useMemo, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Link2, RefreshCw, X } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import {
  cacheHydratedSubagentLineage,
  resolveHydratedNestedSubagent,
} from '../../api/subagentSessionClient.ts';
import { Badge, Button, showToast } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  childToolCallToNormalized,
  countNestedSubagents,
  isNestedSubagentChild,
  resolveLiveOrPersistedSubagent,
} from '../../store/subagentPaneSelectors.ts';
import { toScopeKey, type SubagentChildToolCall, type SubagentPaneEntry, type SubagentTrajectory } from '../../types/index.ts';
import { copyTextToClipboard } from '../../utils/clipboard.ts';
import { buildMbotChatProtocolUrl } from '../../utils/mbotProtocol.ts';
import { partitionStepChunks } from '../chat/ActionGroupFold.tsx';
import { MarkdownContent } from '../chat/MarkdownContent.tsx';
import { extractTrajectoryRef } from '../chat/SettledExecutionSummary.tsx';
import { resolveSubagentStatusLabel, statusToBadgeTone } from '../chat/SubagentNestedTrace.tsx';
import { ThinkingFold } from '../chat/ThinkingFold.tsx';
import { PhaseStepsFoldList } from '../chat/trajectoryFold.tsx';
import { getPartnerAvatarStyle, getPartnerInitials } from '../chat/TrajectoryTree.tsx';
import { describeStepCall, describeSubagentCall, formatToolOutputPreview } from '../chat/trajectoryModel.ts';
import { CompanionSubagentView } from './CompanionSubagentView.tsx';
import { ManagedHarnessColumnView } from './ManagedHarnessColumnView.tsx';
import { BgTaskStallBadge } from '../workspace-hub/BgTaskStallBadge.tsx';
import {
  SubagentPartnerMetaRow,
  SubagentPromptMessage,
  SubagentStepsCollapsible,
} from './SubagentConversationPrimitives.tsx';
import { SubagentPaneResizer } from './SubagentPaneResizer.tsx';
import { SubagentStatusBar } from './SubagentStatusBar.tsx';
import {
  buildUnifiedSubagentLiveSync,
  isAgySubagentCandidate,
  useAgySubagentLiveSync,
  type UnifiedSubagentLiveSync,
  type UseAgySubagentLiveSyncResult,
} from './useAgySubagentLiveSync.ts';
import { useClaudeCliSubagentLiveSync, type UseClaudeCliSubagentLiveSyncResult } from './useClaudeCliSubagentLiveSync.ts';
import './subagentColumns.css';

export interface SubagentColumnPaneProps {
  entry: SubagentPaneEntry;
  allPanes: readonly SubagentPaneEntry[];
  paneWidth: number;
  paneRef?: RefObject<HTMLElement | null>;
  routeMode?: boolean;
}

function resolveHarnessLabel(modelLabel?: string | null): string {
  const lower = (modelLabel ?? '').toLowerCase();
  if (lower.includes('claude') || lower.includes('sonnet') || lower.includes('opus') || lower.includes('haiku')) return 'Claude Code';
  if (lower.includes('gemini') || lower.includes('flash') || lower.includes('hydrogen') || lower.includes('agy')) return 'Antigravity';
  return 'Subagent';
}

function handleCopySubagentLink(entry: SubagentPaneEntry): void {
  const toolCallId = entry.pathToolCallIds[entry.pathToolCallIds.length - 1] ?? entry.rootToolCallId;
  const url = buildMbotChatProtocolUrl({
    conversationId: entry.conversationId,
    threadId: entry.threadId,
    subagentToolCallId: toolCallId,
    managedRunId: entry.managedRunId,
    isCompanion: entry.kind === 'companion',
    kind: entry.kind,
  });
  void copyTextToClipboard(url).then((ok) => {
    if (ok) showToast({ kind: 'success', title: i18n.t('workspace:subagent.copiedLinkToast') });
  });
}

function LegacyColumnHeader({
  entry,
  modelLabel,
  status,
  liveSync,
  onClose,
}: {
  entry: SubagentPaneEntry;
  modelLabel?: string | null;
  status: string;
  liveSync: UnifiedSubagentLiveSync;
  onClose: () => void;
}) {
  const { t } = useTranslation('workspace');
  const depthText = entry.depth === 1 ? t('subagent.depthLabelRoot') : t('subagent.depthLabelLevel', { depth: entry.depth });
  const sourceLabel = liveSync.sourceLabel;
  return (
    <header className="mbot-subagent-pane__header">
      <div className="mbot-subagent-pane__title-wrap">
        <Badge tone="info" size="xs">{depthText}</Badge>
        <span className="mbot-subagent-pane__role" title={entry.roleLabel}>{entry.roleLabel}</span>
        {modelLabel ? <Badge tone="outline" size="xs" mono>{modelLabel}</Badge> : null}
        <Badge tone={statusToBadgeTone(status)} size="xs">{resolveSubagentStatusLabel(status)}</Badge>
        {sourceLabel ? <span className="mbot-subagent-pane__source-pill">{sourceLabel}</span> : null}
      </div>
      <div className="mbot-subagent-pane__header-actions">
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={t('subagent.copyLinkAria')}
          title={t('subagent.copyLinkAria')}
          data-testid="subagent-col-copy-link"
          onClick={() => handleCopySubagentLink(entry)}
        >
          <Link2 size={14} />
        </Button>
        {liveSync.active ? (
          <Button variant="ghost" size="sm" iconOnly aria-label={liveSync.refreshLabel} title={liveSync.refreshLabel} onClick={liveSync.refreshNow}>
            <RefreshCw size={14} className={liveSync.refreshing ? 'mbot-subagent-pane__refresh-spin' : undefined} />
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" iconOnly aria-label={t('subagent.closePaneAria', { label: depthText })} onClick={onClose}>
          <X size={15} />
        </Button>
      </div>
    </header>
  );
}

function buildNestedSubagentEntry(tool: SubagentChildToolCall, parentEntry: SubagentPaneEntry, roleLabel: string, modelLabel?: string): SubagentPaneEntry {
  return {
    paneId: `${parentEntry.paneId}:${tool.toolCallId}`,
    conversationId: parentEntry.conversationId,
    threadId: parentEntry.threadId,
    ...(parentEntry.messageId ? { messageId: parentEntry.messageId } : {}),
    ...(parentEntry.turnId ? { turnId: parentEntry.turnId } : {}),
    rootToolCallId: parentEntry.rootToolCallId,
    pathToolCallIds: [...parentEntry.pathToolCallIds, tool.toolCallId],
    depth: parentEntry.depth + 1,
    roleLabel,
    ...(modelLabel ? { modelLabel } : {}),
  };
}

function resolveNestedCardLabels(tool: SubagentChildToolCall, parentDepth: number, isSelectedChild: boolean) {
  return {
    childCount: tool.subagent?.toolCalls?.length ?? 0,
    nestedCount: countNestedSubagents(tool.subagent),
    roleLabel: tool.subagent?.subagentType || tool.toolName || tool.canonicalName,
    modelLabel: tool.subagent?.model,
    status: tool.subagent?.status ?? tool.status,
    ctaLabel: isSelectedChild ? i18n.t('workspace:subagent.viewingChild') : i18n.t('workspace:subagent.enterLevel', { level: parentDepth + 1 }),
  };
}

function NestedSubagentPaneCard({
  tool,
  parentEntry,
  isSelectedChild,
}: {
  tool: SubagentChildToolCall;
  parentEntry: SubagentPaneEntry;
  isSelectedChild: boolean;
}) {
  const { t } = useTranslation('workspace');
  const info = resolveNestedCardLabels(tool, parentEntry.depth, isSelectedChild);

  return (
    <button
      type="button"
      className={`mbot-subagent-pane__nested-card${isSelectedChild ? ' mbot-subagent-pane__nested-card--active' : ''}`}
      data-testid="nested-subagent-card"
      onClick={() => daemonStore.openSubagentPane(buildNestedSubagentEntry(tool, parentEntry, info.roleLabel, info.modelLabel))}
    >
      <div className="mbot-subagent-pane__nested-head">
        <span className="mbot-subagent-pane__nested-left">
          <Badge tone="info" size="xs">{info.roleLabel}</Badge>
          {info.modelLabel ? <Badge tone="outline" size="xs" mono>{info.modelLabel}</Badge> : null}
          {info.childCount > 0 ? <Badge tone="neutral" size="xs">{t('subagent.toolStepsCount', { count: info.childCount })}</Badge> : null}
          {info.nestedCount > 0 ? <Badge tone="thinking" size="xs">{t('subagent.nestedSubagentsCount', { count: info.nestedCount })}</Badge> : null}
        </span>
        <span className="mbot-subagent-pane__nested-right">
          <Badge tone={statusToBadgeTone(info.status)} size="xs">{resolveSubagentStatusLabel(info.status)}</Badge>
          <span className="mbot-subagent-pane__nested-cta">
            <span>{info.ctaLabel}</span>
            <ArrowRight size={11} aria-hidden="true" />
          </span>
        </span>
      </div>
      {tool.subagent?.description ? <div className="mbot-subagent-anchor__preview">{tool.subagent.description}</div> : null}
    </button>
  );
}

function PaneChildToolsFold(p: {
  toolCalls: readonly SubagentChildToolCall[]; parentEntry: SubagentPaneEntry; nextPane: SubagentPaneEntry | undefined;
  isRunning: boolean; thinkingNode: ReactNode; hasThinking: boolean; suppressWorkingIndicator: boolean;
  startedAt?: string; durationMs?: number;
}) {
  const { toolCalls, parentEntry, nextPane, isRunning, thinkingNode, hasThinking, suppressWorkingIndicator, startedAt, durationMs } = p;
  const normalizedCalls = toolCalls.map(childToolCallToNormalized);
  const nestedCount = toolCalls.filter(isNestedSubagentChild).length;
  const hasFailure = toolCalls.some((t) => (t.subagent?.status ?? t.status) === 'failed');
  const indexed = toolCalls.map((tool, idx) => ({ tool, detail: describeStepCall(normalizedCalls[idx]) }));
  const chunks = partitionStepChunks(indexed, (it) => isNestedSubagentChild(it.tool), (it) => it.tool.toolCallId);

  return (
    <SubagentStepsCollapsible
      calls={normalizedCalls} isRunning={isRunning} hasThinking={hasThinking}
      suppressWorkingIndicator={suppressWorkingIndicator} durationMs={durationMs} startedAt={startedAt}
      nestedCount={nestedCount} hasFailure={hasFailure} thinkingNode={thinkingNode}
    >
      {chunks.map((chunk) =>
        chunk.kind === 'nested' ? (
          <NestedSubagentPaneCard key={chunk.key} tool={chunk.item.tool} parentEntry={parentEntry} isSelectedChild={nextPane?.pathToolCallIds[parentEntry.depth] === chunk.item.tool.toolCallId} />
        ) : (
          <PhaseStepsFoldList
            key={chunk.key} details={chunk.items.map((it) => it.detail)} conversationId={parentEntry.conversationId}
            startedAt={startedAt} listClassName="mbot-subagent-pane__tools"
          />
        ),
      )}
    </SubagentStepsCollapsible>
  );
}

interface PaneBodyProps {
  entry: SubagentPaneEntry;
  nextPane: SubagentPaneEntry | undefined;
  hasTarget: boolean;
  effectiveSubagent: SubagentTrajectory | null;
  liveSync: UnifiedSubagentLiveSync;
  isLive: boolean;
  promptText: string;
  finalOutput: string;
  modelLabel: string | null;
  status: string;
  durationMs?: number;
}

function renderLiveRefreshButton(liveSync: UnifiedSubagentLiveSync) {
  if (!liveSync.active) return null;
  return (
    <button type="button" className="mbot-subagent-meta-refresh" aria-label={liveSync.refreshLabel} title={liveSync.refreshLabel} onClick={liveSync.refreshNow}>
      <RefreshCw size={12} className={liveSync.refreshing ? 'mbot-subagent-pane__refresh-spin' : undefined} />
    </button>
  );
}

function isStreamingThought(isLive: boolean, status: string, finalOutput: string, toolCount: number): boolean {
  return isLive && (status === 'running' || status === 'pending') && !finalOutput && toolCount === 0;
}

function PaneLoadingNotice({ show, text }: { show: boolean; text: string }) {
  if (!show) return null;
  return (
    <div className="mbot-subagent-pane__loading" role="status">
      <RefreshCw size={13} className="mbot-subagent-pane__refresh-spin" aria-hidden="true" />
      <span>{text}</span>
    </div>
  );
}

function isShowLiveLoading(liveSync: UnifiedSubagentLiveSync, finalOutput: string, toolCount: number): boolean {
  return liveSync.active && liveSync.loading && !finalOutput && toolCount === 0;
}

function buildPaneThinkingState(p: PaneBodyProps, toolCount: number) {
  const { effectiveSubagent, isLive, status, finalOutput, durationMs, modelLabel } = p;
  const thinkingText = effectiveSubagent?.thinking ?? '';
  const hasThinking = Boolean(thinkingText.trim());
  const suppressWorking = hasThinking && isStreamingThought(isLive, status, finalOutput, toolCount);
  const thinkingNode = hasThinking ? (
    <ThinkingFold
      thinkingBuffer={thinkingText} isStreamingThinking={suppressWorking}
      startedAt={effectiveSubagent?.startedAt} updatedAt={effectiveSubagent?.completedAt}
      durationMs={durationMs} model={modelLabel ?? undefined}
    />
  ) : null;
  return { hasThinking, suppressWorking, thinkingNode };
}

function PaneBodyContent(p: PaneBodyProps) {
  const { t } = useTranslation('workspace');
  const { entry, nextPane, hasTarget, effectiveSubagent, liveSync, promptText, finalOutput, modelLabel, status, durationMs } = p;
  const toolCalls = effectiveSubagent?.toolCalls ?? [];
  const showLiveLoading = isShowLiveLoading(liveSync, finalOutput, toolCalls.length);
  if (!hasTarget && !effectiveSubagent && !showLiveLoading) {
    return <div className="mbot-subagent-pane__empty">{t('subagent.unavailable')}</div>;
  }
  const { hasThinking, suppressWorking, thinkingNode } = buildPaneThinkingState(p, toolCalls.length);
  return (
    <div className="mbot-subagent-chat-col">
      <SubagentPromptMessage prompt={promptText} />
      <article className="mbot-msg-row mbot-msg-row--partner">
        <div className="mbot-avatar" style={getPartnerAvatarStyle(entry.roleLabel)} aria-hidden="true">{getPartnerInitials(entry.roleLabel)}</div>
        <div className="mbot-msg-body">
          <SubagentPartnerMetaRow roleLabel={entry.roleLabel} status={status} statusLabel={resolveSubagentStatusLabel(status)} metaItems={[modelLabel, liveSync.sourceLabel]} action={renderLiveRefreshButton(liveSync)} />
          <PaneLoadingNotice show={showLiveLoading} text={liveSync.loadingText} />
          <div className="mbot-trajectory">
            <PaneChildToolsFold
              toolCalls={toolCalls} parentEntry={entry} nextPane={nextPane}
              isRunning={status === 'running' || status === 'pending'}
              thinkingNode={thinkingNode} hasThinking={hasThinking}
              suppressWorkingIndicator={suppressWorking}
              startedAt={effectiveSubagent?.startedAt} durationMs={durationMs}
            />
          </div>
          {finalOutput ? <div className="mbot-msg-bubble mbot-msg-bubble--partner"><MarkdownContent content={finalOutput} /></div> : null}
        </div>
      </article>
    </div>
  );
}

function pickFirstString(...values: Array<string | null | undefined>): string {
  for (const val of values) {
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return '';
}

function resolveEffectivePaneSubagent(
  claudeSync: UseClaudeCliSubagentLiveSyncResult,
  agySync: UseAgySubagentLiveSyncResult,
  agyEligible: boolean,
  fallback: SubagentTrajectory | null,
): SubagentTrajectory | null {
  if (claudeSync.isClaudeCandidate) return claudeSync.mergedSubagent ?? fallback;
  if (agyEligible) return agySync.mergedSubagent ?? fallback;
  return fallback;
}

function buildPaneOutputFields(params: {
  entry: SubagentPaneEntry;
  resolvedCall: ReturnType<typeof resolveLiveOrPersistedSubagent>['call'];
  effectiveSubagent: SubagentTrajectory | null;
  liveSync: UnifiedSubagentLiveSync;
  livePrompt?: string;
  isLive: boolean;
}) {
  const { entry, resolvedCall, effectiveSubagent, liveSync, livePrompt, isLive } = params;
  const callSummary = resolvedCall ? describeSubagentCall(resolvedCall) : null;
  const callOut = resolvedCall ? formatToolOutputPreview(resolvedCall.output, 12000) : '';
  return {
    hasTarget: Boolean(resolvedCall),
    effectiveSubagent,
    liveSync,
    isLive,
    promptText: pickFirstString(livePrompt, effectiveSubagent?.prompt, effectiveSubagent?.description, callSummary?.promptPreview),
    finalOutput: pickFirstString(effectiveSubagent?.finalOutput, callOut),
    modelLabel: pickFirstString(effectiveSubagent?.model, entry.modelLabel, callSummary?.modelLabel) || null,
    status: effectiveSubagent?.status ?? resolvedCall?.status ?? (isLive ? 'running' : 'completed'),
    durationMs: effectiveSubagent?.durationMs ?? callSummary?.durationMs,
  };
}

function useResolvedSubagentEntry(entry: SubagentPaneEntry) {
  const scopeKey = toScopeKey(entry.conversationId, entry.threadId ?? null);
  const scopeTurns = useDaemonStore((state) => state.activeTurnsByScope[scopeKey]);
  const scopeMessages = useDaemonStore((state) => state.messagesByScope[scopeKey]);
  const storeResolved = useMemo(() => resolveLiveOrPersistedSubagent(daemonStore.getState(), entry), [scopeTurns, scopeMessages, entry]);
  if (storeResolved.call || storeResolved.subagent) return storeResolved;
  const nested = resolveHydratedNestedSubagent(entry);
  return nested ? { call: nested.call, subagent: nested.subagent, isLive: false } : storeResolved;
}

function useSubagentPaneModel(entry: SubagentPaneEntry) {
  const daemonBaseUrl = useDaemonStore((state) => state.daemonBaseUrl);
  const scopeKey = toScopeKey(entry.conversationId, entry.threadId ?? null);
  const scopeMessages = useDaemonStore((state) => state.messagesByScope[scopeKey]);
  const conversationCwd = useDaemonStore((state) => state.conversations.find((c) => c.id === entry.conversationId)?.cwd);
  const resolved = useResolvedSubagentEntry(entry);
  const parentMessage = useMemo(() => (entry.messageId ? scopeMessages?.find((m) => m.id === entry.messageId) : undefined), [scopeMessages, entry.messageId]);
  const parentRef = useMemo(() => extractTrajectoryRef(parentMessage?.meta), [parentMessage?.meta]);
  const claudeSync = useClaudeCliSubagentLiveSync({ baseUrl: daemonBaseUrl, cwd: conversationCwd, call: resolved.call, subagent: resolved.subagent });
  const agyEligible = !claudeSync.isClaudeCandidate && isAgySubagentCandidate(resolved.subagent, resolved.call);
  const toolCallId = entry.pathToolCallIds[entry.pathToolCallIds.length - 1] ?? entry.rootToolCallId;
  const agySync = useAgySubagentLiveSync({
    baseUrl: daemonBaseUrl, conversationId: entry.conversationId, messageId: parentMessage?.id ?? entry.messageId,
    parentExternalSessionId: parentRef?.harness === 'agy' ? parentRef.externalSessionId : undefined,
    agyAccountId: parentRef?.agyAccountId, call: resolved.call, subagent: resolved.subagent,
    roleLabel: entry.roleLabel, toolCallId, enabled: agyEligible,
  });
  const effectiveSubagent = resolveEffectivePaneSubagent(claudeSync, agySync, agyEligible, resolved.subagent);
  useEffect(() => { cacheHydratedSubagentLineage(entry, effectiveSubagent); }, [entry, effectiveSubagent]);
  const liveSync = useMemo(() => buildUnifiedSubagentLiveSync(claudeSync, agySync, agyEligible), [claudeSync, agySync, agyEligible]);
  const livePrompt = pickFirstString(claudeSync.snapshot?.prompt, agySync.snapshot?.prompt) || undefined;
  const isTerminalStatus = effectiveSubagent?.status === 'completed' || effectiveSubagent?.status === 'failed';
  return {
    ...buildPaneOutputFields({
      entry, resolvedCall: resolved.call, effectiveSubagent, liveSync, livePrompt,
      isLive: isTerminalStatus ? false : (resolved.isLive || liveSync.isLikelyRunning),
    }),
    activeBgTasks: agySync.snapshot?.activeBgTasks,
  };
}

async function forceStopEntryScope(entry: SubagentPaneEntry): Promise<void> {
  if (entry.managedRunId) { await daemonStore.abortManagedHarness(entry.managedRunId); return; }
  const turns = daemonStore.getState().activeTurnsByScope[toScopeKey(entry.conversationId, entry.threadId ?? null)] ?? {};
  const ids = [...new Set(Object.values(turns).map((t) => t.daemonSessionId).filter(Boolean))];
  await Promise.all(ids.map((id) => daemonStore.abortSession(id)));
}

function LegacySubagentColumnContent({
  entry,
  allPanes,
  routeMode,
  onClose,
}: {
  entry: SubagentPaneEntry;
  allPanes: readonly SubagentPaneEntry[];
  routeMode: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation('workspace');
  const vm = useSubagentPaneModel(entry);
  const nextPane = allPanes.find((p) => p.depth === entry.depth + 1);

  return (
    <>
      {!routeMode ? <LegacyColumnHeader entry={entry} modelLabel={vm.modelLabel} status={vm.status} liveSync={vm.liveSync} onClose={onClose} /> : null}
      <BgTaskStallBadge tasks={vm.activeBgTasks} onForceStop={() => forceStopEntryScope(entry)} />
      <div className="mbot-subagent-pane__scroll">
        <PaneBodyContent
          entry={entry} nextPane={nextPane} hasTarget={vm.hasTarget} effectiveSubagent={vm.effectiveSubagent}
          liveSync={vm.liveSync} isLive={vm.isLive} promptText={vm.promptText} finalOutput={vm.finalOutput}
          modelLabel={vm.modelLabel} status={vm.status} durationMs={vm.durationMs}
        />
      </div>
      <SubagentStatusBar
        harnessLabel={resolveHarnessLabel(vm.modelLabel ?? vm.liveSync.kind)}
        modelLabel={vm.modelLabel ?? 'default'} status={vm.status} isLive={vm.isLive} durationMs={vm.durationMs}
        parentLabel={entry.depth === 1 ? t('subagent.parentMain') : `L${entry.depth - 1}`} onReturnParent={onClose}
      />
    </>
  );
}

function resolvePaneMeta(entry: SubagentPaneEntry) {
  const isCompanion = entry.kind === 'companion';
  const isManaged = !isCompanion && Boolean(entry.managedRunId);
  const ariaLabel = isCompanion
    ? i18n.t('workspace:subagent.viewAriaCompanion')
    : isManaged
      ? i18n.t('workspace:subagent.viewAriaManaged', { role: entry.roleLabel })
      : i18n.t('workspace:subagent.viewAriaDefault', { role: entry.roleLabel });
  const testId = isCompanion ? 'subagent-pane-companion' : entry.managedRunId ? `subagent-pane-managed-${entry.managedRunId}` : `subagent-pane-depth-${entry.depth}`;
  return { isCompanion, isManaged, ariaLabel, testId };
}

export function SubagentColumnPane({ entry, allPanes, paneWidth, paneRef, routeMode = false }: SubagentColumnPaneProps) {
  const closeSelf = (): void => daemonStore.closeSubagentPaneFromDepth(entry.depth);
  const meta = resolvePaneMeta(entry);

  return (
    <aside
      ref={paneRef}
      className={`mbot-subagent-pane${routeMode ? ' mbot-subagent-pane--route' : ''}`}
      style={routeMode ? undefined : { width: `${paneWidth}px` }}
      aria-label={meta.ariaLabel}
      data-testid={meta.testId}
    >
      {!routeMode ? <SubagentPaneResizer currentWidth={paneWidth} /> : null}
      {meta.isCompanion ? (
        <CompanionSubagentView conversationId={entry.conversationId} routeMode={routeMode} onClose={closeSelf} />
      ) : meta.isManaged ? (
        <ManagedHarnessColumnView entry={entry} routeMode={routeMode} onClose={closeSelf} />
      ) : (
        <LegacySubagentColumnContent entry={entry} allPanes={allPanes} routeMode={routeMode} onClose={closeSelf} />
      )}
    </aside>
  );
}
