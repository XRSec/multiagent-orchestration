/**
 * Purpose: Top current-device role overview banner for RemoteAccessSettingsSection.
 * Context: Distinguishes local desktop Host vs desktop Client connected to a remote host vs Pure mobile/Web Client, with 1-click return to local daemon.
 * Exports/Usage: Export RemoteRoleOverviewHeader and RemoteRoleOverviewHeaderProps from './RemoteRoleOverviewHeader.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ./remoteAccessModel.ts.
 */
import { ArrowRightLeft, Laptop, RotateCcw, Server, Smartphone } from 'lucide-react';
import { Badge, Button, type BadgeTone } from '../../../components/ui/index.ts';
import type { RemoteDeviceRole, ResolvedDeviceRoleInfo } from './remoteAccessModel.ts';

export interface RemoteRoleOverviewHeaderProps {
  readonly roleInfo: ResolvedDeviceRoleInfo;
  readonly effectiveBaseUrl: string;
  readonly canHostLocal: boolean;
  readonly switchingToLocal?: boolean;
  readonly onSwitchToLocal?: () => void;
}

function resolveRoleBadgeTone(role: RemoteDeviceRole): BadgeTone {
  if (role === 'local_host') return 'ok';
  if (role === 'remote_client') return 'info';
  if (role === 'pure_client_connected') return 'accent';
  return 'warn';
}

function RoleIcon({ role }: { readonly role: RemoteDeviceRole }) {
  if (role === 'local_host') return <Laptop size={16} aria-hidden="true" />;
  if (role === 'remote_client') return <Server size={16} aria-hidden="true" />;
  return <Smartphone size={16} aria-hidden="true" />;
}

function SwitchLocalAction(props: { readonly loading?: boolean; readonly onSwitch: () => void }) {
  return (
    <div className="mbot-remote-role-card__actions">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        loading={props.loading}
        data-testid="role-header-switch-local-btn"
        onClick={props.onSwitch}
      >
        <RotateCcw size={13} aria-hidden="true" />
        <span>切换回本机守护进程</span>
      </Button>
    </div>
  );
}

export function RemoteRoleOverviewHeader(props: RemoteRoleOverviewHeaderProps) {
  const { roleInfo, effectiveBaseUrl, canHostLocal } = props;
  const showSwitchLocal = canHostLocal && roleInfo.role === 'remote_client' && typeof props.onSwitchToLocal === 'function';
  const showEndpoint = effectiveBaseUrl.trim().length > 0 && (roleInfo.isRemoteTarget || roleInfo.role === 'local_host');
  const cardModifier = roleInfo.isRemoteTarget ? ' mbot-remote-role-card--remote' : '';

  return (
    <section className={`mbot-remote-role-card${cardModifier}`} aria-label="当前设备角色概览" data-testid="remote-role-overview-header">
      <div className="mbot-remote-role-card__main">
        <div className="mbot-remote-role-card__title-line">
          <span className="mbot-remote-role-card__icon"><RoleIcon role={roleInfo.role} /></span>
          <span className="mbot-remote-role-card__title" data-testid="remote-role-title">{roleInfo.title}</span>
          <Badge tone={resolveRoleBadgeTone(roleInfo.role)} size="xs" data-testid="remote-role-badge">{roleInfo.badgeLabel}</Badge>
        </div>
        <p className="mbot-remote-role-card__sub">{roleInfo.subtitle}</p>
        <div className="mbot-remote-role-card__meta">
          <Badge tone="neutral" size="xs" data-testid="remote-role-target">目标主机：{roleInfo.targetLabel}</Badge>
          {showEndpoint ? <span className="mbot-remote-mono" data-testid="remote-role-endpoint">{effectiveBaseUrl}</span> : null}
        </div>
      </div>
      {showSwitchLocal && props.onSwitchToLocal ? <SwitchLocalAction loading={props.switchingToLocal} onSwitch={props.onSwitchToLocal} /> : null}
    </section>
  );
}

export function ServerConfigTargetBar(props: {
  readonly isManagingRemoteHost: boolean;
  readonly remoteHostName: string;
  readonly effectiveBaseUrl: string;
}) {
  return (
    <div className="mbot-remote-server-target-bar" data-testid="remote-server-config-target-bar">
      <div className="mbot-remote-server-target-bar__left">
        <Badge tone={props.isManagingRemoteHost ? 'info' : 'ok'} size="xs" data-testid="remote-server-config-target-badge">
          {props.isManagingRemoteHost ? `正在配置：远端主机 ${props.remoteHostName}` : '正在配置：本机守护进程'}
        </Badge>
        <span className="mbot-remote-row__sub">
          {props.isManagingRemoteHost ? '保存监听设置仅作用于该远端主机，不会改动本机守护进程。' : '保存后将同步更新本机 .mbot/settings.json 与桌面端守护进程。'}
        </span>
      </div>
      {props.isManagingRemoteHost && props.effectiveBaseUrl ? <span className="mbot-remote-mono">{props.effectiveBaseUrl}</span> : null}
    </div>
  );
}

export function RemoteServerDisconnectedEmptyState(props: { readonly onGoClient: () => void }) {
  return (
    <section className="mbot-remote-group" data-testid="remote-server-disconnected-empty">
      <div className="mbot-remote-list">
        <div className="mbot-remote-row mbot-remote-row--column">
          <div className="mbot-remote-row__main">
            <span className="mbot-remote-row__title">尚未连接远端主机</span>
            <span className="mbot-remote-row__sub">
              当前设备为纯移动/Web 客户端；请先在「客户端：连接远端主机」完成配对或连接，随后即可管理该主机的监听端口与访问授权。
            </span>
          </div>
          <div className="mbot-remote-actions-bar" style={{ justifyContent: 'flex-start' }}>
            <Button type="button" variant="cta" size="sm" data-testid="goto-remote-client-tab-btn" onClick={props.onGoClient}>
              <ArrowRightLeft size={13} aria-hidden="true" /><span>前往连接远端主机</span>
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
