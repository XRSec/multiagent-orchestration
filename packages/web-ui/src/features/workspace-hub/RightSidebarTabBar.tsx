/**
 * Purpose: 46px Cindy-style unified TabBar with open panel pills, bare `+` add-panel dropdown, maximize toggle, and close button.
 * Context: Rendered at the top of WorkspaceHubPane (RightSidebarShell); keeps functions <= 50 lines and erasableSyntaxOnly-compliant.
 * Exports/Usage: Export RightSidebarTabBar and RightSidebarTabBarProps from './RightSidebarTabBar.tsx'.
 * Prerequisites: React 19, lucide-react, ./workspaceHubStore.ts.
 */
import { useEffect, useRef, useState, type ComponentType } from 'react';
import {
  Activity,
  Cpu,
  FolderSearch,
  GitPullRequest,
  Layers,
  Maximize2,
  MessageCircleQuestion,
  MessagesSquare,
  Minimize2,
  Plus,
  Terminal,
  X,
} from 'lucide-react';
import type { RightSidebarTabId } from './workspaceHubStore.ts';

export interface RightSidebarTabBarProps {
  openTabs: readonly RightSidebarTabId[];
  activeTab: RightSidebarTabId | null;
  maximized: boolean;
  runningTaskCount: number;
  blackboardActiveCount: number;
  onSelectTab: (tab: RightSidebarTabId) => void;
  onCloseTab: (tab: RightSidebarTabId) => void;
  onAddTab: (tab: RightSidebarTabId) => void;
  onToggleMaximize: () => void;
  onClosePanel: () => void;
}

interface TabMeta {
  readonly id: RightSidebarTabId;
  readonly label: string;
  readonly menuLabel: string;
  readonly Icon: ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean }>;
}

const TAB_METAS: readonly TabMeta[] = [
  { id: 'files', label: '文件', menuLabel: '文件浏览器', Icon: FolderSearch },
  { id: 'tasks', label: '任务', menuLabel: '后台任务', Icon: Activity },
  { id: 'blackboard', label: '黑板', menuLabel: '群组黑板', Icon: Layers },
  { id: 'thread', label: '话题', menuLabel: '话题讨论', Icon: MessagesSquare },
  { id: 'expert', label: '专家模式', menuLabel: '专家模式', Icon: Cpu },
  { id: 'btw', label: '侧边追问', menuLabel: '侧边追问', Icon: MessageCircleQuestion },
];

const TAB_META_MAP = new Map<RightSidebarTabId, TabMeta>(TAB_METAS.map((item) => [item.id, item]));

function useDropdownDismiss(open: boolean, wrapRef: React.RefObject<HTMLDivElement | null>, onClose: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
    };
    const onPointerDown = (event: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [open, wrapRef, onClose]);
}

