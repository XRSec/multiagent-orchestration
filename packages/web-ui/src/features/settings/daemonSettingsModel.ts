/**
 * Purpose: Pure Paseo-style Daemon settings formatters, idle-release policy helpers, and status snapshot builders.
 * Context: Separates deterministic formatting/state logic from React components so Node >= 22.18 tests verify directly.
 * Exports/Usage: Import formatters and policy helpers from './daemonSettingsModel.ts'.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts, ../sidebar/runtimeProcessControlModel.ts.
 */
import { i18n } from '../../i18n/index.ts';
import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  resolveBrokerHealth,
  type ConnectionStatus,
  type DaemonHealthSnapshot,
  type IdleReleaseSettings,
} from '../../types/index.ts';
import { formatRuntimePid, resolveBrokerPidDisplay } from '../sidebar/runtimeProcessControlModel.ts';

export const DEFAULT_DAEMON_LOG_PATH = '~/Library/Application Support/MBot/logs/daemon.log';
export const DEFAULT_DAEMON_VERSION = 'v0.1.0';

export const DISABLED_IDLE_RELEASE_SETTINGS: IdleReleaseSettings = {
  primaryMinutes: 0,
  automatedMinutes: 0,
  companionMinutes: 0,
  maxIdleResident: 0,
};

export interface DaemonConnectionPillMeta {
  readonly label: string;
  readonly tone: 'ok' | 'danger' | 'warn';
  readonly pulse: boolean;
}

export interface DaemonRuntimeStateMeta {
  readonly isRunning: boolean;
  readonly stateText: 'running' | 'offline';
  readonly pidText: string;
}

export interface BrokerRuntimeStateMeta {
  readonly stateText: 'running' | 'degraded' | 'offline' | 'disabled';
  readonly pidText: string;
  readonly activeSessions: number;
  readonly sessionsText: string;
  readonly urlText: string;
  readonly statusLabel: string;
}

export interface DaemonStatusSnapshotInput {
  readonly connectionStatus: ConnectionStatus;
  readonly daemonBaseUrl: string;
  readonly health: DaemonHealthSnapshot | null;
  readonly latestSeq: number;
  readonly partnerCount: number;
  readonly idleRelease: IdleReleaseSettings;
}

export interface DaemonStatusMetricRow {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}

export interface DaemonStatusSnapshotData {
  readonly daemonMetrics: readonly DaemonStatusMetricRow[];
  readonly brokerMetrics: readonly DaemonStatusMetricRow[];
  readonly jsonText: string;
}

function resolveFallbackEndpointHost(
  health?: DaemonHealthSnapshot | null,
  fallbackHost?: string,
): string {
  const explicit = fallbackHost?.trim();
  if (explicit) return explicit;
  if (typeof window !== 'undefined' && window.location?.host) {
    return window.location.host;
  }
  const livePort = health?.listenPort;
  if (typeof livePort === 'number' && Number.isInteger(livePort) && livePort >= 1 && livePort <= 65_535) {
    return `localhost:${livePort}`;
  }
  return 'localhost:4310';
}

export function formatDaemonEndpoint(
  daemonBaseUrl: string,
  health?: DaemonHealthSnapshot | null,
  fallbackHost?: string,
): string {
  const trimmed = daemonBaseUrl.trim();
  if (!trimmed) return resolveFallbackEndpointHost(health, fallbackHost);
  try {
    const parsed = new URL(trimmed);
    return parsed.host || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').replace(/\/.*$/, '') || resolveFallbackEndpointHost(health, fallbackHost);
  }
}

export function formatDaemonExampleUrl(
  health?: DaemonHealthSnapshot | null,
  configuredPort?: number | null,
): string {
  const candidate = health?.listenPort ?? configuredPort;
  const port = typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 1024 && candidate <= 65_535
    ? candidate
    : 4310;
  return `http://127.0.0.1:${port}`;
}

export function formatDaemonVersion(health: DaemonHealthSnapshot | null | undefined): string {
  const raw = health?.version?.trim();
  if (!raw) return DEFAULT_DAEMON_VERSION;
  return /^v/i.test(raw) ? raw : `v${raw}`;
}

export function resolveDaemonLogPath(health: DaemonHealthSnapshot | null | undefined): string {
  const explicit = health?.logPath?.trim();
  if (explicit) return explicit;
  const stateDir = health?.stateDir?.trim();
  if (stateDir) return `${stateDir.replace(/\/+$/, '')}/logs/daemon.log`;
  return DEFAULT_DAEMON_LOG_PATH;
}

export function resolveDaemonConnectionPill(connectionStatus: ConnectionStatus): DaemonConnectionPillMeta {
  if (connectionStatus === 'offline') {
    return { label: i18n.t('settings:daemon.pills.offline'), tone: 'danger', pulse: false };
  }
  if (connectionStatus === 'connecting' || connectionStatus === 'reconnecting') {
    return { label: i18n.t('settings:daemon.pills.connecting'), tone: 'warn', pulse: true };
  }
  return { label: i18n.t('settings:daemon.pills.online'), tone: 'ok', pulse: false };
}

export function resolveDaemonRuntimeState(
  connectionStatus: ConnectionStatus,
  health: DaemonHealthSnapshot | null,
): DaemonRuntimeStateMeta {
  const isRunning = connectionStatus !== 'offline' && Boolean(health?.ok);
  return {
    isRunning,
    stateText: isRunning ? 'running' : 'offline',
    pidText: isRunning ? formatRuntimePid(health?.daemonPid) : '—',
  };
}

const BROKER_STATE_MAP: Readonly<Record<string, BrokerRuntimeStateMeta['stateText']>> = {
  offline: 'offline',
  disabled: 'disabled',
  degraded: 'degraded',
};

