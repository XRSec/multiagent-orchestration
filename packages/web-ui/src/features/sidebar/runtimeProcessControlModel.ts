/**
 * Purpose: Pure state predicates, PID display formatters, and zh-CN copy constants for RuntimeProcessControls.
 * Context: Separates testable supervisor presentation logic from React/JSX so Node >= 22.18 tests import directly.
 * Exports/Usage: Export shouldConfirmBrokerRestart, formatRuntimePid, resolveBrokerPidDisplay, RUNTIME_SUPERVISOR_COPY.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import { i18n } from '../../i18n/index.ts';
import type { DaemonHealthSnapshot } from '../../types/index.ts';

export const RUNTIME_SUPERVISOR_COPY = {
  get sectionTitle(): string { return i18n.t('sidebar:runtime.sectionTitle'); },
  get alwaysAliveBadge(): string { return i18n.t('sidebar:runtime.alwaysAliveBadge'); },
  get alwaysAliveBanner(): string { return i18n.t('sidebar:runtime.alwaysAliveBanner'); },
  get restartDaemonBtn(): string { return i18n.t('sidebar:runtime.restartDaemonBtn'); },
  get restartBrokerBtn(): string { return i18n.t('sidebar:runtime.restartBrokerBtn'); },
  get confirmDialogTitle(): string { return i18n.t('sidebar:runtime.confirmDialogTitle'); },
  get confirmDialogConfirm(): string { return i18n.t('sidebar:runtime.confirmDialogConfirm'); },
  get confirmDialogCancel(): string { return i18n.t('sidebar:runtime.confirmDialogCancel'); },
  get confirmDialogExtraNote(): string { return i18n.t('sidebar:runtime.confirmDialogExtraNote'); },
  formatConfirmDialogDesc: (activeSessions: number): string =>
    i18n.t('sidebar:runtime.confirmDialogDesc', { activeSessions }),
  daemonRestartSuccess: (pid?: number | null): string =>
    pid ? i18n.t('sidebar:runtime.daemonRestartSuccessWithPid', { pid }) : i18n.t('sidebar:runtime.daemonRestartSuccess'),
  get daemonRestartDesktopAccepted(): string { return i18n.t('sidebar:runtime.daemonRestartDesktopAccepted'); },
  get daemonRestartPending(): string { return i18n.t('sidebar:runtime.daemonRestartPending'); },
  brokerRestartSuccess: (pid?: number | null): string =>
    pid ? i18n.t('sidebar:runtime.brokerRestartSuccessWithPid', { pid }) : i18n.t('sidebar:runtime.brokerRestartSuccess'),
} as const;

export function shouldConfirmBrokerRestart(activeSessions: number | undefined | null): boolean {
  return typeof activeSessions === 'number' && Number.isFinite(activeSessions) && activeSessions > 0;
}

export function formatRuntimePid(pid: number | null | undefined, fallback = '—'): string {
  return typeof pid === 'number' && Number.isFinite(pid) && pid > 0 ? String(Math.trunc(pid)) : fallback;
}

function parseBrokerPidValue(rawPid: unknown): string | null {
  if (typeof rawPid === 'number' && Number.isFinite(rawPid) && rawPid > 0) {
    return String(Math.trunc(rawPid));
  }
  if (typeof rawPid === 'string' && rawPid.trim().length > 0) {
    return rawPid.trim();
  }
  return null;
}

export function resolveBrokerPidDisplay(health: DaemonHealthSnapshot | null | undefined): string {
  if (!health) return '—';
  const broker = health.broker as Record<string, unknown> | null | undefined;
  const rawPid = broker?.pid ?? (health as unknown as Record<string, unknown>).brokerPid;
  const parsedPid = parseBrokerPidValue(rawPid);
  if (parsedPid) return parsedPid;
  const status = typeof broker?.status === 'string' ? broker.status.trim().toLowerCase() : '';
  if (status === 'in-process' || broker?.enabled === false) return 'In-process';
  if (status === 'offline') return i18n.t('sidebar:runtime.brokerOffline');
  return 'In-process / —';
}
