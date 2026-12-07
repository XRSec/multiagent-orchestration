/**
 * Purpose: Cindy-style 0-tab welcome panel inside Right Sidebar offering one-click panel additions and placeholder slots.
 * Context: Rendered by WorkspaceHubPane when openTabs is empty or activeTab is null.
 * Exports/Usage: Export RightSidebarEmptyState and RightSidebarEmptyStateProps from './RightSidebarEmptyState.tsx'.
 * Prerequisites: React 19, lucide-react, ./workspaceHubStore.ts.
 */
import type { ComponentType } from 'react';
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
  readonly label: string;
  readonly subtitle: string;
  readonly Icon: IconComp;
}

const ENABLED_OPTIONS: readonly EmptyPanelOption[] = [
  { id: 'files', label: '文件浏览器', subtitle: '工作区目录与文件搜索', Icon: FolderSearch },
  { id: 'tasks', label: '后台任务', subtitle: '子 Agent、命令与委派进度', Icon: Activity },
  { id: 'blackboard', label: '群组黑板', subtitle: 'G/S/U 摘要卡片与事件流', Icon: Layers },
  { id: 'thread', label: '话题讨论', subtitle: '隔离支线回复与上下文', Icon: MessagesSquare },
  { id: 'expert', label: '专家模式', subtitle: '', Icon: Cpu },
  { id: 'btw', label: '侧边追问', subtitle: '', Icon: MessageCircleQuestion },
];

function EnabledPanelRow({ item, onAdd }: { item: EmptyPanelOption; onAdd: (tab: RightSidebarTabId) => void }) {
  const Icon = item.Icon;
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
          <span className="mbot-rs-empty__row-label">{item.label}</span>
          {item.subtitle ? <span className="mbot-rs-empty__row-sub">{item.subtitle}</span> : null}
        </span>
      </span>
      <Plus size={14} className="mbot-rs-empty__row-plus" aria-hidden="true" />
    </button>
  );
}

function DisabledPanelRow({ label, subtitle, Icon }: { label: string; subtitle: string; Icon: IconComp }) {
  return (
    <button type="button" className="mbot-rs-empty__row mbot-rs-empty__row--disabled" disabled aria-disabled="true">
      <span className="mbot-rs-empty__row-lead">
        <span className="mbot-rs-empty__row-icon"><Icon size={15} aria-hidden={true} /></span>
        <span className="mbot-rs-empty__row-text">
          <span className="mbot-rs-empty__row-label">{label}</span>
          <span className="mbot-rs-empty__row-sub">{subtitle}</span>
        </span>
      </span>
      <span className="mbot-rs-empty__row-tag">待接入</span>
    </button>
  );
}

export function RightSidebarEmptyState({ onAddTab }: RightSidebarEmptyStateProps) {
  return (
    <div className="mbot-rs-empty" data-testid="right-sidebar-empty-state">
      <div className="mbot-rs-empty__card">
        <div className="mbot-rs-empty__head">
          <div className="mbot-rs-empty__title">右侧栏</div>
          <div className="mbot-rs-empty__subtitle">添加面板</div>
        </div>
        <div className="mbot-rs-empty__list" role="list">
          {ENABLED_OPTIONS.map((item) => <EnabledPanelRow key={item.id} item={item} onAdd={onAddTab} />)}
          <DisabledPanelRow label="审查" subtitle="变更 Diff 审阅（⌘D）" Icon={GitPullRequest} />
          <DisabledPanelRow label="终端" subtitle="集成终端会话（^`）" Icon={Terminal} />
        </div>
      </div>
    </div>
  );
}
