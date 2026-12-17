/**
 * Purpose: Full SettingsView hub integrating left secondary navigation (with Esc back-to-chat) and 4 mounted management panes.
 * Context: Houses General/Diagnostics, Partners CRUD, Inline Session Import, and RoutinesView without deleting any existing feature.
 * Exports/Usage: Export SettingsView from './SettingsView.tsx' or './index.ts'.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../partners/*, ../routines/*.
 */
import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  ArrowRightLeft,
  BarChart3,
  Blocks,
  CalendarClock,
  Cpu,
  Download,
  Globe,
  Radio,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { CountBadge } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import type { SettingsTabId } from '../../types/index.ts';
import { isAndroidShell, openAndroidHostSwitcher, reloadAndroidLiveUi } from '../../utils/androidShellBridge.ts';
import { hasConnectedRemoteHost, isPureRemoteClient } from '../../utils/clientCapabilities.ts';
import { PartnersView } from '../partners/index.ts';
import { RoutinesView } from '../routines/index.ts';
import { countUnimportedCandidates } from '../sidebar/sidebarSelectors.ts';
import { resolveSidebarSettingsAlert } from '../sidebar/SidebarFooterBar.tsx';
import { CapabilitiesHubSection } from './CapabilitiesHubSection.tsx';
import { DaemonSettingsSection } from './DaemonSettingsSection.tsx';
import { EnginesSettingsSection } from './EnginesSettingsSection.tsx';
import { GeneralSettingsSection } from './GeneralSettingsSection.tsx';
import { InlineSessionImportSection } from './InlineSessionImportSection.tsx';
import { CallbackSettingsSection } from './callbacks/index.ts';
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

function SettingsTopBarAndroidActions() {
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-settings-topbar__actions" data-testid="settings-android-topbar-actions">
      <button
        type="button"
        className="mbot-settings-back-btn"
        title={t('view.topBar.androidRefreshTitle')}
        data-testid="settings-android-refresh-btn"
        onClick={() => { reloadAndroidLiveUi(); }}
      >
        <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
        <span>{t('view.topBar.androidRefreshBtn')}</span>
      </button>
      <button
        type="button"
        className="mbot-settings-back-btn"
        data-testid="settings-android-switcher-btn"
        onClick={() => { openAndroidHostSwitcher(); }}
      >
        <ArrowRightLeft size={14} strokeWidth={1.8} aria-hidden="true" />
        <span>{t('view.topBar.androidSwitchHostBtn')}</span>
      </button>
    </div>
  );
}

function SettingsTopBar({
  activeLabel,
  androidShell,
  onBackToChat,
}: {
  readonly activeLabel: string;
  readonly androidShell: boolean;
  readonly onBackToChat: () => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <header className="mbot-settings-topbar" data-tauri-drag-region="">
      <div className="mbot-settings-topbar__left">
        <button type="button" className="mbot-settings-back-btn" onClick={onBackToChat}>
          <ArrowLeft size={15} strokeWidth={1.9} aria-hidden="true" />
          <span>{t('view.topBar.backToChat')}</span>
          <kbd className="mbot-settings-back-btn__kbd">Esc</kbd>
        </button>
        <span className="mbot-settings-topbar__divider" aria-hidden="true" />
        <div className="mbot-settings-topbar__crumb">
          <span className="mbot-settings-topbar__root">{t('view.topBar.rootCrumb')}</span>
          <span className="mbot-settings-topbar__sep" aria-hidden="true">/</span>
          <span className="mbot-settings-topbar__current">{activeLabel}</span>
        </div>
      </div>
      <div className="mbot-drag-spacer" data-tauri-drag-region="" />
      {androidShell ? <SettingsTopBarAndroidActions /> : null}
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
  pureClient,
  onSelectTab,
}: {
  activeTab: SettingsTabId;
  items: readonly SettingsNavSpec[];
  pureClient: boolean;
  onSelectTab: (tab: SettingsTabId) => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <aside className="mbot-settings-nav" aria-label={t('view.nav.ariaLabel')}>
      <SettingsEnvSwitcher pureClient={pureClient} />
      <div className="mbot-settings-nav__group-label">{t('view.nav.groupLabel')}</div>
      <nav className="mbot-settings-nav__list">
        {items.map((item) => (
          <SettingsSidebarNavItem key={item.id} item={item} active={activeTab === item.id} onSelectTab={onSelectTab} />
        ))}
      </nav>
    </aside>
  );
}

function SettingsActiveTabPane({ activeTab, pureClient }: { readonly activeTab: SettingsTabId; readonly pureClient: boolean }) {
  if (activeTab === 'general') return <GeneralSettingsSection />;
  if (activeTab === 'engines') return <EnginesSettingsSection />;
  if (activeTab === 'partners') return <PartnersView />;
  if (activeTab === 'capabilities') return <CapabilitiesHubSection />;
  if (activeTab === 'imports') return <InlineSessionImportSection />;
  if (activeTab === 'usage') return <UsageSettingsSection />;
  if (activeTab === 'callbacks') return <CallbackSettingsSection />;
  if (activeTab === 'remote') return <RemoteAccessSettingsSection pureClient={pureClient} />;
  if (activeTab === 'daemon') return <DaemonSettingsSection />;
  return <RoutinesView />;
}

