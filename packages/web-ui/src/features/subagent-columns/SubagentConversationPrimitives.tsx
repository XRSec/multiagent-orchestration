/**
 * Purpose: Chat-aligned UI primitives for Subagent & Managed Harness route views (clamped user prompt bubble, partner meta header, collapsible execution steps).
 * Context: Unifies SubagentColumnPane and ManagedHarnessColumnView with MessageBubble / PartnerTurnTrajectory so subagents read like native conversations.
 * Exports/Usage: Export SubagentPromptMessage, SubagentPartnerMetaRow, and SubagentStepsCollapsible from './SubagentConversationPrimitives.tsx'.
 * Prerequisites: React 19, lucide-react, ../chat/MarkdownContent.tsx, ../chat/TrajectoryTree.tsx, ../chat/chat.css.
 */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { MarkdownContent } from '../chat/MarkdownContent.tsx';
import '../chat/chat.css';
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
              {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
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

function buildStepsFoldLabel(totalSteps: number, nestedCount: number, isRunning: boolean): string {
  const toolCount = Math.max(0, totalSteps - nestedCount);
  const parts: string[] = [];
  if (toolCount > 0) parts.push(i18n.t('workspace:subagent.toolStepsCount', { count: toolCount }));
  if (nestedCount > 0) parts.push(i18n.t('workspace:subagent.stepsNestedCount', { count: nestedCount }));
  const prefix = isRunning ? i18n.t('workspace:subagent.stepsRunning') : i18n.t('workspace:subagent.stepsCompleted');
  return parts.length > 0 ? `${prefix} · ${parts.join(' · ')}` : `${prefix} (${totalSteps})`;
}

export function SubagentStepsCollapsible({
  totalSteps,
  nestedCount = 0,
  hasActive,
  hasFailure,
  children,
}: {
  readonly totalSteps: number;
  readonly nestedCount?: number;
  readonly hasActive: boolean;
  readonly hasFailure: boolean;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  if (totalSteps === 0) return null;

  const label = buildStepsFoldLabel(totalSteps, nestedCount, hasActive);
  const cls = ['mbot-fold-trigger', hasFailure ? 'mbot-fold-trigger--failed' : hasActive ? 'mbot-fold-trigger--active' : '']
    .filter(Boolean)
    .join(' ');

  return (
    <div className="mbot-step-group" data-testid="subagent-steps-collapsible">
      <button type="button" className={cls} aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
        {hasFailure ? (
          <AlertCircle size={13} aria-hidden="true" />
        ) : hasActive ? (
          <span className="mbot-pulse-dot" aria-hidden="true" />
        ) : (
          <CheckCircle2 size={13} aria-hidden="true" />
        )}
        <span>{label}</span>
        {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
      </button>
      {expanded ? <div className="mbot-worked-body">{children}</div> : null}
    </div>
  );
}
