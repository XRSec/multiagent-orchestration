/**
 * Purpose: Cindy-style 0-tab welcome panel inside Right Sidebar offering one-click panel additions and placeholder slots.
 * Context: Rendered by WorkspaceHubPane when openTabs is empty or activeTab is null.
 * Exports/Usage: Export RightSidebarEmptyState and RightSidebarEmptyStateProps from './RightSidebarEmptyState.tsx'.
 * Prerequisites: React 19, lucide-react, ./workspaceHubStore.ts.
 */
import type { ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Activity,
  Cpu,
  FolderSearch,
  GitPullRequest,
  Layers,
  MessageCircleQuestion,
  MessagesSquare,
  Plus,
  Terminal,
} from 'lucide-react';
import type { RightSidebarTabId } from './workspaceHubStore.ts';

export interface RightSidebarEmptyStateProps {
  onAddTab: (tab: RightSidebarTabId) => void;
}

type IconComp = ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean }>;

interface EmptyPanelOption {
  readonly id: RightSidebarTabId;
  readonly labelKey: string;
  readonly subtitleKey?: string;
  readonly Icon: IconComp;
}

const ENABLED_OPTIONS: readonly EmptyPanelOption[] = [
  { id: 'files', labelKey: 'hub.tabFilesMenu', subtitleKey: 'hub.emptyFilesSub', Icon: FolderSearch },
  { id: 'tasks', labelKey: 'hub.tabTasksMenu', subtitleKey: 'hub.emptyTasksSub', Icon: Activity },
  { id: 'blackboard', labelKey: 'hub.tabBlackboardMenu', subtitleKey: 'hub.emptyBlackboardSub', Icon: Layers },
  { id: 'thread', labelKey: 'hub.tabThreadMenu', subtitleKey: 'hub.emptyThreadSub', Icon: MessagesSquare },
  { id: 'expert', labelKey: 'hub.tabExpertMenu', Icon: Cpu },
  { id: 'btw', labelKey: 'hub.tabBtwMenu', Icon: MessageCircleQuestion },
  { id: 'terminal', labelKey: 'hub.tabTerminalShort', subtitleKey: 'hub.emptyTerminalSub', Icon: Terminal },
];

function EnabledPanelRow({ item, onAdd }: { item: EmptyPanelOption; onAdd: (tab: RightSidebarTabId) => void }) {
  const { t } = useTranslation('workspace');
  const Icon = item.Icon;
  const subtitle = item.subtitleKey ? t(item.subtitleKey as never) : '';
  return (
    <button
      type="button"
      className="mbot-rs-empty__row"
      data-testid={`right-sidebar-empty-add-${item.id}`}
      onClick={() => onAdd(item.id)}
    >
      <span className="mbot-rs-empty__row-lead">
        <span className="mbot-rs-empty__row-icon"><Icon size={15} aria-hidden={true} /></span>
        <span className="mbot-rs-empty__row-text">
          <span className="mbot-rs-empty__row-label">{t(item.labelKey as never)}</span>
          {subtitle ? <span className="mbot-rs-empty__row-sub">{subtitle}</span> : null}
        </span>
      </span>
      <Plus size={14} className="mbot-rs-empty__row-plus" aria-hidden="true" />
    </button>
  );
}

function DisabledPanelRow({ label, subtitle, Icon }: { label: string; subtitle: string; Icon: IconComp }) {
  const { t } = useTranslation('workspace');
  return (
    <button type="button" className="mbot-rs-empty__row mbot-rs-empty__row--disabled" disabled aria-disabled="true">
      <span className="mbot-rs-empty__row-lead">
        <span className="mbot-rs-empty__row-icon"><Icon size={15} aria-hidden={true} /></span>
        <span className="mbot-rs-empty__row-text">
          <span className="mbot-rs-empty__row-label">{label}</span>
          <span className="mbot-rs-empty__row-sub">{subtitle}</span>
        </span>
      </span>
      <span className="mbot-rs-empty__row-tag">{t('hub.emptyPendingTag')}</span>
    </button>
  );
}

export function RightSidebarEmptyState({ onAddTab }: RightSidebarEmptyStateProps) {
  const { t } = useTranslation('workspace');
  return (
    <div className="mbot-rs-empty" data-testid="right-sidebar-empty-state">
      <div className="mbot-rs-empty__card">
        <div className="mbot-rs-empty__head">
          <div className="mbot-rs-empty__title">{t('hub.emptyTitle')}</div>
          <div className="mbot-rs-empty__subtitle">{t('hub.addPanel')}</div>
        </div>
        <div className="mbot-rs-empty__list" role="list">
          {ENABLED_OPTIONS.map((item) => <EnabledPanelRow key={item.id} item={item} onAdd={onAddTab} />)}
          <DisabledPanelRow label={t('hub.emptyReviewTitle')} subtitle={t('hub.emptyReviewSub')} Icon={GitPullRequest} />
        </div>
      </div>
    </div>
  );
}
