/**
 * Purpose: 46px unified Right Sidebar TabBar with on-demand openTabs, per-tab close, `+` add dropdown, drag spacer, and restore/maximize controls.
 * Context: Rendered at the top of WorkspaceHubPane; keeps functions <= 50 lines and erasableSyntaxOnly-compliant.
 * Exports/Usage: Export RightSidebarTabBar and RightSidebarTabBarProps from './RightSidebarTabBar.tsx'.
 * Prerequisites: React 19, lucide-react, ./workspaceHubStore.ts.
 */
import { useEffect, useRef, useState, type ComponentType, type RefObject } from 'react';
import {
  Activity,
  Cpu,
  FileDiff,
  FolderSearch,
  Layers,
  Maximize2,
  MessageCircleQuestion,
  MessagesSquare,
  Minimize2,
  PanelLeftOpen,
  Plus,
  Terminal,
  X,
} from 'lucide-react';
import { useDaemonStore } from '../../store/daemonStore.ts';
import { useMobileNav } from '../sidebar/mobileNavContext.ts';
import { useSidebarPeekContext } from '../sidebar/useSidebarPeek.ts';
import type { RightSidebarTabId } from './workspaceHubStore.ts';

export interface CollapsedSidebarAlertInput {
  readonly unreadTerminal?: boolean | number;
  readonly pendingApprovals?: boolean | number;
  readonly hasTurnDiff?: boolean;
  readonly activeBgTasks?: boolean | number;
}

export function hasCollapsedSidebarAlert(input: CollapsedSidebarAlertInput): boolean {
  const hasUnreadTerminal = typeof input.unreadTerminal === 'number' ? input.unreadTerminal > 0 : Boolean(input.unreadTerminal);
  const hasPendingApprovals = typeof input.pendingApprovals === 'number' ? input.pendingApprovals > 0 : Boolean(input.pendingApprovals);
  const hasActiveBgTasks = typeof input.activeBgTasks === 'number' ? input.activeBgTasks > 0 : Boolean(input.activeBgTasks);
  return Boolean(hasUnreadTerminal || hasPendingApprovals || input.hasTurnDiff || hasActiveBgTasks);
}

export interface RightSidebarTabBarProps {
  openTabs: readonly RightSidebarTabId[];
  activeTab: RightSidebarTabId | null;
  maximized: boolean;
  isGroupChat?: boolean;
  runningTaskCount: number;
  blackboardActiveCount: number;
  unreadTerminal?: boolean | number;
  pendingApprovals?: boolean | number;
  hasTurnDiff?: boolean;
  onSelectTab: (tab: RightSidebarTabId) => void;
  onCloseTab?: (tab: RightSidebarTabId) => void;
  onAddTab?: (tab: RightSidebarTabId) => void;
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
  { id: 'diff', label: '变更', menuLabel: '代码变更 (Diff)', Icon: FileDiff },
  { id: 'tasks', label: '任务', menuLabel: '后台任务', Icon: Activity },
  { id: 'blackboard', label: '黑板', menuLabel: '群组黑板', Icon: Layers },
  { id: 'thread', label: '话题', menuLabel: '话题讨论', Icon: MessagesSquare },
  { id: 'expert', label: '专家模式', menuLabel: '专家模式', Icon: Cpu },
  { id: 'btw', label: '侧边追问', menuLabel: '侧边追问', Icon: MessageCircleQuestion },
  { id: 'terminal', label: '终端', menuLabel: '集成终端', Icon: Terminal },
];

const TAB_META_MAP = new Map<RightSidebarTabId, TabMeta>(TAB_METAS.map((item) => [item.id, item]));

const TAB_DISPLAY_LABELS: Partial<Record<RightSidebarTabId, string>> = {
  expert: '专家',
  btw: '追问',
};

function getVisibleTabIds(
  isGroupChat: boolean,
  openTabs: readonly RightSidebarTabId[],
  activeTab: RightSidebarTabId | null,
): RightSidebarTabId[] {
  const showBlackboard = isGroupChat || openTabs.includes('blackboard') || activeTab === 'blackboard';
  const ordered: RightSidebarTabId[] = [];
  const pushUnique = (tabId: RightSidebarTabId | null): void => {
    if (!tabId || !TAB_META_MAP.has(tabId) || ordered.includes(tabId)) return;
    if (tabId === 'blackboard' && !showBlackboard) return;
    ordered.push(tabId);
  };
  for (const tabId of openTabs) pushUnique(tabId);
  pushUnique(activeTab);
  return ordered;
}