function buildSettingsNavItems(
  t: ReturnType<typeof useTranslation<'settings'>>['t'],
  params: {
    readonly partnersCount: number;
    readonly capabilitiesCount: number;
    readonly routinesCount: number;
    readonly unimportedCount: number;
    readonly alertTone: 'warn' | 'danger' | null;
    readonly pureClient: boolean;
    readonly hideDaemonTab: boolean;
  },
): readonly SettingsNavSpec[] {
  const items: SettingsNavSpec[] = [
    { id: 'partners', label: t('view.nav.partners'), icon: Users, count: params.partnersCount },
    { id: 'capabilities', label: t('view.nav.capabilities'), icon: Blocks, count: params.capabilitiesCount },
    { id: 'engines', label: t('view.nav.engines'), icon: Cpu },
    { id: 'routines', label: t('view.nav.routines'), icon: CalendarClock, count: params.routinesCount },
    { id: 'imports', label: t('view.nav.imports'), icon: Download, count: params.unimportedCount },
    { id: 'general', label: t('view.nav.general'), icon: SlidersHorizontal },
    { id: 'usage', label: t('view.nav.usage'), icon: BarChart3 },
  ];
  if (!params.hideDaemonTab) {
    items.push({ id: 'callbacks', label: t('view.nav.callbacks'), icon: Radio });
  }
  items.push({ id: 'remote', label: params.pureClient ? t('view.nav.remoteClient') : t('view.nav.remoteHost'), icon: Globe });
  if (!params.hideDaemonTab) {
    items.push({ id: 'daemon', label: t('view.nav.daemon'), icon: Server, alertTone: params.alertTone });
  }
  return items;
}

function computeSettingsLayoutClasses(activeTab: SettingsTabId) {
  const isSplitTab = activeTab === 'engines' || activeTab === 'partners';
  const isWideTab = isSplitTab || activeTab === 'capabilities' || activeTab === 'routines' || activeTab === 'usage';
  const mainClass = isSplitTab ? 'mbot-settings-main mbot-settings-main--split' : 'mbot-settings-main';
  const contentClass = ['mbot-settings-content', isWideTab ? 'mbot-settings-content--wide' : '', isSplitTab ? 'mbot-settings-content--split' : ''].filter(Boolean).join(' ');
  return { mainClass, contentClass };
}

export function SettingsView({
  errorBanner,
  pureClient: pureClientProp,
  androidShell: androidShellProp,
}: { readonly errorBanner?: ReactNode; readonly pureClient?: boolean; readonly androidShell?: boolean }) {
  const { t } = useTranslation('settings');
  const activeTab = useDaemonStore((s) => s.activeSettingsTab);
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const health = useDaemonStore((s) => s.health);
  const partnersCount = useDaemonStore((s) => s.partners.length);
  const capabilitiesCount = useDaemonStore((s) => s.capabilities.skills.length + s.capabilities.mcpServers.length);
  const importScan = useDaemonStore((s) => s.importScan);
  const routinesCount = useDaemonStore((s) => s.routines.length);

  const pureClient = pureClientProp ?? isPureRemoteClient();
  const androidShell = androidShellProp ?? isAndroidShell();
  const hideDaemonTab = pureClient && !hasConnectedRemoteHost({ daemonBaseUrl, connectionStatus, health });
  const hiddenHostTab = hideDaemonTab && (activeTab === 'daemon' || activeTab === 'callbacks');
  const effectiveTab: SettingsTabId = hiddenHostTab ? 'remote' : activeTab;

  useEffect(() => {
    if (hiddenHostTab) daemonStore.setActiveSettingsTab('remote');
  }, [hiddenHostTab]);

  const navItems = buildSettingsNavItems(t, {
    partnersCount, capabilitiesCount, routinesCount,
    unimportedCount: countUnimportedCandidates(importScan),
    alertTone: resolveSidebarSettingsAlert(connectionStatus, health).tone,
    pureClient, hideDaemonTab,
  });

  const activeLabel = navItems.find((item) => item.id === effectiveTab)?.label ?? t('view.nav.general');
  const { mainClass, contentClass } = computeSettingsLayoutClasses(effectiveTab);

  return (
    <div className="mbot-settings-shell" data-testid="settings-view">
      <SettingsTopBar activeLabel={activeLabel} androidShell={androidShell} onBackToChat={() => daemonStore.closeSettings()} />
      {errorBanner}
      <div className="mbot-settings-body">
        <SettingsSidebarNav activeTab={effectiveTab} items={navItems} pureClient={pureClient} onSelectTab={(tab) => daemonStore.setActiveSettingsTab(tab)} />
        <div className={mainClass}><div className={contentClass}><SettingsActiveTabPane activeTab={effectiveTab} pureClient={pureClient} /></div></div>
      </div>
    </div>
  );
}
