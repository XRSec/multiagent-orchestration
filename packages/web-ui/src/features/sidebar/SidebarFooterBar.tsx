/**
 * Purpose: Fixed bottom bar for SidebarPane featuring Settings, live Daemon connection status pill, theme toggle, and collapse control.
 * Context: Declutters the top sidebar header while keeping connection status accessible right beside Settings (opening General/Runtime health).
 * Exports/Usage: Export SidebarFooterBar, SidebarFooterBarProps, and pure shortcut/alert re-exports.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./sidebarShortcutsModel.ts.
 */
import { useTranslation } from 'react-i18next';
import { Moon, PanelLeftClose, Settings, Sun } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { Tooltip } from '../../components/ui/index.ts';
import { daemonStore } from '../../store/daemonStore.ts';
import { getActiveServerProfile, type SavedRemoteServerProfile } from '../../store/serverProfilesStore.ts';
import { resolveBrokerHealth, type ConnectionStatus, type DaemonHealthSnapshot, type ThemeMode } from '../../types/index.ts';
import {
  MobileSidebarUsageStrip,
  type MobileSidebarUsageSummary,
} from './MobileSidebarUsageStrip.tsx';
import {
  resolveSidebarSettingsAlert,
  resolveVisibleSidebarShortcuts,
  type SidebarSettingsAlert,
  type VisibleSidebarShortcutId,
} from './sidebarShortcutsModel.ts';

export {
  resolveSidebarSettingsAlert,
  resolveVisibleSidebarShortcuts,
  type MobileSidebarUsageSummary,
  type SidebarSettingsAlert,
  type VisibleSidebarShortcutId,
};

export interface SidebarFooterBarProps {
  settingsActive: boolean;
  connectionStatus: ConnectionStatus;
  health: DaemonHealthSnapshot | null;
  theme: ThemeMode;
  activeRemoteProfile?: SavedRemoteServerProfile | null;
  usageSummary?: MobileSidebarUsageSummary | null;
  onToggleSettings: () => void;
  onOpenRuntimeSettings?: () => void;
  onToggleTheme: () => void;
  onCollapseSidebar: () => void;
}

function resolveFooterConnTip(connectionStatus: ConnectionStatus, health: DaemonHealthSnapshot | null): string {
  if (connectionStatus === 'offline') return i18n.t('sidebar:footer.connOfflineTip');
  if (connectionStatus === 'connecting') return i18n.t('sidebar:footer.connConnectingTip');
  if (connectionStatus === 'reconnecting') return i18n.t('sidebar:footer.connReconnectingTip');
  const broker = resolveBrokerHealth(health);
  if (broker.available && !broker.healthy) return i18n.t('sidebar:footer.connBrokerDegradedTip', { label: broker.label });
  if (broker.available) return i18n.t('sidebar:footer.connBrokerRunningTip');
  if (broker.status === 'disabled') return i18n.t('sidebar:footer.connBrokerDisabledTip');
  return i18n.t('sidebar:footer.connLocalBusTip');
}

function truncateRemoteName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length <= 10) return trimmed;
  return `${trimmed.slice(0, 9)}…`;
}

function resolveFooterConnLabel(
  connectionStatus: ConnectionStatus,
  remoteProfile: SavedRemoteServerProfile | null,
): string {
  if (remoteProfile) {
    const shortRemote = truncateRemoteName(remoteProfile.name);
    return i18n.t(connectionStatus === 'offline' ? 'sidebar:footer.statusOfflineRemote' : 'sidebar:footer.statusRemote', { name: shortRemote });
  }
  if (connectionStatus === 'connected') return i18n.t('sidebar:footer.statusOnline');
  return i18n.t(connectionStatus === 'offline' ? 'sidebar:footer.statusOffline' : 'sidebar:footer.statusConnecting');
}

function resolveFooterConnMeta(
  connectionStatus: ConnectionStatus,
  health: DaemonHealthSnapshot | null,
  remoteProfile: SavedRemoteServerProfile | null,
) {
  const broker = resolveBrokerHealth(health);
  const brokerDegraded = broker.available && !broker.healthy;
  const label = resolveFooterConnLabel(connectionStatus, remoteProfile);
  const dotTone =
    connectionStatus === 'offline'
      ? 'offline'
      : connectionStatus === 'connected' && !brokerDegraded
        ? 'connected'
        : 'warn';
  const baseTip = resolveFooterConnTip(connectionStatus, health);
  const tip = remoteProfile
    ? i18n.t('sidebar:footer.remoteServerTipPrefix', { name: remoteProfile.name, url: remoteProfile.url, tip: baseTip })
    : baseTip;
  const pulse = connectionStatus === 'connecting' || connectionStatus === 'reconnecting';
  return { label, dotTone, tip, pulse };
}

