/**
 * Purpose: Fixed bottom bar for SidebarPane featuring Settings, live Daemon connection status pill, theme toggle, and collapse control.
 * Context: Declutters the top sidebar header while keeping connection status accessible right beside Settings (opening General/Runtime health).
 * Exports/Usage: Export SidebarFooterBar, SidebarFooterBarProps, and pure shortcut/alert re-exports.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./sidebarShortcutsModel.ts.
 */
import { Moon, PanelLeftClose, Settings, Sun } from 'lucide-react';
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
  if (connectionStatus === 'offline') return '连接已断开 · 点击排查';
  if (connectionStatus === 'connecting') return '正在连接 Daemon · 点击查看诊断';
  if (connectionStatus === 'reconnecting') return '正在重连 Daemon · 点击查看诊断';
  const broker = resolveBrokerHealth(health);
  if (broker.available && !broker.healthy) return `${broker.label} · 点击排查`;
  if (broker.available) return '独立 Broker 运行中 · 点击查看诊断';
  if (broker.status === 'disabled') return '服务正常 · Broker 已禁用 · 点击查看诊断';
  return '服务正常 · 本地内置总线 · 点击查看诊断';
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
    return connectionStatus === 'offline' ? `离线 · ${shortRemote}` : `远程 · ${shortRemote}`;
  }
  if (connectionStatus === 'connected') return '在线';
  return connectionStatus === 'offline' ? '离线' : '连接中';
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
  const tip = remoteProfile ? `远程服务器「${remoteProfile.name}」(${remoteProfile.url}) · ${baseTip}` : baseTip;
  const pulse = connectionStatus === 'connecting' || connectionStatus === 'reconnecting';
  return { label, dotTone, tip, pulse };
}

function SidebarFooterActions({ theme, themeTip, onToggleTheme, onCollapseSidebar }: {
  theme: ThemeMode;
  themeTip: string;
  onToggleTheme: () => void;
  onCollapseSidebar: () => void;
}) {
  return (
    <div className="mbot-sidebar-footer__actions">
      <Tooltip content={themeTip} side="top">
        <button type="button" className="mbot-header-icon-btn" aria-label={themeTip} onClick={onToggleTheme}>
          {theme === 'light' ? <Moon size={15} strokeWidth={1.8} /> : <Sun size={15} strokeWidth={1.8} />}
        </button>
      </Tooltip>
      <Tooltip content="收起侧边栏" side="top" align="end">
        <button type="button" className="mbot-header-icon-btn" aria-label="收起侧边栏" onClick={onCollapseSidebar}>
          <PanelLeftClose size={15} strokeWidth={1.8} />
        </button>
      </Tooltip>
    </div>
  );
}

export function SidebarFooterBar(props: SidebarFooterBarProps) {
  const remoteProfile = props.activeRemoteProfile !== undefined ? props.activeRemoteProfile : getActiveServerProfile();
  const alert = resolveSidebarSettingsAlert(props.connectionStatus, props.health);
  const conn = resolveFooterConnMeta(props.connectionStatus, props.health, remoteProfile);
  const themeTip = props.theme === 'light' ? '切换深色主题' : '切换浅色主题';
  const btnClass = props.settingsActive ? 'mbot-sidebar-settings-btn mbot-sidebar-settings-btn--active' : 'mbot-sidebar-settings-btn';
  const openRuntime = props.onOpenRuntimeSettings ?? (() => daemonStore.openSettings('daemon'));
  const handleConnPillClick = (): void => {
    if (props.connectionStatus === 'offline') void daemonStore.reconnectNow();
    openRuntime();
  };

  const footerRow = (
    <footer className="mbot-sidebar-footer" aria-label="侧栏底部工具条">
      <div className="mbot-sidebar-footer__left">
        <Tooltip content={alert.label} side="top" align="start">
          <button type="button" className={btnClass} aria-label="设置" aria-current={props.settingsActive ? 'page' : undefined} onClick={props.onToggleSettings}>
            <span className="mbot-sidebar-settings-btn__icon-wrap">
              <Settings size={15} strokeWidth={1.8} aria-hidden="true" />
              {alert.hasAlert && alert.tone ? <span className={`mbot-sidebar-settings-btn__dot mbot-sidebar-settings-btn__dot--${alert.tone}`} aria-label="运行环境状态提醒" /> : null}
            </span>
            <span className="mbot-sidebar-settings-btn__label">设置</span>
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
