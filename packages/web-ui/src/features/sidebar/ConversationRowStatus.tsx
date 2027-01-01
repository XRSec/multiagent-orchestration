/**
 * Purpose: Subagent count badge and bottom-line preview/progress layout for ConversationRow.
 * Context: Extracted from ConversationRow.tsx so ConversationRow stays compact and well within the 490-line budget.
 * Exports/Usage: Export SubagentCountBadge and ConversationBottomLine.
 * Prerequisites: React 19, lucide-react, ./sidebarViewOptions.ts.
 */
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, Sparkles } from 'lucide-react';
import type { SidebarTitleDisplay } from './sidebarViewOptions.ts';

export function SubagentCountBadge(props: {
  subagentCount: number;
  hasRunningSubagents: boolean;
  subagentsExpanded?: boolean;
  onToggleSubagents?: () => void;
}) {
  const { t } = useTranslation('sidebar');
  const { subagentCount, hasRunningSubagents, subagentsExpanded, onToggleSubagents } = props;
  if (subagentCount <= 0) return null;
  const interactive = Boolean(onToggleSubagents);
  const title = `${t('row.subagentCount', { count: subagentCount })}${hasRunningSubagents ? t('row.subagentRunningSuffix') : ''}`;
  const cls = [
    'mbot-conv-sub-badge',
    hasRunningSubagents && 'mbot-conv-sub-badge--running',
    interactive && 'mbot-conv-sub-badge--interactive',
    subagentsExpanded && 'mbot-conv-sub-badge--open',
  ].filter(Boolean).join(' ');
  const interactiveProps = onToggleSubagents
    ? { role: 'button' as const, 'aria-expanded': Boolean(subagentsExpanded), onClick: (e: ReactMouseEvent) => { e.stopPropagation(); onToggleSubagents(); } }
    : {};
  return (
    <span className={cls} title={title} {...interactiveProps}>
      <Bot size={10} aria-hidden="true" />
      <span>{subagentCount}</span>
    </span>
  );
}

export function ConversationBottomLine(props: {
  showDmProgress: boolean;
  titleDisplay: SidebarTitleDisplay;
  runningSummary: string | null;
  previewText: string;
  statusSlot: ReactNode;
}) {
  const { t } = useTranslation('sidebar');
  const subCls = `mbot-conv-subtitle${props.titleDisplay === 'preview' ? ' mbot-conv-subtitle--emphasized' : ''}`;
  return (
    <span className="mbot-conv-bottom">
      {props.showDmProgress ? (
        <span className="mbot-conv-progress mbot-thinking-pulse">
          <Sparkles size={11} aria-hidden="true" />
          <span className="mbot-conv-progress__text">{props.runningSummary ?? t('row.thinkingFallback')}</span>
        </span>
      ) : (
        <span className={subCls}>{props.previewText}</span>
      )}
      {props.statusSlot}
    </span>
  );
}