function TabPillItem({
  tabId,
  active,
  badgeCount,
  badgePulse,
  onSelect,
  onClose,
}: {
  tabId: RightSidebarTabId;
  active: boolean;
  badgeCount: number;
  badgePulse: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  const meta = TAB_META_MAP.get(tabId);
  if (!meta) return null;
  const Icon = meta.Icon;
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); }
  };

  return (
    <div
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      title={meta.menuLabel}
      className={`mbot-rs-tab${active ? ' mbot-rs-tab--active' : ''}`}
      data-testid={`right-sidebar-tab-${tabId}`}
      onClick={onSelect}
      onKeyDown={handleKeyDown}
    >
      <Icon size={13} className="mbot-rs-tab__icon" aria-hidden={true} />
      <span className="mbot-rs-tab__label">{meta.label}</span>
      {badgeCount > 0 ? (
        <span className={`mbot-rs-tab__badge${badgePulse ? ' mbot-rs-tab__badge--pulse' : ''}`}>{badgeCount}</span>
      ) : null}
      <button
        type="button"
        className="mbot-rs-tab__close"
        aria-label={`关闭${meta.menuLabel}`}
        onClick={(e) => { e.stopPropagation(); onClose(); }}
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function AddTabDropdown({
  openTabs,
  onSelect,
}: {
  openTabs: readonly RightSidebarTabId[];
  onSelect: (tab: RightSidebarTabId) => void;
}) {
  return (
    <div className="mbot-rs-dropdown" role="menu" aria-label="添加面板" data-testid="right-sidebar-add-menu">
      {TAB_METAS.map((meta) => {
        const Icon = meta.Icon;
        return (
          <button key={meta.id} type="button" role="menuitem" className="mbot-rs-dropdown__item" onClick={() => onSelect(meta.id)}>
            <span className="mbot-rs-dropdown__lead"><Icon size={14} aria-hidden={true} /><span>{meta.menuLabel}</span></span>
            {openTabs.includes(meta.id) ? <span className="mbot-rs-dropdown__hint">已打开</span> : null}
          </button>
        );
      })}
      <div className="mbot-rs-dropdown__divider" role="separator" />
      <button type="button" role="menuitem" className="mbot-rs-dropdown__item mbot-rs-dropdown__item--disabled" disabled>
        <span className="mbot-rs-dropdown__lead"><GitPullRequest size={14} aria-hidden="true" /><span>审查</span></span>
        <span className="mbot-rs-dropdown__hint">⌘D · 待接入</span>
      </button>
      <button type="button" role="menuitem" className="mbot-rs-dropdown__item mbot-rs-dropdown__item--disabled" disabled>
        <span className="mbot-rs-dropdown__lead"><Terminal size={14} aria-hidden="true" /><span>终端</span></span>
        <span className="mbot-rs-dropdown__hint">^` · 待接入</span>
      </button>
    </div>
  );
}

function TopBarAddButton({ openTabs, onAddTab }: { openTabs: readonly RightSidebarTabId[]; onAddTab: (tab: RightSidebarTabId) => void }) {
  const [addOpen, setAddOpen] = useState(false);
  const addWrapRef = useRef<HTMLDivElement | null>(null);
  useDropdownDismiss(addOpen, addWrapRef, () => setAddOpen(false));

  return (
    <div ref={addWrapRef} className="mbot-rs-add-wrap">
      <button
        type="button"
        className={`mbot-rs-icon-btn${addOpen ? ' mbot-rs-icon-btn--active' : ''}`}
        aria-label="添加右侧栏面板"
        title="添加面板"
        aria-haspopup="menu"
        aria-expanded={addOpen}
        data-testid="right-sidebar-add-btn"
        onClick={() => setAddOpen((prev) => !prev)}
      >
        <Plus size={15} aria-hidden="true" />
      </button>
      {addOpen ? <AddTabDropdown openTabs={openTabs} onSelect={(tab) => { onAddTab(tab); setAddOpen(false); }} /> : null}
    </div>
  );
}

function TopBarActions({
  maximized,
  onToggleMaximize,
  onClosePanel,
}: {
  maximized: boolean;
  onToggleMaximize: () => void;
  onClosePanel: () => void;
}) {
  return (
    <div className="mbot-rs-topbar__actions">
      <button
        type="button"
        className={`mbot-rs-icon-btn${maximized ? ' mbot-rs-icon-btn--active' : ''}`}
        aria-label={maximized ? '还原右侧栏宽度' : '最大化右侧栏'}
        title={maximized ? '还原' : '最大化'}
        aria-pressed={maximized}
        data-testid="right-sidebar-maximize-btn"
        onClick={onToggleMaximize}
      >
        {maximized ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
      </button>
      <button
        type="button"
        className="mbot-rs-icon-btn"
        aria-label="关闭右侧栏"
        title="关闭右侧栏"
        data-testid="right-sidebar-close-btn"
        onClick={onClosePanel}
      >
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
}

export function RightSidebarTabBar({
  openTabs,
  activeTab,
  maximized,
  runningTaskCount,
  blackboardActiveCount,
  onSelectTab,
  onCloseTab,
  onAddTab,
  onToggleMaximize,
  onClosePanel,
}: RightSidebarTabBarProps) {
  return (
    <header className="mbot-rs-topbar" data-testid="right-sidebar-topbar">
      <div className="mbot-rs-topbar__left">
        <div className="mbot-rs-tabs" role="tablist" aria-label="右侧栏面板">
          {openTabs.map((tabId) => (
            <TabPillItem
              key={tabId}
              tabId={tabId}
              active={activeTab === tabId}
              badgeCount={tabId === 'tasks' ? runningTaskCount : tabId === 'blackboard' ? blackboardActiveCount : 0}
              badgePulse={tabId === 'tasks' && runningTaskCount > 0}
              onSelect={() => onSelectTab(tabId)}
              onClose={() => onCloseTab(tabId)}
            />
          ))}
        </div>
        <TopBarAddButton openTabs={openTabs} onAddTab={onAddTab} />
      </div>
      <TopBarActions maximized={maximized} onToggleMaximize={onToggleMaximize} onClosePanel={onClosePanel} />
    </header>
  );
}