function getAvailableAddTabs(
  isGroupChat: boolean,
  visibleTabIds: readonly RightSidebarTabId[],
): readonly TabMeta[] {
  return TAB_METAS.filter((meta) => {
    if (meta.id === 'blackboard' && !isGroupChat) return false;
    return !visibleTabIds.includes(meta.id);
  });
}

function useDismissibleMenu(containerRef: RefObject<HTMLDivElement | null>) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && containerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, containerRef]);

  return { open, setOpen };
}

interface FlatTabItemProps {
  tabId: RightSidebarTabId;
  active: boolean;
  badgeCount: number;
  badgePulse: boolean;
  onSelect: () => void;
  onClose: () => void;
}

function FlatTabItem({ tabId, active, badgeCount, badgePulse, onSelect, onClose }: FlatTabItemProps) {
  const meta = TAB_META_MAP.get(tabId);
  if (!meta) return null;
  const Icon = meta.Icon;
  const displayLabel = TAB_DISPLAY_LABELS[tabId] ?? meta.label;

  return (
    <div className={`mbot-rs-tab${active ? ' mbot-rs-tab--active' : ''}`}>
      <button
        type="button"
        role="tab"
        aria-selected={active}
        tabIndex={active ? 0 : -1}
        title={meta.menuLabel}
        aria-label={meta.menuLabel}
        className="mbot-rs-tab__trigger"
        data-testid={`right-sidebar-tab-${tabId}`}
        onClick={onSelect}
      >
        <Icon size={13} className="mbot-rs-tab__icon" aria-hidden={true} />
        <span className="mbot-rs-tab__label">{displayLabel}</span>
        {badgeCount > 0 ? (
          <span className={`mbot-rs-tab__badge${badgePulse ? ' mbot-rs-tab__badge--pulse' : ''}`}>{badgeCount}</span>
        ) : null}
      </button>
      <button
        type="button"
        className="mbot-rs-tab__close"
        aria-label={`关闭${meta.label}`}
        title={`关闭${meta.label}`}
        data-testid={`right-sidebar-tab-close-${tabId}`}
        onClick={(e) => { e.stopPropagation(); onClose(); }}
      >
        <X size={11} aria-hidden="true" />
      </button>
    </div>
  );
}

function AddMenuOption({ meta, onPick }: { meta: TabMeta; onPick: (id: RightSidebarTabId) => void }) {
  const Icon = meta.Icon;
  return (
    <button
      type="button"
      role="menuitem"
      className="mbot-rs-dropdown__item"
      data-testid={`right-sidebar-add-item-${meta.id}`}
      onClick={() => onPick(meta.id)}
    >
      <span className="mbot-rs-dropdown__lead">
        <Icon size={13} aria-hidden={true} />
        <span>{meta.menuLabel}</span>
      </span>
    </button>
  );
}

