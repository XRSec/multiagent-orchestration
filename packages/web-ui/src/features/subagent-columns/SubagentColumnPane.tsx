/**
 * Purpose: Chat-aligned Subagent route & column view with clamped user prompt bubble, partner meta header, collapsible execution steps, and frameless prose.
 * Context: Renders inside ChatTimelinePane (routeMode) or cascading columns; reads reactive state from daemonStore and live Claude JSONL sync.
 * Exports/Usage: Export SubagentColumnPane and SubagentColumnPaneProps from './SubagentColumnPane.tsx'.
 * Prerequisites: React 19, lucide-react, ../../store/daemonStore.ts, ../../store/subagentPaneSelectors.ts, ./SubagentConversationPrimitives.tsx.
 */
import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { ArrowRight, RefreshCw, X } from 'lucide-react';
import {
  cacheHydratedSubagentLineage,
  resolveHydratedNestedSubagent,
} from '../../api/subagentSessionClient.ts';
import { Badge, Button } from '../../components/ui/index.ts';
import { SUBAGENT_PANE_WIDTH_DEFAULT, daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  childToolCallToNormalized,
  countNestedSubagents,
  isNestedSubagentChild,
  resolveLiveOrPersistedSubagent,
} from '../../store/subagentPaneSelectors.ts';
import { toScopeKey, type SubagentChildToolCall, type SubagentPaneEntry, type SubagentTrajectory } from '../../types/index.ts';
import { MarkdownContent } from '../chat/MarkdownContent.tsx';
import { resolveSubagentStatusLabel, statusToBadgeTone } from '../chat/SubagentNestedTrace.tsx';
import { ThinkingFold } from '../chat/ThinkingFold.tsx';
import { StepCallRow, getPartnerAvatarStyle, getPartnerInitials } from '../chat/TrajectoryTree.tsx';
import { describeStepCall, describeSubagentCall, formatToolOutputPreview } from '../chat/trajectoryModel.ts';
import { CompanionSubagentView } from './CompanionSubagentView.tsx';
import { ManagedHarnessColumnView } from './ManagedHarnessColumnView.tsx';
import {
  SubagentPartnerMetaRow,
  SubagentPromptMessage,
  SubagentStepsCollapsible,
} from './SubagentConversationPrimitives.tsx';
import { SubagentStatusBar } from './SubagentStatusBar.tsx';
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

