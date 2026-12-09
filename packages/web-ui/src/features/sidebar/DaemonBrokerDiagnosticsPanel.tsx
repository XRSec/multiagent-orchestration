/**
 * Purpose: Reusable Daemon & ACP Session Broker live diagnostics and custom gateway URL configuration panel.
 * Context: Shared between inline GeneralSettingsSection in SettingsView and the modal DaemonHealthDialog.
 * Exports/Usage: Export DaemonBrokerDiagnosticsPanel and DaemonBrokerDiagnosticsPanelProps.
 * Prerequisites: React 19, lucide-react, ../../components/ui/index.ts, ../../store/daemonStore.ts, ../../types/index.ts.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { RefreshCw } from 'lucide-react';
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

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  connected: 'Daemon 已连接',
  connecting: 'Daemon 连接中',
  reconnecting: 'Daemon 重连中',
  offline: 'Daemon 已离线',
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
  return typeof rawActive === 'number' && Number.isFinite(rawActive) ? `${rawActive} 活跃 / ${peers} 节点` : `${peers} 连接节点`;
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
  const broker = resolveBrokerHealth(props.health);
  const daemonPidLabel = formatRuntimePid(props.health?.daemonPid);
  const brokerPidLabel = resolveBrokerPidDisplay(props.health);
  const sessionsLabel = readBrokerSessionsLabel(props.health);
  const keepAliveText = props.health ? (props.health.keepDaemonAlive ? 'KeepAlive 开启' : 'KeepAlive 关闭') : 'KeepAlive 未知';

  return (
    <>
      <div className="mbot-health-badges">
        <Badge tone={STATUS_TONE[props.connectionStatus]} size="sm">{STATUS_LABEL[props.connectionStatus]}</Badge>
        <Badge tone={BROKER_TONE[broker.status]} size="sm">{broker.label}</Badge>
        <Badge tone={props.health?.keepDaemonAlive ? 'ok' : 'neutral'} size="sm">{keepAliveText}</Badge>
      </div>
      <div className="mbot-health-section-label">Daemon 指标</div>
      <div className="mbot-health-grid">
        <HealthStatCard label="Daemon PID" value={daemonPidLabel} mono />
        <HealthStatCard label="事件序号 (latestSeq)" value={props.health?.latestSeq ?? props.latestSeq} />
        <HealthStatCard label="活跃会话 (activeSessions)" value={props.health?.activeSessions ?? 0} />
        <HealthStatCard label="注册伙伴 (partnerCount)" value={props.health?.partnerCount ?? props.partnerCount} />
        <HealthStatCard label="Daemon 网关" value={props.daemonBaseUrl || '同源 /api 代理'} mono />
      </div>
      <div className="mbot-health-section-label">Broker 状态</div>
      <div className="mbot-health-grid">
        <HealthStatCard label="连接状态" value={broker.label} />
        <HealthStatCard label="Broker PID" value={brokerPidLabel} mono />
        <HealthStatCard label="Broker 会话 / 节点" value={sessionsLabel} />
        <HealthStatCard label="Broker 地址" value={broker.url || 'In-process 总线'} mono />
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
          <label htmlFor={`${formId}-input`} className="mbot-sidebar-field__label">自定义 Daemon URL（留空则使用同源 /api 代理）</label>
          <Input id={`${formId}-input`} size="md" value={form.urlInput} onChange={(e) => form.setUrlInput(e.target.value)} placeholder={`例如 ${exampleUrl}`} />
        </div>
        {inline ? (
          <div className="mbot-diagnostics-inline-actions">
            {form.savedOk ? <span className="mbot-diagnostics-saved">连接状态已刷新</span> : <span />}
            <div className="mbot-diagnostics-inline-btns">
              <Button type="button" variant="secondary" size="sm" loading={form.submitting} onClick={() => void form.reconnect()}><RefreshCw size={13} aria-hidden="true" /><span>立即重连</span></Button>
              <Button type="submit" variant="cta" size="sm" loading={form.submitting}>保存并连接</Button>
            </div>
          </div>
        ) : null}
      </form>
    </div>
  );
}
