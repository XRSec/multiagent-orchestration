/**
 * Purpose: Top current-device role overview banner for RemoteAccessSettingsSection.
 * Context: Distinguishes local desktop Host vs desktop Client connected to a remote host vs Pure mobile/Web Client, with 1-click return to local daemon.
 * Exports/Usage: Export RemoteRoleOverviewHeader and RemoteRoleOverviewHeaderProps from './RemoteRoleOverviewHeader.tsx'.
 * Prerequisites: React 19, lucide-react, ../../../components/ui/index.ts, ./remoteAccessModel.ts.
 */
import { useTranslation } from 'react-i18next';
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
  const { t } = useTranslation('settings');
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
        <span>{t('remote.overview.switchLocalBtn')}</span>
      </Button>
    </div>
  );
}

export function RemoteRoleOverviewHeader(props: RemoteRoleOverviewHeaderProps) {
  const { t } = useTranslation('settings');
  const { roleInfo, effectiveBaseUrl, canHostLocal } = props;
  const showSwitchLocal = canHostLocal && roleInfo.role === 'remote_client' && typeof props.onSwitchToLocal === 'function';
  const showEndpoint = effectiveBaseUrl.trim().length > 0 && (roleInfo.isRemoteTarget || roleInfo.role === 'local_host');
  const cardModifier = roleInfo.isRemoteTarget ? ' mbot-remote-role-card--remote' : '';

  return (
    <section className={`mbot-remote-role-card${cardModifier}`} aria-label={t('remote.overview.ariaLabel')} data-testid="remote-role-overview-header">
      <div className="mbot-remote-role-card__main">
        <div className="mbot-remote-role-card__title-line">
          <span className="mbot-remote-role-card__icon"><RoleIcon role={roleInfo.role} /></span>
          <span className="mbot-remote-role-card__title" data-testid="remote-role-title">{roleInfo.title}</span>
          <Badge tone={resolveRoleBadgeTone(roleInfo.role)} size="xs" data-testid="remote-role-badge">{roleInfo.badgeLabel}</Badge>
        </div>
        <p className="mbot-remote-role-card__sub">{roleInfo.subtitle}</p>
        <div className="mbot-remote-role-card__meta">
          <Badge tone="neutral" size="xs" data-testid="remote-role-target">{t('remote.overview.targetHostLabel', { target: roleInfo.targetLabel })}</Badge>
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
  const { t } = useTranslation('settings');
  return (
    <div className="mbot-remote-server-target-bar" data-testid="remote-server-config-target-bar">
      <div className="mbot-remote-server-target-bar__left">
        <Badge tone={props.isManagingRemoteHost ? 'info' : 'ok'} size="xs" data-testid="remote-server-config-target-badge">
          {props.isManagingRemoteHost ? t('remote.overview.managingRemoteBadge', { hostName: props.remoteHostName }) : t('remote.overview.managingLocalBadge')}
        </Badge>
        <span className="mbot-remote-row__sub">
          {props.isManagingRemoteHost ? t('remote.overview.managingRemoteSub') : t('remote.overview.managingLocalSub')}
        </span>
      </div>
      {props.isManagingRemoteHost && props.effectiveBaseUrl ? <span className="mbot-remote-mono">{props.effectiveBaseUrl}</span> : null}
    </div>
  );
}

export function RemoteServerDisconnectedEmptyState(props: { readonly onGoClient: () => void }) {
  const { t } = useTranslation('settings');
  return (
    <section className="mbot-remote-group" data-testid="remote-server-disconnected-empty">
      <div className="mbot-remote-list">
        <div className="mbot-remote-row mbot-remote-row--column">
          <div className="mbot-remote-row__main">
            <span className="mbot-remote-row__title">{t('remote.overview.disconnectedTitle')}</span>
            <span className="mbot-remote-row__sub">{t('remote.overview.disconnectedSub')}</span>
          </div>
          <div className="mbot-remote-actions-bar" style={{ justifyContent: 'flex-start' }}>
            <Button type="button" variant="cta" size="sm" data-testid="goto-remote-client-tab-btn" onClick={props.onGoClient}>
              <ArrowRightLeft size={13} aria-hidden="true" /><span>{t('remote.overview.goClientBtn')}</span>
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