function PaneResizeHandle({ currentWidth }: { currentWidth: number }) {
  const [dragging, setDragging] = useState(false);

  const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = currentWidth;
    setDragging(true);
    const onMove = (ev: MouseEvent): void => daemonStore.setSubagentPaneWidth(startWidth + (startX - ev.clientX));
    const onUp = (): void => {
      setDragging(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <div
      role="separator" aria-orientation="vertical" aria-label="调整子代理分栏宽度"
      onMouseDown={handleMouseDown}
      onDoubleClick={() => daemonStore.setSubagentPaneWidth(SUBAGENT_PANE_WIDTH_DEFAULT)}
      className={`mbot-subagent-pane__resizer${dragging ? ' mbot-subagent-pane__resizer--active' : ''}`}
    />
  );
}

function resolveClaudeSourceLabel(liveSync: UseClaudeCliSubagentLiveSyncResult): string | null {
  if (!liveSync.isClaudeCandidate) return null;
  if (liveSync.snapshot?.available && liveSync.snapshot.sessionId) {
    return `Claude ${liveSync.snapshot.sessionId.slice(0, 8)}`;
  }
  if (liveSync.loading) return '读取 Claude 会话…';
  return liveSync.snapshot?.available ? 'Claude 会话' : null;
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
  liveSync: UseClaudeCliSubagentLiveSyncResult;
  onClose: () => void;
}) {
  const depthText = entry.depth === 1 ? '子代理' : `子代理 L${entry.depth}`;
  const sourceLabel = resolveClaudeSourceLabel(liveSync);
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
        {liveSync.isClaudeCandidate ? (
          <Button variant="ghost" size="sm" iconOnly aria-label="刷新 Claude 会话" title="刷新 Claude 会话" onClick={liveSync.refreshNow}>
            <RefreshCw size={14} className={liveSync.refreshing ? 'mbot-subagent-pane__refresh-spin' : undefined} />
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" iconOnly aria-label={`关闭 ${depthText} 分栏`} onClick={onClose}>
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

function NestedSubagentPaneCard({
  tool,
  parentEntry,
  isSelectedChild,
}: {
  tool: SubagentChildToolCall;
  parentEntry: SubagentPaneEntry;
  isSelectedChild: boolean;
}) {
  const childCount = tool.subagent?.toolCalls?.length ?? 0;
  const nestedCount = countNestedSubagents(tool.subagent);
  const roleLabel = tool.subagent?.subagentType || tool.toolName || tool.canonicalName;
  const modelLabel = tool.subagent?.model;
  const status = tool.subagent?.status ?? tool.status;
  const nextDepth = parentEntry.depth + 1;

  return (
    <button
      type="button"
      className={`mbot-subagent-pane__nested-card${isSelectedChild ? ' mbot-subagent-pane__nested-card--active' : ''}`}
      data-testid="nested-subagent-card"
      onClick={() => daemonStore.openSubagentPane(buildNestedSubagentEntry(tool, parentEntry, roleLabel, modelLabel))}
    >
      <div className="mbot-subagent-pane__nested-head">
        <span className="mbot-subagent-pane__nested-left">
          <Badge tone="info" size="xs">{roleLabel}</Badge>
          {modelLabel ? <Badge tone="outline" size="xs" mono>{modelLabel}</Badge> : null}
          {childCount > 0 ? <Badge tone="neutral" size="xs">{childCount} 步工具</Badge> : null}
          {nestedCount > 0 ? <Badge tone="thinking" size="xs">含 {nestedCount} 个子代理</Badge> : null}
        </span>
        <span className="mbot-subagent-pane__nested-right">
          <Badge tone={statusToBadgeTone(status)} size="xs">{resolveSubagentStatusLabel(status)}</Badge>
          <span className="mbot-subagent-pane__nested-cta">
            <span>{isSelectedChild ? '正在查看' : `进入 L${nextDepth}`}</span>
            <ArrowRight size={11} aria-hidden="true" />
          </span>
        </span>
      </div>
      {tool.subagent?.description ? <div className="mbot-subagent-anchor__preview">{tool.subagent.description}</div> : null}
    </button>
  );
}

function PaneChildToolsFold({
  toolCalls,
  parentEntry,
  nextPane,
}: {
  toolCalls: readonly SubagentChildToolCall[];
  parentEntry: SubagentPaneEntry;
  nextPane: SubagentPaneEntry | undefined;
}) {
  if (toolCalls.length === 0) return null;
  const nestedCount = toolCalls.filter(isNestedSubagentChild).length;
  const hasActive = toolCalls.some((t) => (t.subagent?.status ?? t.status) === 'running' || t.status === 'pending');
  const hasFailure = toolCalls.some((t) => (t.subagent?.status ?? t.status) === 'failed');

  return (
    <SubagentStepsCollapsible totalSteps={toolCalls.length} nestedCount={nestedCount} hasActive={hasActive} hasFailure={hasFailure}>
      <div className="mbot-subagent-pane__tools">
        {toolCalls.map((tool) =>
          isNestedSubagentChild(tool) ? (
            <NestedSubagentPaneCard
              key={tool.toolCallId}
              tool={tool}
              parentEntry={parentEntry}
              isSelectedChild={nextPane?.pathToolCallIds[parentEntry.depth] === tool.toolCallId}
            />
          ) : (
            <StepCallRow
              key={tool.toolCallId}
              detail={describeStepCall(childToolCallToNormalized(tool))}
              tickets={[]}
              conversationId={parentEntry.conversationId}
            />
          ),
        )}
      </div>
    </SubagentStepsCollapsible>
  );
}

interface PaneBodyProps {
  entry: SubagentPaneEntry;
  nextPane: SubagentPaneEntry | undefined;
  hasTarget: boolean;
  effectiveSubagent: SubagentTrajectory | null;
  liveSync: UseClaudeCliSubagentLiveSyncResult;
  isLive: boolean;
  promptText: string;
  finalOutput: string;
  modelLabel: string | null;
  status: string;
  durationMs?: number;
}

function PaneBodyContent(p: PaneBodyProps) {
  const { entry, nextPane, hasTarget, effectiveSubagent, liveSync, isLive, promptText, finalOutput, modelLabel, status, durationMs } = p;
  const thinking = effectiveSubagent?.thinking || '';
  const toolCalls = effectiveSubagent?.toolCalls ?? [];
  const showClaudeLoading = liveSync.isClaudeCandidate && liveSync.loading && !finalOutput && toolCalls.length === 0;
  if (!hasTarget && !effectiveSubagent && !showClaudeLoading) {
    return <div className="mbot-subagent-pane__empty">该子代理轨迹暂不可用或已被清理</div>;
  }
  const sourceLabel = resolveClaudeSourceLabel(liveSync);
  const refreshBtn = liveSync.isClaudeCandidate ? (
    <button type="button" className="mbot-subagent-meta-refresh" aria-label="刷新 Claude 会话" title="刷新 Claude 会话" onClick={liveSync.refreshNow}>
      <RefreshCw size={12} className={liveSync.refreshing ? 'mbot-subagent-pane__refresh-spin' : undefined} />
    </button>
  ) : null;

  return (
    <div className="mbot-subagent-chat-col">
      <SubagentPromptMessage prompt={promptText} />
      <article className="mbot-msg-row mbot-msg-row--partner">
        <div className="mbot-avatar" style={getPartnerAvatarStyle(entry.roleLabel)} aria-hidden="true">{getPartnerInitials(entry.roleLabel)}</div>
        <div className="mbot-msg-body">
          <SubagentPartnerMetaRow roleLabel={entry.roleLabel} status={status} statusLabel={resolveSubagentStatusLabel(status)} metaItems={[modelLabel, sourceLabel]} action={refreshBtn} />
          {showClaudeLoading ? (
            <div className="mbot-subagent-pane__loading" role="status">
              <RefreshCw size={13} className="mbot-subagent-pane__refresh-spin" aria-hidden="true" />
              <span>正在实时读取 Claude Code 会话日志…</span>
            </div>
          ) : null}
          <div className="mbot-trajectory">
            <ThinkingFold
              thinkingBuffer={thinking} isStreamingThinking={isLive && !finalOutput && toolCalls.length === 0}
              startedAt={effectiveSubagent?.startedAt} updatedAt={effectiveSubagent?.completedAt}
              durationMs={durationMs} model={modelLabel ?? undefined}
            />
            <PaneChildToolsFold toolCalls={toolCalls} parentEntry={entry} nextPane={nextPane} />
          </div>
          {finalOutput ? <div className="mbot-msg-bubble mbot-msg-bubble--partner"><MarkdownContent content={finalOutput} /></div> : null}
        </div>
      </article>
    </div>
  );
}

function useSubagentPaneModel(entry: SubagentPaneEntry) {
  const daemonBaseUrl = useDaemonStore((state) => state.daemonBaseUrl);
  const conversationCwd = useDaemonStore((state) => state.conversations.find((c) => c.id === entry.conversationId)?.cwd);
  const scopeKey = toScopeKey(entry.conversationId, entry.threadId ?? null);
  const scopeTurns = useDaemonStore((state) => state.activeTurnsByScope[scopeKey]);
  const scopeMessages = useDaemonStore((state) => state.messagesByScope[scopeKey]);
  const storeResolved = useMemo(() => resolveLiveOrPersistedSubagent(daemonStore.getState(), entry), [scopeTurns, scopeMessages, entry]);
  const fallbackNested = !storeResolved.call && !storeResolved.subagent ? resolveHydratedNestedSubagent(entry) : null;
  const resolved = fallbackNested ? { call: fallbackNested.call, subagent: fallbackNested.subagent, isLive: false } : storeResolved;
  const liveSync = useClaudeCliSubagentLiveSync({ baseUrl: daemonBaseUrl, cwd: conversationCwd, call: resolved.call, subagent: resolved.subagent });
  const effectiveSubagent = liveSync.mergedSubagent ?? resolved.subagent;
  useEffect(() => { cacheHydratedSubagentLineage(entry, effectiveSubagent); }, [entry, effectiveSubagent]);
  const callSummary = resolved.call ? describeSubagentCall(resolved.call) : null;
  const isLive = resolved.isLive || Boolean(liveSync.snapshot?.isLikelyRunning);
  return {
    hasTarget: Boolean(resolved.call),
    effectiveSubagent,
    liveSync,
    isLive,
    promptText: liveSync.snapshot?.prompt || effectiveSubagent?.prompt || effectiveSubagent?.description || callSummary?.promptPreview || '',
    finalOutput: effectiveSubagent?.finalOutput || (resolved.call ? formatToolOutputPreview(resolved.call.output, 12000) : ''),
    modelLabel: effectiveSubagent?.model || entry.modelLabel || callSummary?.modelLabel || null,
    status: effectiveSubagent?.status ?? resolved.call?.status ?? (isLive ? 'running' : 'completed'),
    durationMs: effectiveSubagent?.durationMs ?? callSummary?.durationMs,
  };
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
  const vm = useSubagentPaneModel(entry);
  const nextPane = allPanes.find((p) => p.depth === entry.depth + 1);

  return (
    <>
      {!routeMode ? <LegacyColumnHeader entry={entry} modelLabel={vm.modelLabel} status={vm.status} liveSync={vm.liveSync} onClose={onClose} /> : null}
      <div className="mbot-subagent-pane__scroll">
        <PaneBodyContent
          entry={entry} nextPane={nextPane} hasTarget={vm.hasTarget} effectiveSubagent={vm.effectiveSubagent}
          liveSync={vm.liveSync} isLive={vm.isLive} promptText={vm.promptText} finalOutput={vm.finalOutput}
          modelLabel={vm.modelLabel} status={vm.status} durationMs={vm.durationMs}
        />
      </div>
      <SubagentStatusBar
        harnessLabel={resolveHarnessLabel(vm.modelLabel ?? (vm.liveSync.isClaudeCandidate ? 'claude' : null))}
        modelLabel={vm.modelLabel ?? 'default'} status={vm.status} isLive={vm.isLive} durationMs={vm.durationMs}
        parentLabel={entry.depth === 1 ? '主对话' : `L${entry.depth - 1}`} onReturnParent={onClose}
      />
    </>
  );
}

export function SubagentColumnPane({ entry, allPanes, paneWidth, paneRef, routeMode = false }: SubagentColumnPaneProps) {
  const closeSelf = (): void => daemonStore.closeSubagentPaneFromDepth(entry.depth);
  const isCompanion = entry.kind === 'companion';
  const isManaged = !isCompanion && Boolean(entry.managedRunId);
  const ariaLabel = isCompanion
    ? '伴生理解（推测伙伴）视图'
    : isManaged
      ? `${entry.roleLabel} 托管子 Harness 视图`
      : `${entry.roleLabel} 子代理视图`;
  const testId = isCompanion
    ? 'subagent-pane-companion'
    : entry.managedRunId
      ? `subagent-pane-managed-${entry.managedRunId}`
      : `subagent-pane-depth-${entry.depth}`;

  return (
    <aside
      ref={paneRef}
      className={`mbot-subagent-pane${routeMode ? ' mbot-subagent-pane--route' : ''}`}
      style={routeMode ? undefined : { width: `${paneWidth}px` }}
      aria-label={ariaLabel}
      data-testid={testId}
    >
      {!routeMode ? <PaneResizeHandle currentWidth={paneWidth} /> : null}
      {isCompanion ? (
        <CompanionSubagentView conversationId={entry.conversationId} routeMode={routeMode} onClose={closeSelf} />
      ) : isManaged ? (
        <ManagedHarnessColumnView entry={entry} routeMode={routeMode} onClose={closeSelf} />
      ) : (
        <LegacySubagentColumnContent entry={entry} allPanes={allPanes} routeMode={routeMode} onClose={closeSelf} />
      )}
    </aside>
  );
}
