/**
 * Purpose: Fixed bottom bar for SidebarPane featuring the Settings entry button (with health alert micro-dot), theme toggle, and collapse control.
 * Context: Declutters the top sidebar header while surfacing disconnected/degraded Daemon or Broker states subtly on the Settings entry.
 * Exports/Usage: Export SidebarFooterBar, SidebarFooterBarProps, and pure shortcut/alert re-exports.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ./sidebarShortcutsModel.ts.
 */
import { Moon, PanelLeftClose, Settings, Sun } from 'lucide-react';
import { Tooltip } from '../../components/ui/index.ts';
import type { ConnectionStatus, DaemonHealthSnapshot, ThemeMode } from '../../types/index.ts';
import {
  resolveSidebarSettingsAlert,
  resolveVisibleSidebarShortcuts,
  type SidebarSettingsAlert,
  type VisibleSidebarShortcutId,
} from './sidebarShortcutsModel.ts';

export {
  resolveSidebarSettingsAlert,
  resolveVisibleSidebarShortcuts,
  type SidebarSettingsAlert,
  type VisibleSidebarShortcutId,
};

export interface SidebarFooterBarProps {
  settingsActive: boolean;
  connectionStatus: ConnectionStatus;
  health: DaemonHealthSnapshot | null;
  theme: ThemeMode;
  onToggleSettings: () => void;
  onToggleTheme: () => void;
  onCollapseSidebar: () => void;
}

export function SidebarFooterBar(props: SidebarFooterBarProps) {
  const alert = resolveSidebarSettingsAlert(props.connectionStatus, props.health);
  const themeTip = props.theme === 'light' ? '切换深色主题' : '切换浅色主题';
  const btnClass = props.settingsActive ? 'mbot-sidebar-settings-btn mbot-sidebar-settings-btn--active' : 'mbot-sidebar-settings-btn';

  return (
    <footer className="mbot-sidebar-footer" aria-label="侧栏底部工具条">
      <Tooltip content={alert.label} side="top">
        <button type="button" className={btnClass} aria-label="设置" aria-current={props.settingsActive ? 'page' : undefined} onClick={props.onToggleSettings}>
          <span className="mbot-sidebar-settings-btn__icon-wrap">
            <Settings size={15} strokeWidth={1.8} aria-hidden="true" />
            {alert.hasAlert && alert.tone ? <span className={`mbot-sidebar-settings-btn__dot mbot-sidebar-settings-btn__dot--${alert.tone}`} aria-label="运行环境状态提醒" /> : null}
          </span>
          <span className="mbot-sidebar-settings-btn__label">设置</span>
        </button>
      </Tooltip>
      <div className="mbot-sidebar-footer__actions">
        <Tooltip content={themeTip} side="top">
          <button type="button" className="mbot-header-icon-btn" aria-label={themeTip} onClick={props.onToggleTheme}>
            {props.theme === 'light' ? <Moon size={15} strokeWidth={1.8} /> : <Sun size={15} strokeWidth={1.8} />}
          </button>
        </Tooltip>
        <Tooltip content="收起侧边栏" side="top">
          <button type="button" className="mbot-header-icon-btn" aria-label="收起侧边栏" onClick={props.onCollapseSidebar}>
            <PanelLeftClose size={15} strokeWidth={1.8} />
          </button>
        </Tooltip>
      </div>
    </footer>
  );
}
