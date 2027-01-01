/**
 * Purpose: Chat-aligned UI primitives for Subagent & Managed Harness route views (clamped user prompt bubble, partner meta header, collapsible execution steps).
 * Context: Unifies SubagentColumnPane and ManagedHarnessColumnView with MessageBubble / PartnerTurnTrajectory so subagents read like native conversations.
 * Exports/Usage: Export SubagentPromptMessage, SubagentPartnerMetaRow, and SubagentStepsCollapsible from './SubagentConversationPrimitives.tsx'.
 * Prerequisites: React 19, lucide-react, ../chat/MarkdownContent.tsx, ../chat/TrajectoryTree.tsx, ../chat/chat.css.
 */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CheckCircle2, ChevronRight } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import type { NormalizedToolCall } from '../../types/index.ts';
import { MarkdownContent } from '../chat/MarkdownContent.tsx';
import { LiveWorkingIndicator, StepChecklistCard } from '../chat/StepChecklistCard.tsx';
import { extractLatestFocusText, extractLatestStepChecklist, resolveLiveWorkingStatusText } from '../chat/stepChecklistModel.ts';
import { StepProgressRing } from '../chat/StepProgressRing.tsx';
import { describeStepCall, formatDurationMs, isSubagentToolCall } from '../chat/trajectoryModel.ts';
import '../chat/chat.css';
import '../chat/processDrawer.css';
import './subagentConversation.css';

function countPromptLines(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\r?\n/).length : 0;
}

function shouldClampPrompt(text: string): boolean {
  return text.length > 260 || countPromptLines(text) > 5;
}

