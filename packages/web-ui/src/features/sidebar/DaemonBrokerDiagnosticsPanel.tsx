/**
 * Purpose: Reusable Daemon & ACP Session Broker live diagnostics and custom gateway URL configuration panel.
 * Context: Shared between inline GeneralSettingsSection in SettingsView and the modal DaemonHealthDialog.
 * Exports/Usage: Export DaemonBrokerDiagnosticsPanel and DaemonBrokerDiagnosticsPanelProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../types/index.ts.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { i18n } from '../../i18n/index.ts';
import { Badge, Button, Input, type BadgeTone } from '../../components/ui/index.ts';
import { daemonStore, useDaemonStore } from '../../store/daemonStore.ts';
import {
  resolveBrokerHealth,
  type ConnectionStatus,
  type DaemonHealthSnapshot,
  type ResolvedBrokerHealth,
} from '../../types/index.ts';
import { formatRuntimePid, resolveBrokerPidDisplay } from './runtimeProcessControlModel.ts';
import { formatDaemonExampleUrl } from '../settings/daemonSettingsModel.ts';
import { RuntimeProcessControls } from './RuntimeProcessControls.tsx';

export interface DaemonBrokerDiagnosticsPanelProps {
  inline?: boolean;
  formId?: string;
  onSaved?: () => void;
}

const STATUS_LABEL_KEYS: Record<ConnectionStatus, string> = {
  connected: 'sidebar:diagnostics.statusConnected',
  connecting: 'sidebar:diagnostics.statusConnecting',
  reconnecting: 'sidebar:diagnostics.statusReconnecting',
  offline: 'sidebar:diagnostics.statusOffline',
};

const STATUS_TONE: Record<ConnectionStatus, BadgeTone> = {
  connected: 'ok',
  connecting: 'thinking',
  reconnecting: 'warn',
  offline: 'danger',
};

const BROKER_TONE: Record<ResolvedBrokerHealth['status'], BadgeTone> = {
  healthy: 'ok',
  degraded: 'warn',
  offline: 'danger',
  disabled: 'neutral',
  unknown: 'neutral',
};

function readBrokerSessionsLabel(health: DaemonHealthSnapshot | null): string {
  const raw = health?.broker as Record<string, unknown> | null | undefined;
  const rawActive = raw?.activeSessions ?? raw?.sessions;
  const peers = typeof raw?.connectedPeers === 'number' && Number.isFinite(raw.connectedPeers) ? raw.connectedPeers : 0;
  return typeof rawActive === 'number' && Number.isFinite(rawActive)
    ? i18n.t('sidebar:diagnostics.brokerSessionsActive', { active: rawActive, peers })
    : i18n.t('sidebar:diagnostics.brokerSessionsPeers', { peers });
}

function HealthStatCard({ label, value, mono = false }: { label: string; value: string | number; mono?: boolean }) {
  return (
    <div className="mbot-health-stat">
      <span className="mbot-health-stat__label">{label}</span>
      <span className={`mbot-health-stat__value${mono ? ' mbot-health-stat__value--mono' : ''}`}>{value}</span>
    </div>
  );
}

export function HealthMetricsBody(props: {
  connectionStatus: ConnectionStatus;
  health: DaemonHealthSnapshot | null;
  latestSeq: number;
  partnerCount: number;
  daemonBaseUrl: string;
}) {
  const { t } = useTranslation('sidebar');
  const broker = resolveBrokerHealth(props.health);
  const daemonPidLabel = formatRuntimePid(props.health?.daemonPid);
  const brokerPidLabel = resolveBrokerPidDisplay(props.health);
  const sessionsLabel = readBrokerSessionsLabel(props.health);
  const keepAliveText = props.health ? t(props.health.keepDaemonAlive ? 'diagnostics.keepAliveOn' : 'diagnostics.keepAliveOff') : t('diagnostics.keepAliveUnknown');

  return (
    <>
      <div className="mbot-health-badges">
        <Badge tone={STATUS_TONE[props.connectionStatus]} size="sm">{t(STATUS_LABEL_KEYS[props.connectionStatus] as never)}</Badge>
        <Badge tone={BROKER_TONE[broker.status]} size="sm">{broker.label}</Badge>
        <Badge tone={props.health?.keepDaemonAlive ? 'ok' : 'neutral'} size="sm">{keepAliveText}</Badge>
      </div>
      <div className="mbot-health-section-label">{t('diagnostics.daemonMetricsTitle')}</div>
      <div className="mbot-health-grid">
        <HealthStatCard label="Daemon PID" value={daemonPidLabel} mono />
        <HealthStatCard label={t('diagnostics.latestSeqLabel')} value={props.health?.latestSeq ?? props.latestSeq} />
        <HealthStatCard label={t('diagnostics.activeSessionsLabel')} value={props.health?.activeSessions ?? 0} />
        <HealthStatCard label={t('diagnostics.partnerCountLabel')} value={props.health?.partnerCount ?? props.partnerCount} />
        <HealthStatCard label={t('diagnostics.daemonGatewayLabel')} value={props.daemonBaseUrl || t('diagnostics.sameOriginProxy')} mono />
      </div>
      <div className="mbot-health-section-label">{t('diagnostics.brokerStatusTitle')}</div>
      <div className="mbot-health-grid">
        <HealthStatCard label={t('diagnostics.connectionStatusLabel')} value={broker.label} />
        <HealthStatCard label="Broker PID" value={brokerPidLabel} mono />
        <HealthStatCard label={t('diagnostics.brokerSessionsLabel')} value={sessionsLabel} />
        <HealthStatCard label={t('diagnostics.brokerAddressLabel')} value={broker.url || t('diagnostics.inProcessBus')} mono />
      </div>
    </>
  );
}

export function useDaemonUrlForm(daemonBaseUrl: string, resetKey: unknown, onSaved?: () => void) {
  const [urlInput, setUrlInput] = useState(daemonBaseUrl);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [savedOk, setSavedOk] = useState(false);

  useEffect(() => {
    setUrlInput(daemonBaseUrl);
    setFormError(null);
    setSavedOk(false);
  }, [daemonBaseUrl, resetKey]);

  const applyUrl = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setSubmitting(true);
    setFormError(null);
    setSavedOk(false);
    try {
      await daemonStore.setDaemonBaseUrl(urlInput);
      setSavedOk(true);
      onSaved?.();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const reconnect = async (): Promise<void> => {
    setSubmitting(true);
    setFormError(null);
    setSavedOk(false);
    try {
      await daemonStore.bootstrap();
      setSavedOk(true);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return { urlInput, setUrlInput, submitting, formError, savedOk, applyUrl, reconnect };
}

export function DaemonBrokerDiagnosticsPanel({
  inline = false,
  formId = 'mbot-daemon-url-form',
  onSaved,
}: DaemonBrokerDiagnosticsPanelProps) {
  const { t } = useTranslation('sidebar');
  const daemonBaseUrl = useDaemonStore((s) => s.daemonBaseUrl);
  const connectionStatus = useDaemonStore((s) => s.connectionStatus);
  const health = useDaemonStore((s) => s.health);
  const latestSeq = useDaemonStore((s) => s.latestSeq);
  const partners = useDaemonStore((s) => s.partners);
  const lastError = useDaemonStore((s) => s.lastError);
  const configuredPort = useDaemonStore((s) => s.settings.remoteAccess?.listenPort);
  const form = useDaemonUrlForm(daemonBaseUrl, inline, onSaved);
  const bannerError = form.formError ?? resolveBrokerHealth(health).error ?? lastError;
  const exampleUrl = formatDaemonExampleUrl(health, configuredPort);

  return (
    <div className="mbot-diagnostics-panel">
      <HealthMetricsBody connectionStatus={connectionStatus} health={health} latestSeq={latestSeq} partnerCount={partners.length} daemonBaseUrl={daemonBaseUrl} />
      {bannerError ? <div className="mbot-sidebar-error" role="alert">{bannerError}</div> : null}
      <RuntimeProcessControls daemonBaseUrl={daemonBaseUrl} health={health} onRefreshed={() => daemonStore.bootstrap()} />
      <form id={formId} className="mbot-sidebar-form" onSubmit={(e) => void form.applyUrl(e)}>
        <div className="mbot-sidebar-field">
          <label htmlFor={`${formId}-input`} className="mbot-sidebar-field__label">{t('diagnostics.customUrlLabel')}</label>
          <Input id={`${formId}-input`} size="md" value={form.urlInput} onChange={(e) => form.setUrlInput(e.target.value)} placeholder={t('diagnostics.customUrlPlaceholder', { exampleUrl })} />
        </div>
        {inline ? (
          <div className="mbot-diagnostics-inline-actions">
            {form.savedOk ? <span className="mbot-diagnostics-saved">{t('diagnostics.statusRefreshed')}</span> : <span />}
            <div className="mbot-diagnostics-inline-btns">
              <Button type="button" variant="secondary" size="sm" loading={form.submitting} onClick={() => void form.reconnect()}><RefreshCw size={13} aria-hidden="true" /><span>{t('diagnostics.reconnectNow')}</span></Button>
              <Button type="submit" variant="cta" size="sm" loading={form.submitting}>{t('diagnostics.saveAndConnect')}</Button>
            </div>
          </div>
        ) : null}
      </form>
    </div>
  );
}