function SidebarFooterActions({ theme, themeTip, onToggleTheme, onCollapseSidebar }: {
  theme: ThemeMode;
  themeTip: string;
  onToggleTheme: () => void;
  onCollapseSidebar: () => void;
}) {
  const { t } = useTranslation('sidebar');
  return (
    <div className="mbot-sidebar-footer__actions">
      <Tooltip content={themeTip} side="top">
        <button type="button" className="mbot-header-icon-btn" aria-label={themeTip} onClick={onToggleTheme}>
          {theme === 'light' ? <Moon size={15} strokeWidth={1.8} /> : <Sun size={15} strokeWidth={1.8} />}
        </button>
      </Tooltip>
      <Tooltip content={t('footer.collapseSidebar')} side="top" align="end">
        <button type="button" className="mbot-header-icon-btn" aria-label={t('footer.collapseSidebar')} onClick={onCollapseSidebar}>
          <PanelLeftClose size={15} strokeWidth={1.8} />
        </button>
      </Tooltip>
    </div>
  );
}

export function SidebarFooterBar(props: SidebarFooterBarProps) {
  const { t } = useTranslation('sidebar');
  const remoteProfile = props.activeRemoteProfile !== undefined ? props.activeRemoteProfile : getActiveServerProfile();
  const alert = resolveSidebarSettingsAlert(props.connectionStatus, props.health);
  const conn = resolveFooterConnMeta(props.connectionStatus, props.health, remoteProfile);
  const themeTip = t(props.theme === 'light' ? 'footer.switchDarkTheme' : 'footer.switchLightTheme');
  const btnClass = props.settingsActive ? 'mbot-sidebar-settings-btn mbot-sidebar-settings-btn--active' : 'mbot-sidebar-settings-btn';
  const openRuntime = props.onOpenRuntimeSettings ?? (() => daemonStore.openSettings('daemon'));
  const handleConnPillClick = (): void => {
    if (props.connectionStatus === 'offline') void daemonStore.reconnectNow();
    openRuntime();
  };

  const footerRow = (
    <footer className="mbot-sidebar-footer" aria-label={t('footer.footerAria')}>
      <div className="mbot-sidebar-footer__left">
        <Tooltip content={alert.label} side="top" align="start">
          <button type="button" className={btnClass} aria-label={t('footer.settingsLabel')} aria-current={props.settingsActive ? 'page' : undefined} onClick={props.onToggleSettings}>
            <span className="mbot-sidebar-settings-btn__icon-wrap">
              <Settings size={15} strokeWidth={1.8} aria-hidden="true" />
              {alert.hasAlert && alert.tone ? <span className={`mbot-sidebar-settings-btn__dot mbot-sidebar-settings-btn__dot--${alert.tone}`} aria-label={t('footer.runtimeAlertAria')} /> : null}
            </span>
            <span className="mbot-sidebar-settings-btn__label">{t('footer.settingsLabel')}</span>
          </button>
        </Tooltip>
        <Tooltip content={conn.tip} side="top" align="start">
          <button type="button" className="mbot-footer-conn-pill" data-testid="sidebar-connection-status" aria-label={conn.tip} onClick={handleConnPillClick}>
            <span className={`mbot-footer-conn-dot mbot-footer-conn-dot--${conn.dotTone}${conn.pulse ? ' mbot-thinking-pulse' : ''}`} aria-hidden="true" />
            <span>{conn.label}</span>
          </button>
        </Tooltip>
      </div>
      <SidebarFooterActions theme={props.theme} themeTip={themeTip} onToggleTheme={props.onToggleTheme} onCollapseSidebar={props.onCollapseSidebar} />
    </footer>
  );

  if (!props.usageSummary) return footerRow;

  return (
    <div className="mbot-sidebar-footer-stack" style={{ display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
      <MobileSidebarUsageStrip summary={props.usageSummary} />
      {footerRow}
    </div>
  );
}
