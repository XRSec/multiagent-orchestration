/**
 * Purpose: Full SettingsView hub integrating left secondary navigation (with Esc back-to-chat) and 4 mounted management panes.
 * Context: Houses General/Diagnostics, Partners CRUD, Inline Session Import, and RoutinesView without deleting any existing feature.
 * Exports/Usage: Export SettingsView from './SettingsView.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../partners/*, ../routines/*.
 */
import type { ReactNode } from 'react';
import {
  ArrowLeft,
  BarChart3,
  Blocks,
  CalendarClock,
  Cpu,
  Download,
  Globe,
  Server,
  SlidersHorizontal,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { CountBadge } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { SettingsTabId } from '../../types/index.ts';
import { PartnersView } from '../partners/index.ts';
import { RoutinesView } from '../routines/index.ts';
import { countUnimportedCandidates } from '../sidebar/sidebarSelectors.ts';
import { resolveSidebarSettingsAlert } from '../sidebar/SidebarFooterBar.tsx';
import { CapabilitiesHubSection } from './CapabilitiesHubSection.tsx';
import { DaemonSettingsSection } from './DaemonSettingsSection.tsx';
import { EnginesSettingsSection } from './EnginesSettingsSection.tsx';
import { GeneralSettingsSection } from './GeneralSettingsSection.tsx';
import { InlineSessionImportSection } from './InlineSessionImportSection.tsx';
import { RemoteAccessSettingsSection } from './remote/index.ts';
import { SettingsEnvSwitcher } from './SettingsEnvSwitcher.tsx';
import { UsageSettingsSection } from './usage/UsageSettingsSection.tsx';
import './settings.css';

interface SettingsNavSpec {
  id: SettingsTabId;
  label: string;
  icon: LucideIcon;
  count?: number;
  alertTone?: 'warn' | 'danger' | null;
}

function SettingsTopBar({
  activeLabel,
  onBackToChat,
}: {
  readonly activeLabel: string;
  readonly onBackToChat: () => void;
}) {
  return (
    <header className="mbot-settings-topbar" data-tauri-drag-region="">
      <div className="mbot-settings-topbar__left">
        <button type="button" className="mbot-settings-back-btn" onClick={onBackToChat}>
          <ArrowLeft size={15} strokeWidth={1.9} aria-hidden="true" />
          <span>返回对话</span>
          <kbd className="mbot-settings-back-btn__kbd">Esc</kbd>
        </button>
        <span className="mbot-settings-topbar__divider" aria-hidden="true" />
        <div className="mbot-settings-topbar__crumb">
          <span className="mbot-settings-topbar__root">工作台设置</span>
          <span className="mbot-settings-topbar__sep" aria-hidden="true">/</span>
          <span className="mbot-settings-topbar__current">{activeLabel}</span>
        </div>
      </div>
      <div className="mbot-drag-spacer" data-tauri-drag-region="" />
    </header>
  );
}

function SettingsSidebarNavItem({
  item,
  active,
  onSelectTab,
}: {
  item: SettingsNavSpec;
  active: boolean;
  onSelectTab: (tab: SettingsTabId) => void;
}) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      aria-current={active ? 'page' : undefined}
      className={`mbot-settings-nav__item${active ? ' mbot-settings-nav__item--active' : ''}`}
      onClick={() => onSelectTab(item.id)}
    >
      <Icon size={15} strokeWidth={1.8} aria-hidden="true" />
      <span className="mbot-settings-nav__label">{item.label}</span>
      {item.alertTone ? (
        <span className={`mbot-sidebar-settings-btn__dot mbot-sidebar-settings-btn__dot--${item.alertTone}`} style={{ position: 'static' }} aria-hidden="true" />
      ) : item.count && item.count > 0 ? (
        <CountBadge count={item.count} label={`${item.label} ${item.count}`} />
      ) : null}
    </button>
  );
}

