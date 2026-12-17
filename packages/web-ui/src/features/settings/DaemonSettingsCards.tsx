/**
 * Purpose: Presentational header, row, runtime/danger groups, and modal host for DaemonSettingsSection.
 * Context: Extracted from DaemonSettingsSection.tsx to keep every module comfortably <= 500 lines and functions <= 50 lines.
 * Exports/Usage: Export DaemonHeader, DaemonRow, AgentRuntimeGroup, DangerZoneGroup, DaemonModalsHost.
 * Prerequisites: React 19, react-i18next, ../../components/ui/index.ts, ../../store/daemonStore.ts, ./DaemonSettingsDialogs.tsx.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Switch } from '../../components/ui/index.ts';
import { useDaemonStore } from '../../store/daemonStore.ts';
import type { ConnectionStatus, DaemonHealthSnapshot, IdleReleaseSettings } from '../../types/index.ts';
import { DaemonBrokerRestartDialog, DaemonFullStatusDialog, IdleReleaseEditDialog } from './DaemonSettingsDialogs.tsx';
import {
  formatDaemonEndpoint,
  formatDaemonVersion,
  formatIdleReleaseSummary,
  resolveBrokerRuntimeState,
  resolveDaemonConnectionPill,
} from './daemonSettingsModel.ts';

export function DaemonHeader({
  connectionStatus,
  daemonBaseUrl,
  health,
}: {
  readonly connectionStatus: ConnectionStatus;
  readonly daemonBaseUrl: string;
  readonly health: DaemonHealthSnapshot | null;
}) {
  const { t } = useTranslation('settings');
  const pill = resolveDaemonConnectionPill(connectionStatus);
  return (
    <header className="mbot-daemon-header">
      <h2 className="mbot-daemon-header__title">{t('daemon.header.title')}</h2>
      <div className="mbot-daemon-pills" aria-label={t('daemon.header.summaryAria')}>
        <span className={`mbot-daemon-pill mbot-daemon-pill--${pill.tone}`} data-testid="daemon-status-pill">
          <span className={`mbot-daemon-pill__dot${pill.pulse ? ' mbot-thinking-pulse' : ''}`} aria-hidden="true" />
          <span>{pill.label}</span>
        </span>
        <span className="mbot-daemon-pill mbot-daemon-pill--mono" data-testid="daemon-endpoint-pill">
          {formatDaemonEndpoint(daemonBaseUrl, health)}
        </span>
        <span className="mbot-daemon-pill mbot-daemon-pill--mono" data-testid="daemon-version-pill">
          {formatDaemonVersion(health)}
        </span>
      </div>
    </header>
  );
}

export function DaemonRow({
  title,
  subtitle,
  subtitleMono = false,
  children,
}: {
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleMono?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className="mbot-daemon-row">
      <div className="mbot-daemon-row__main">
        <div className="mbot-daemon-row__title">{title}</div>
        <div className={`mbot-daemon-row__sub${subtitleMono ? ' mbot-daemon-mono' : ''}`}>{subtitle}</div>
      </div>
      <div className="mbot-daemon-row__right">{children}</div>
    </div>
  );
}

export function AgentRuntimeGroup(props: {
  readonly health: DaemonHealthSnapshot | null;
  readonly isDesktop: boolean;
  readonly isRemote: boolean;
  readonly keepBrokerAlive: boolean;
  readonly toggleBusy: boolean;
  readonly idleRelease: IdleReleaseSettings;
  readonly idleEnabled: boolean;
  readonly settingsSaving: boolean;
  readonly onToggleKeepBroker: (next: boolean) => void;
  readonly onEditIdle: () => void;
  readonly onToggleIdle: (next: boolean) => void;
}) {
  const { t } = useTranslation('settings');
  const brokerMeta = resolveBrokerRuntimeState(props.health);
  return (
    <section className="mbot-daemon-group" aria-label={t('daemon.runtime.groupTitle')}>
      <div className="mbot-daemon-group__head"><h3 className="mbot-daemon-group__title">{t('daemon.runtime.groupTitle')}</h3></div>
      <div className="mbot-daemon-list">
        <DaemonRow title={t('daemon.runtime.brokerTitle')} subtitle={t('daemon.runtime.brokerSub')}>
          <div className="mbot-daemon-metric-stack">
            <span className={`mbot-daemon-state${brokerMeta.stateText === 'running' ? ' mbot-daemon-state--ok' : ''}`}>{brokerMeta.stateText}</span>
            <span className="mbot-daemon-meta mbot-daemon-mono">PID {brokerMeta.pidText} · {brokerMeta.sessionsText}</span>
          </div>
        </DaemonRow>
        {!props.isRemote ? (
          <DaemonRow title={t('daemon.runtime.keepBrokerTitle')} subtitle={t('daemon.runtime.keepBrokerSub')}>
            <Switch data-testid="toggle-keep-broker-alive" checked={props.keepBrokerAlive} disabled={!props.isDesktop || props.toggleBusy} ariaLabel={t('daemon.runtime.keepBrokerTitle')} onCheckedChange={props.onToggleKeepBroker} />
          </DaemonRow>
        ) : null}
        <DaemonRow title={t('daemon.runtime.idleTitle')} subtitle={formatIdleReleaseSummary(props.idleRelease)}>
          <Button type="button" variant="secondary" size="sm" data-testid="edit-idle-release-btn" onClick={props.onEditIdle}>{t('daemon.runtime.editBtn')}</Button>
          <Switch checked={props.idleEnabled} disabled={props.settingsSaving} ariaLabel={t('daemon.runtime.idleTitle')} onCheckedChange={props.onToggleIdle} />
        </DaemonRow>
      </div>
    </section>
  );
}

export function DangerZoneGroup(props: {
  readonly daemonBusy: boolean;
  readonly brokerBusy: boolean;
  readonly onRestartDaemon: () => void;
  readonly onRestartBroker: () => void;
}) {
  const { t } = useTranslation('settings');
  return (
    <section className="mbot-daemon-group" aria-label={t('daemon.danger.groupTitle')}>
      <div className="mbot-daemon-group__head">
        <h3 className="mbot-daemon-group__title mbot-daemon-group__title--danger">{t('daemon.danger.groupTitle')}</h3>
      </div>
      <div className="mbot-daemon-list mbot-daemon-list--danger">
        <DaemonRow title={t('daemon.danger.restartDaemonTitle')} subtitle={t('daemon.danger.restartDaemonSub')}>
          <Button type="button" variant="secondary" size="sm" data-testid="restart-daemon-btn" loading={props.daemonBusy} disabled={props.brokerBusy} onClick={props.onRestartDaemon}>
            {t('daemon.danger.restartDaemonBtn')}
          </Button>
        </DaemonRow>
        <DaemonRow title={t('daemon.danger.restartBrokerTitle')} subtitle={t('daemon.danger.restartBrokerSub')}>
          <Button type="button" variant="danger" size="sm" data-testid="restart-broker-btn" loading={props.brokerBusy} disabled={props.daemonBusy} onClick={props.onRestartBroker}>
            {t('daemon.danger.restartBrokerBtn')}
          </Button>
        </DaemonRow>
      </div>
    </section>
  );
}

function ConnectedDaemonFullStatusDialog(props: {
  readonly onClose: () => void;
  readonly connectionStatus: ConnectionStatus;
  readonly daemonBaseUrl: string;
  readonly health: DaemonHealthSnapshot | null;
  readonly partnerCount: number;
  readonly idleRelease: IdleReleaseSettings;
}) {
  const latestSeq = useDaemonStore((s) => s.latestSeq);
  return (
    <DaemonFullStatusDialog
      open
      onClose={props.onClose}
      connectionStatus={props.connectionStatus}
      daemonBaseUrl={props.daemonBaseUrl}
      health={props.health}
      latestSeq={latestSeq}
      partnerCount={props.partnerCount}
      idleRelease={props.idleRelease}
    />
  );
}

export function DaemonModalsHost(props: {
  readonly statusDialogOpen: boolean;
  readonly idleDialogOpen: boolean;
  readonly onCloseStatus: () => void;
  readonly onCloseIdle: () => void;
  readonly connectionStatus: ConnectionStatus;
  readonly daemonBaseUrl: string;
  readonly health: DaemonHealthSnapshot | null;
  readonly partnerCount: number;
  readonly idleRelease: IdleReleaseSettings;
  readonly settingsSaving: boolean;
  readonly onUpdateIdle: (patch: Partial<IdleReleaseSettings>) => void;
  readonly confirmOpen: boolean;
  readonly confirmActiveSessions: number;
  readonly brokerBusy: boolean;
  readonly onCancelConfirm: () => void;
  readonly onConfirmBroker: () => void;
}) {
  return (
    <>
      {props.statusDialogOpen ? (
        <ConnectedDaemonFullStatusDialog
          onClose={props.onCloseStatus}
          connectionStatus={props.connectionStatus}
          daemonBaseUrl={props.daemonBaseUrl}
          health={props.health}
          partnerCount={props.partnerCount}
          idleRelease={props.idleRelease}
        />
      ) : null}
      <IdleReleaseEditDialog open={props.idleDialogOpen} onClose={props.onCloseIdle} idleRelease={props.idleRelease} disabled={props.settingsSaving} onUpdate={props.onUpdateIdle} />
      <DaemonBrokerRestartDialog open={props.confirmOpen} activeSessions={props.confirmActiveSessions} busy={props.brokerBusy} onCancel={props.onCancelConfirm} onConfirm={props.onConfirmBroker} />
    </>
  );
}
