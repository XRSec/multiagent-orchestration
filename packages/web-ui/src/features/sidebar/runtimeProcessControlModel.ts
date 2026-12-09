/**
 * Purpose: Pure state predicates, PID display formatters, and zh-CN copy constants for RuntimeProcessControls.
 * Context: Separates testable supervisor presentation logic from React/JSX so Node >= 22.18 tests import directly.
 * Exports/Usage: Export shouldConfirmBrokerRestart, formatRuntimePid, resolveBrokerPidDisplay, RUNTIME_SUPERVISOR_COPY.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), ../../types/index.ts.
 */
import type { DaemonHealthSnapshot } from '../../types/index.ts';

export const RUNTIME_SUPERVISOR_COPY = {
  sectionTitle: '后台常驻与进程控制',
  alwaysAliveBadge: '⌘Q 后台常驻',
  alwaysAliveBanner:
    'Daemon 网关（本地 HTTP/SSE 服务）与 Harness 守护（SessionRunnerBroker）默认在 ⌘Q 退出桌面端后继续常驻；可在「设置 → 守护进程」中分别配置退出后的常驻策略。',
  restartDaemonBtn: '重启 Daemon 网关（无感）',
  restartBrokerBtn: '重启 Harness 守护 (Broker)',
  confirmDialogTitle: '确认强制重启 Harness 守护 (Broker)？',
  confirmDialogConfirm: '强制重启 Broker',
  confirmDialogCancel: '取消',
  confirmDialogExtraNote:
    '若仅需更新或恢复网关路由，建议点击「重启 Daemon 网关（无感）」，该操作不会中断 Broker 内正在执行的会话。',
  formatConfirmDialogDesc: (activeSessions: number): string =>
    `当前仍有 ${activeSessions} 个活跃会话正在运行。重启 SessionRunnerBroker 将中断这些进行中的任务，确认继续吗？`,
  daemonRestartSuccess: (pid?: number | null): string =>
    pid ? `Daemon 网关已无感重启就绪（新 PID ${pid}），Broker 保持存活。` : 'Daemon 网关已无感重启并恢复连接。',
  daemonRestartDesktopAccepted: '已通过桌面端触发 Daemon 重启，正在刷新运行状态…',
  daemonRestartPending: '已发送重启请求，Daemon 网关正在后台恢复连接…',
  brokerRestartSuccess: (pid?: number | null): string =>
    pid ? `Harness 守护 (Broker) 已重启（新 PID ${pid}）。` : 'Harness 守护 (Broker) 已完成重启。',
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
  if (status === 'offline') return '离线';
  return 'In-process / —';
}