export function SubagentPromptMessage({ prompt }: { readonly prompt: string }) {
  const { t } = useTranslation('workspace');
  const [expanded, setExpanded] = useState(false);
  const trimmed = prompt.trim();
  if (!trimmed) return null;

  const clampable = shouldClampPrompt(trimmed);
  const clamped = clampable && !expanded;
  const lineCount = clampable ? countPromptLines(trimmed) : 0;

  return (
    <article className="mbot-msg-row mbot-msg-row--user" data-testid="subagent-prompt-bubble">
      <div className="mbot-msg-body">
        <div className="mbot-msg-bubble mbot-msg-bubble--user">
          <div className={clamped ? 'mbot-msg-user-body--clamped' : undefined}>
            <MarkdownContent content={trimmed} />
          </div>
          {clampable ? (
            <button
              type="button"
              className="mbot-msg-expand-btn"
              aria-expanded={expanded}
              data-testid="subagent-prompt-expand-toggle"
              onClick={() => setExpanded((v) => !v)}
            >
              <ChevronRight
                size={12}
                aria-hidden="true"
                className={`mbot-fold-chevron${expanded ? ' mbot-fold-chevron--open' : ''}`}
              />
              <span>{expanded ? t('subagent.collapsePrompt') : (lineCount > 1 ? t('subagent.expandPromptLines', { count: lineCount }) : t('subagent.expandPrompt'))}</span>
            </button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

export function SubagentPartnerMetaRow({
  roleLabel,
  status,
  statusLabel,
  metaItems,
  action,
}: {
  readonly roleLabel: string;
  readonly status: string;
  readonly statusLabel: string;
  readonly metaItems: readonly (string | null | undefined)[];
  readonly action?: ReactNode;
}) {
  const visibleMeta = metaItems.filter((item): item is string => Boolean(item && item.trim().length > 0));
  const dotTone =
    status === 'running' || status === 'pending'
      ? 'running'
      : status === 'failed' || status === 'aborted' || status === 'cancelled'
        ? 'failed'
        : 'completed';

  return (
    <div className="mbot-subagent-meta-row">
      <span className="mbot-msg-sender">{roleLabel}</span>
      <span className={`mbot-subagent-status-inline mbot-subagent-status-inline--${dotTone}`}>
        <span className="mbot-subagent-status-inline__dot" aria-hidden="true" />
        <span>{statusLabel}</span>
      </span>
      {visibleMeta.map((text, idx) => (
        <span key={`${text}-${idx}`} className="mbot-subagent-meta-text" title={text}>
          <span className="mbot-subagent-meta-sep" aria-hidden="true">·</span>
          <span>{text}</span>
        </span>
      ))}
      {action ? <span className="mbot-subagent-meta-action">{action}</span> : null}
    </div>
  );
}

interface SubagentCallCounts {
  filesRead: number;
  editedFiles: number;
  commandsRun: number;
  failed: number;
}

function tallySubagentCalls(calls: readonly NormalizedToolCall[]): SubagentCallCounts {
  const counts: SubagentCallCounts = { filesRead: 0, editedFiles: 0, commandsRun: 0, failed: 0 };
  for (const call of calls) {
    if (call.status === 'failed') counts.failed += 1;
    if (isSubagentToolCall(call)) continue;
    const cat = describeStepCall(call).category;
    if (cat === 'read') counts.filesRead += 1;
    else if (cat === 'edit') counts.editedFiles += 1;
    else if (cat === 'command') counts.commandsRun += 1;
  }
  return counts;
}

function appendSubagentMetricParts(parts: string[], counts: SubagentCallCounts, nestedCount: number): void {
  if (counts.filesRead > 0) parts.push(i18n.t('chat:liveTurn.filesRead', { count: counts.filesRead }));
  if (counts.editedFiles > 0) parts.push(i18n.t('chat:liveTurn.editedFiles', { count: counts.editedFiles }));
  if (counts.commandsRun > 0) parts.push(i18n.t('chat:liveTurn.commandsRun', { count: counts.commandsRun }));
  if (nestedCount > 0) parts.push(i18n.t('chat:liveTurn.subagents', { count: nestedCount }));
  if (counts.failed > 0) parts.push(i18n.t('chat:liveTurn.failed', { count: counts.failed }));
}

function formatSubagentProcessSummary(
  calls: readonly NormalizedToolCall[],
  isRunning: boolean,
  hasThinking: boolean,
  durationMs?: number,
  nestedCount = 0,
): string {
  const parts: string[] = [isRunning ? i18n.t('chat:liveTurn.running') : i18n.t('chat:trajectory.settledProcess')];
  appendSubagentMetricParts(parts, tallySubagentCalls(calls), nestedCount);
  if (parts.length === 1 && calls.length > 0) {
    parts.push(i18n.t('chat:liveTurn.toolSteps', { count: calls.length }));
  } else if (parts.length === 1 && hasThinking) {
    parts.push(isRunning ? i18n.t('chat:liveTurn.thinking') : i18n.t('chat:liveTurn.thought'));
  }
  if (!isRunning && (durationMs ?? 0) > 0) parts.push(formatDurationMs(durationMs as number));
  return parts.join(' · ');
}

function renderSubagentToggleIcon(isRunning: boolean, hasFailure: boolean): ReactNode {
  if (hasFailure) return <AlertCircle size={13} aria-hidden="true" className="mbot-settled-summary__icon--failed" />;
  if (isRunning) return <span className="mbot-pulse-dot" aria-hidden="true" />;
  return <CheckCircle2 size={13} aria-hidden="true" className="mbot-settled-summary__icon--ok" />;
}

function SubagentProcessToggle({
  label,
  hasFailure,
  expanded,
  doneSteps,
  totalSteps,
  planExpanded,
  onToggle,
  onTogglePlan,
}: {
  readonly label: string;
  readonly hasFailure: boolean;
  readonly expanded: boolean;
  readonly doneSteps: number;
  readonly totalSteps: number;
  readonly planExpanded: boolean;
  readonly onToggle: () => void;
  readonly onTogglePlan: () => void;
}) {
  const toggleClass = `mbot-settled-summary__toggle${hasFailure ? ' mbot-settled-summary__toggle--failed' : ''}`;

  return (
    <div className="mbot-settled-summary__bar">
      <button type="button" className={toggleClass} aria-expanded={expanded} title={label} onClick={onToggle}>
        {renderSubagentToggleIcon(false, hasFailure)}
        <span className="mbot-settled-summary__label">{label}</span>
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={`mbot-fold-chevron${expanded ? ' mbot-fold-chevron--open' : ''}`}
        />
      </button>
      {totalSteps > 0 ? (
        <StepProgressRing
          done={doneSteps}
          total={totalSteps}
          expanded={planExpanded}
          onToggle={onTogglePlan}
        />
      ) : null}
    </div>
  );
}

interface SubagentSettledViewProps {
  readonly calls: readonly NormalizedToolCall[];
  readonly hasThinking: boolean;
  readonly durationMs?: number;
  readonly nestedCount: number;
  readonly hasFailure: boolean;
  readonly expanded: boolean;
  readonly planExpanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onTogglePlan: () => void;
  readonly thinkingNode?: ReactNode;
  readonly children: ReactNode;
}

function SubagentSettledCollapsible({
  calls,
  hasThinking,
  durationMs,
  nestedCount,
  hasFailure,
  expanded,
  planExpanded,
  onToggleExpanded,
  onTogglePlan,
  thinkingNode,
  children,
}: SubagentSettledViewProps) {
  const checklistItems = extractLatestStepChecklist(calls);
  const doneSteps = checklistItems.filter((item) => item.status === 'done').length;
  const summaryLabel = formatSubagentProcessSummary(calls, false, hasThinking, durationMs, nestedCount);

  return (
    <div className="mbot-settled-summary" data-testid="subagent-steps-collapsible">
      <SubagentProcessToggle
        label={summaryLabel} hasFailure={hasFailure} expanded={expanded}
        doneSteps={doneSteps} totalSteps={checklistItems.length} planExpanded={planExpanded}
        onToggle={onToggleExpanded} onTogglePlan={onTogglePlan}
      />
      {planExpanded && checklistItems.length > 0 ? <StepChecklistCard items={checklistItems} /> : null}
      {expanded ? (
        <div className="mbot-settled-summary__body" data-testid="settled-summary-expanded-body">
          {!planExpanded ? <StepChecklistCard items={checklistItems} /> : null}
          {thinkingNode}
          {children}
        </div>
      ) : null}
    </div>
  );
}

export function SubagentStepsCollapsible({
  calls,
  isRunning,
  hasThinking = false,
  suppressWorkingIndicator = false,
  durationMs,
  startedAt,
  nestedCount = 0,
  hasFailure = false,
  defaultExpanded = false,
  thinkingNode,
  children,
}: {
  readonly calls: readonly NormalizedToolCall[];
  readonly isRunning: boolean;
  readonly hasThinking?: boolean;
  readonly suppressWorkingIndicator?: boolean;
  readonly durationMs?: number;
  readonly startedAt?: string;
  readonly nestedCount?: number;
  readonly hasFailure?: boolean;
  readonly defaultExpanded?: boolean;
  readonly thinkingNode?: ReactNode;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [planExpanded, setPlanExpanded] = useState(false);
  if (isRunning) {
    const checklistItems = extractLatestStepChecklist(calls);
    const focusText = extractLatestFocusText(calls);
    const hasRunningTool = calls.some((c) => c.status === 'running' || c.status === 'pending');
    const hideWorkingIndicator = suppressWorkingIndicator || hasRunningTool;
    const liveStatus = hideWorkingIndicator ? null : (resolveLiveWorkingStatusText(calls, hasThinking) ?? t('liveTurn.thinking'));
    return (
      <div className="mbot-subagent-live-flow" data-testid="subagent-steps-live">
        {thinkingNode}
        {children}
        {checklistItems.length > 0 ? <StepChecklistCard items={checklistItems} /> : null}
        {!hideWorkingIndicator ? <LiveWorkingIndicator focusText={liveStatus} startedAt={startedAt} isFocus={Boolean(focusText)} /> : null}
      </div>
    );
  }
  if (calls.length === 0 && !hasThinking) return null;

  return (
    <SubagentSettledCollapsible
      calls={calls} hasThinking={hasThinking} durationMs={durationMs} nestedCount={nestedCount}
      hasFailure={hasFailure} expanded={expanded} planExpanded={planExpanded}
      onToggleExpanded={() => setExpanded((v) => !v)} onTogglePlan={() => setPlanExpanded((v) => !v)}
      thinkingNode={thinkingNode}
    >
      {children}
    </SubagentSettledCollapsible>
  );
}