function RightSidebarAddMenu({
  availableTabs,
  onAddTab,
}: {
  availableTabs: readonly TabMeta[];
  onAddTab?: (tab: RightSidebarTabId) => void;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const { open, setOpen } = useDismissibleMenu(wrapRef);
  if (availableTabs.length === 0) return null;

  return (
    <div ref={wrapRef} className="mbot-rs-add-wrap">
      <button
        type="button"
        className="mbot-rs-icon-btn mbot-rs-add-btn"
        aria-label="添加面板"
        title="添加面板"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="right-sidebar-add-tab-btn"
        onClick={() => setOpen((prev) => !prev)}
      >
        <Plus size={14} aria-hidden="true" />
      </button>
      {open ? (
        <div className="mbot-rs-dropdown mbot-rs-add-menu" role="menu" aria-label="添加面板" data-testid="right-sidebar-add-menu">
          {availableTabs.map((meta) => (
            <AddMenuOption key={meta.id} meta={meta} onPick={(id) => { onAddTab?.(id); setOpen(false); }} />
          ))}
        </div>
      ) : null}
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
        className={`mbot-rs-icon-btn${maximized ? ' mbot-rs-icon-btn--active mbot-rs-restore-btn' : ''}`}
        aria-label={maximized ? '退出最大化' : '最大化右侧栏'}
        title={maximized ? '退出最大化 / 还原' : '最大化'}
        aria-pressed={maximized}
        data-testid="right-sidebar-maximize-btn"
        onClick={onToggleMaximize}
      >
        {maximized ? (
          <>
            <Minimize2 size={13} aria-hidden="true" />
            <span className="mbot-rs-restore-btn__label">还原</span>
          </>
        ) : (
          <Maximize2 size={14} aria-hidden="true" />
        )}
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

function CollapsedAlertDot() {
  return (
    <span
      className="mbot-rs-alert-dot"
      data-testid="collapsed-sidebar-alert-dot"
      role="status"
      aria-label="侧栏有待处理提醒"
      style={{ position: 'absolute', top: '4px', right: '4px', width: '7px', height: '7px', borderRadius: 'var(--radius-full)', backgroundColor: 'var(--status-warn)', pointerEvents: 'none' }}
    />
  );
}

function MaximizedHubExpandButton({
  maximized,
  alertInput,
}: {
  maximized: boolean;
  alertInput: CollapsedSidebarAlertInput;
}) {
  const { isMobile } = useMobileNav();
  const peek = useSidebarPeekContext();
  const storeCollapsed = useDaemonStore((s) => s.sidebarCollapsed);
  const storePendingApprovals = useDaemonStore((s) => {
    const convId = s.activeConversationId;
    if (!convId) return false;
    return (s.permissionsByConv[convId] ?? []).some((t) => t.status === 'pending');
  });
  const sidebarCollapsed = peek.hasProvider ? peek.effectiveCollapsed : storeCollapsed;
  if (!maximized || isMobile || !sidebarCollapsed) return null;
  const hasAlert = hasCollapsedSidebarAlert({
    ...alertInput,
    pendingApprovals: alertInput.pendingApprovals ?? storePendingApprovals,
  });
  const label = hasAlert ? '展开侧栏 (⌘\\) · 有待处理提醒' : '展开侧栏 (⌘\\)';
  return (
    <button
      type="button"
      className="mbot-rs-icon-btn mbot-header-expand-btn"
      aria-label={label}
      title={label}
      data-testid="sidebar-expand-btn"
      style={{ position: 'relative' }}
      onMouseEnter={peek.openPeek}
      onMouseLeave={peek.scheduleClosePeek}
      onClick={peek.expandSidebar}
    >
      <PanelLeftOpen size={15} aria-hidden="true" />
      {hasAlert ? <CollapsedAlertDot /> : null}
    </button>
  );
}

export function RightSidebarTabBar({
  openTabs,
  activeTab,
  maximized,
  isGroupChat = false,
  runningTaskCount,
  blackboardActiveCount,
  unreadTerminal,
  pendingApprovals,
  hasTurnDiff,
  onSelectTab,
  onCloseTab,
  onAddTab,
  onToggleMaximize,
  onClosePanel,
}: RightSidebarTabBarProps) {
  const visibleTabIds = getVisibleTabIds(isGroupChat, openTabs, activeTab);
  const availableToAdd = getAvailableAddTabs(isGroupChat, visibleTabIds);

  return (
    <header className="mbot-rs-topbar" data-testid="right-sidebar-topbar" data-tauri-drag-region="">
      <div className="mbot-rs-topbar__left">
        <MaximizedHubExpandButton
          maximized={maximized}
          alertInput={{ unreadTerminal, pendingApprovals, hasTurnDiff, activeBgTasks: runningTaskCount }}
        />
        <div className="mbot-rs-tabs" role="tablist" aria-label="右侧栏面板">
          {visibleTabIds.map((tabId) => (
            <FlatTabItem
              key={tabId}
              tabId={tabId}
              active={activeTab === tabId}
              badgeCount={tabId === 'tasks' ? runningTaskCount : tabId === 'blackboard' ? blackboardActiveCount : 0}
              badgePulse={tabId === 'tasks' && runningTaskCount > 0}
              onSelect={() => onSelectTab(tabId)}
              onClose={() => onCloseTab?.(tabId)}
            />
          ))}
        </div>
        <RightSidebarAddMenu availableTabs={availableToAdd} onAddTab={onAddTab} />
      </div>
      <div className="mbot-rs-drag-spacer mbot-drag-spacer" data-tauri-drag-region="" />
      <TopBarActions maximized={maximized} onToggleMaximize={onToggleMaximize} onClosePanel={onClosePanel} />
    </header>
  );
}