export function resolveBrokerRuntimeState(health: DaemonHealthSnapshot | null): BrokerRuntimeStateMeta {
  const broker = resolveBrokerHealth(health);
  const rawBroker = health?.broker as Record<string, unknown> | null | undefined;
  const rawSessions = rawBroker?.activeSessions;
  const activeSessions =
    typeof rawSessions === 'number' && Number.isFinite(rawSessions)
      ? Math.max(0, Math.trunc(rawSessions))
      : Math.max(0, Math.trunc(health?.activeSessions ?? 0));
  const stateText: BrokerRuntimeStateMeta['stateText'] = health ? (BROKER_STATE_MAP[broker.status] ?? 'running') : 'offline';

  return {
    stateText,
    pidText: resolveBrokerPidDisplay(health),
    activeSessions,
    sessionsText: i18n.t('settings:daemon.model.activeSessionsCount', { count: activeSessions }),
    urlText: broker.url || i18n.t('settings:daemon.model.inProcessBus'),
    statusLabel: broker.label,
  };
}

export function isIdleReleaseEnabled(idleRelease: IdleReleaseSettings): boolean {
  return (
    idleRelease.primaryMinutes > 0 ||
    idleRelease.automatedMinutes > 0 ||
    idleRelease.companionMinutes > 0 ||
    idleRelease.maxIdleResident > 0
  );
}

export function formatIdleReleaseSummary(idleRelease: IdleReleaseSettings): string {
  if (!isIdleReleaseEnabled(idleRelease)) return i18n.t('settings:daemon.model.idleOff');
  const primary = idleRelease.primaryMinutes > 0
    ? i18n.t('settings:daemon.model.idlePrimaryMinutes', { minutes: idleRelease.primaryMinutes })
    : i18n.t('settings:daemon.model.idlePrimaryOff');
  const automated = idleRelease.automatedMinutes > 0
    ? i18n.t('settings:daemon.model.idleAutomatedMinutes', { minutes: idleRelease.automatedMinutes })
    : i18n.t('settings:daemon.model.idleAutomatedOff');
  const cap = idleRelease.maxIdleResident > 0
    ? i18n.t('settings:daemon.model.idleResidentCap', { cap: idleRelease.maxIdleResident })
    : '';
  return i18n.t('settings:daemon.model.idleSummary', { primary, automated, cap });
}

export function buildToggledIdleReleasePolicy(
  current: IdleReleaseSettings,
  lastEnabled: IdleReleaseSettings | null | undefined,
  nextEnabled: boolean,
): IdleReleaseSettings {
  if (!nextEnabled) return { ...DISABLED_IDLE_RELEASE_SETTINGS };
  if (isIdleReleaseEnabled(current)) return { ...current };
  if (lastEnabled && isIdleReleaseEnabled(lastEnabled)) return { ...lastEnabled };
  return { ...DEFAULT_IDLE_RELEASE_SETTINGS };
}

export function buildDaemonStatusSnapshotData(input: DaemonStatusSnapshotInput): DaemonStatusSnapshotData {
  const daemonMeta = resolveDaemonRuntimeState(input.connectionStatus, input.health);
  const brokerMeta = resolveBrokerRuntimeState(input.health);
  const endpoint = formatDaemonEndpoint(input.daemonBaseUrl, input.health);
  const version = formatDaemonVersion(input.health);
  const logPath = resolveDaemonLogPath(input.health);
  const latestSeq = input.health?.latestSeq ?? input.latestSeq;
  const partnerCount = input.health?.partnerCount ?? input.partnerCount;

  const daemonMetrics: readonly DaemonStatusMetricRow[] = [
    { label: i18n.t('settings:daemon.model.metricConnStatus'), value: `${daemonMeta.stateText} (${input.connectionStatus})` },
    { label: i18n.t('settings:daemon.model.metricDaemonPid'), value: daemonMeta.pidText, mono: true },
    { label: i18n.t('settings:daemon.model.metricEndpoint'), value: endpoint, mono: true },
    { label: i18n.t('settings:daemon.model.metricVersion'), value: version, mono: true },
    { label: i18n.t('settings:daemon.model.metricActiveSessions'), value: String(input.health?.activeSessions ?? 0) },
    { label: i18n.t('settings:daemon.model.metricLatestSeq'), value: String(latestSeq) },
    { label: i18n.t('settings:daemon.model.metricPartnerCount'), value: String(partnerCount) },
    { label: i18n.t('settings:daemon.model.metricStateDir'), value: input.health?.stateDir?.trim() || '—', mono: true },
    { label: i18n.t('settings:daemon.model.metricLogFile'), value: logPath, mono: true },
  ];

  const brokerMetrics: readonly DaemonStatusMetricRow[] = [
    { label: i18n.t('settings:daemon.model.metricBrokerStatus'), value: `${brokerMeta.stateText} · ${brokerMeta.statusLabel}` },
    { label: i18n.t('settings:daemon.model.metricBrokerPid'), value: brokerMeta.pidText, mono: true },
    { label: i18n.t('settings:daemon.model.metricBrokerActiveSessions'), value: brokerMeta.sessionsText },
    { label: i18n.t('settings:daemon.model.metricBrokerUrl'), value: brokerMeta.urlText, mono: true },
  ];

  const payload = {
    connectionStatus: input.connectionStatus,
    endpoint,
    daemonBaseUrl: input.daemonBaseUrl || null,
    version,
    logPath,
    latestSeq,
    partnerCount,
    idleRelease: input.idleRelease,
    health: input.health,
  };

  return {
    daemonMetrics,
    brokerMetrics,
    jsonText: JSON.stringify(payload, null, 2),
  };
}