function SettingsSidebarNav({
  activeTab,
  items,
  onSelectTab,
}: {
  activeTab: SettingsTabId;
  items: readonly SettingsNavSpec[];
  onSelectTab: (tab: SettingsTabId) => void;
}) {
  return (
    <aside className="mbot-settings-nav" aria-label="设置中心分类导航">
      <SettingsEnvSwitcher />
      <div className="mbot-settings-nav__group-label">分类导航</div>
      <nav className="mbot-settings-nav__list">
        {items.map((item) => (
          <SettingsSidebarNavItem key={item.id} item={item} active={activeTab === item.id} onSelectTab={onSelectTab} />
        ))}
      </nav>
    </aside>
  );
}

function SettingsActiveTabPane({ activeTab }: { readonly activeTab: SettingsTabId }) {
  if (activeTab === 'general') return <GeneralSettingsSection />;
  if (activeTab === 'engines') return <EnginesSettingsSection />;
  if (activeTab === 'partners') return <PartnersView />;
  if (activeTab === 'capabilities') return <CapabilitiesHubSection />;
  if (activeTab === 'imports') return <InlineSessionImportSection />;
  if (activeTab === 'usage') return <UsageSettingsSection />;
  if (activeTab === 'remote') return <RemoteAccessSettingsSection />;
  if (activeTab === 'daemon') return <DaemonSettingsSection />;
  return <RoutinesView />;
}

export function SettingsView({ errorBanner }: { readonly errorBanner?: ReactNode } = {}) {
  const activeTab = useDaemonStore((s) => s.activeSettingsTab);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const health = useDaemonStore((s) => s.health);
  const partnersCount = useDaemonStore((s) => s.partners.length);
  const capabilitiesCount = useDaemonStore((s) => s.capabilities.skills.length + s.capabilities.mcpServers.length);
  const importScan = useDaemonStore((s) => s.importScan);
  const routinesCount = useDaemonStore((s) => s.routines.length);
  const alert = resolveSidebarSettingsAlert(connectionStatus, health);
  const unimportedCount = countUnimportedCandidates(importScan);

  const navItems: readonly SettingsNavSpec[] = [
    { id: 'partners', label: '伙伴工坊', icon: Users, count: partnersCount },
    { id: 'capabilities', label: '能力库 (Skills & MCP)', icon: Blocks, count: capabilitiesCount },
    { id: 'engines', label: '模型供应商', icon: Cpu },
    { id: 'routines', label: '定时任务', icon: CalendarClock, count: routinesCount },
    { id: 'imports', label: '会话导入与接力', icon: Download, count: unimportedCount },
    { id: 'general', label: '通用与运行环境', icon: SlidersHorizontal },
    { id: 'usage', label: '使用情况', icon: BarChart3 },
    { id: 'remote', label: '远程访问', icon: Globe },
    { id: 'daemon', label: '守护进程', icon: Server, alertTone: alert.tone },
  ];

  const activeLabel = navItems.find((item) => item.id === activeTab)?.label ?? '通用与运行环境';
  const isSplitTab = activeTab === 'engines' || activeTab === 'partners';
  const isWideTab = isSplitTab || activeTab === 'capabilities' || activeTab === 'routines' || activeTab === 'usage';
  const mainClass = isSplitTab ? 'mbot-settings-main mbot-settings-main--split' : 'mbot-settings-main';
  const contentClass = [
    'mbot-settings-content',
    isWideTab ? 'mbot-settings-content--wide' : '',
    isSplitTab ? 'mbot-settings-content--split' : '',
  ].filter(Boolean).join(' ');

  return (
    <div className="mbot-settings-shell" data-testid="settings-view">
      <SettingsTopBar activeLabel={activeLabel} onBackToChat={() => daemonStore.closeSettings()} />
      {errorBanner}
      <div className="mbot-settings-body">
        <SettingsSidebarNav activeTab={activeTab} items={navItems} onSelectTab={(tab) => daemonStore.setActiveSettingsTab(tab)} />
        <div className={mainClass}>
          <div className={contentClass}>
            <SettingsActiveTabPane activeTab={activeTab} />
          </div>
        </div>
      </div>
    </div>
  );
}
