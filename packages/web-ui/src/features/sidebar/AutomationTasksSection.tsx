/**
 * Purpose: Collapsible 「自动化任务」 sidebar section rendering routine and system-triggered conversations cleanly outside primary lists.
 * Context: Mirrors GroupChatsSection.tsx visual hierarchy with persisted collapse state and running/unread header indicators.
 * Exports/Usage: Export AutomationTasksSection and AutomationTasksSectionProps.
 * Prerequisites: React 19, lucide-react, ./ProjectGroupSection.tsx, ./sidebarAutomationModel.ts, ./sidebarAutomation.css.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Clock3 } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import type { ConversationRecord } from '../../types/index.ts';
import { renderConversationRows, type ConversationListProps } from './ProjectGroupSection.tsx';
import {
  readSidebarAutomationCollapsed,
  summarizeAutomationAttention,
  writeSidebarAutomationCollapsed,
  type AutomationAttentionSummary,
} from './sidebarAutomationModel.ts';
import './sidebarAutomation.css';

export interface AutomationTasksSectionProps extends ConversationListProps {
  automationConvs: readonly ConversationRecord[];
  collapsed?: boolean;
  onToggleCollapsed?: (collapsed: boolean) => void;
  visible?: boolean;
  forceExpanded?: boolean;
}

function buildStatusLabel(summary: AutomationAttentionSummary): string {
  const parts: string[] = [];
  if (summary.awaitingCount > 0) parts.push(i18n.t('sidebar:automation.statusAwaiting', { count: summary.awaitingCount }));
  if (summary.runningCount > 0) parts.push(i18n.t('sidebar:automation.statusRunning', { count: summary.runningCount }));
  if (summary.unreadCount > 0) parts.push(i18n.t('sidebar:automation.statusUnread', { count: summary.unreadCount }));
  return parts.join(' · ');
}

function AutomationStatusIndicator({
  summary,
  collapsed,
}: {
  readonly summary: AutomationAttentionSummary;
  readonly collapsed: boolean;
}) {
  const showRunning = summary.runningCount > 0;
  const showAwaiting = collapsed && summary.awaitingCount > 0;
  const showUnread = collapsed && summary.unreadCount > 0;
  if (!showRunning && !showAwaiting && !showUnread) return null;
  const label = buildStatusLabel(summary);
  return (
    <span className="mbot-automation-header__status" title={label} aria-label={label}>
      {showAwaiting ? (
        <span className="mbot-automation-header__dot mbot-automation-header__dot--awaiting" aria-hidden="true" />
      ) : null}
      {showRunning ? (
        <span
          className="mbot-automation-header__dot mbot-automation-header__dot--running mbot-thinking-pulse"
          data-testid="sidebar-automation-running-dot"
          aria-hidden="true"
        />
      ) : null}
      {showUnread ? (
        <span className="mbot-automation-header__unread">
          {summary.unreadCount > 99 ? '99+' : summary.unreadCount}
        </span>
      ) : null}
    </span>
  );
}

function AutomationSectionHeader(props: {
  readonly count: number;
  readonly effectiveCollapsed: boolean;
  readonly summary: AutomationAttentionSummary;
  readonly onToggle: () => void;
}) {
  const { t } = useTranslation('sidebar');
  const ChevronIcon = props.effectiveCollapsed ? ChevronRight : ChevronDown;
  return (
    <div className="mbot-automation-header">
      <button
        type="button"
        className="mbot-section-header mbot-automation-header__toggle"
        data-testid="sidebar-automation-toggle"
        aria-expanded={!props.effectiveCollapsed}
        onClick={props.onToggle}
      >
        <ChevronIcon size={13} strokeWidth={1.8} className="mbot-section-header__chevron" aria-hidden="true" />
        <Clock3 size={13} strokeWidth={1.8} className="mbot-automation-header__icon" aria-hidden="true" />
        <span className="mbot-section-header__title">{t('automation.sectionTitle')}</span>
        <span className="mbot-section-header__count" data-testid="sidebar-automation-count">
          {props.count}
        </span>
        <AutomationStatusIndicator summary={props.summary} collapsed={props.effectiveCollapsed} />
      </button>
    </div>
  );
}

export function AutomationTasksSection(props: AutomationTasksSectionProps) {
  const { t } = useTranslation('sidebar');
  const [storedCollapsed, setStoredCollapsed] = useState<boolean>(() => readSidebarAutomationCollapsed());
  const { automationConvs, collapsed, onToggleCollapsed, visible = true, forceExpanded = false, ...listProps } = props;
  if (!visible || automationConvs.length === 0) return null;

  const isCollapsed = collapsed ?? storedCollapsed;
  const effectiveCollapsed = isCollapsed && listProps.searchQuery.trim().length === 0 && !forceExpanded;
  const summary = summarizeAutomationAttention(automationConvs, {
    activeConversationId: listProps.activeConversationId,
    activeTurnsByScope: listProps.activeTurnsByScope,
    managedHarnessesByConv: listProps.managedHarnessesByConv,
    permissionsByConv: listProps.permissionsByConv,
    messagesByScope: listProps.messagesByScope,
    lastReadSeqByConv: listProps.effectiveReadSeqByConv,
    resolvedStatuses: listProps.resolvedStatuses,
  });

  const handleToggle = (): void => {
    const next = !isCollapsed;
    if (collapsed === undefined) { setStoredCollapsed(next); writeSidebarAutomationCollapsed(next); }
    onToggleCollapsed?.(next);
  };

  return (
    <section className="mbot-roster-section mbot-automation-section" data-testid="sidebar-automation-section" aria-label={t('automation.sectionTitle')}>
      <AutomationSectionHeader count={automationConvs.length} effectiveCollapsed={effectiveCollapsed} summary={summary} onToggle={handleToggle} />
      {!effectiveCollapsed ? renderConversationRows(automationConvs, listProps) : null}
    </section>
  );
}
