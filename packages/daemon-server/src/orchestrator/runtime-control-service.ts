/**
 * Purpose: Runtime health enrichment, broker restart, and daemon reload helpers for @multiagent/daemon-server.
 * Context: Separates T55 runtime lifecycle controls from MbotDaemonService and daemon-http-server.ts.
 * Exports/Usage: Export buildBrokerHealthSnapshot, enrichDaemonHealth, buildDaemonHealthWithRuntime, resolveDaemonVersion, resolveDaemonLogPath, countActiveRuntimeSessions, restartRuntimeBroker, scheduleDaemonReload.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly), @multiagent/agent-bridge, and ../contracts.ts.
 */
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  isPidAlive,
  readBrokerDiscoveryRecord,
  type BrokerDiscoveryRecord,
  type SessionRunnerBrokerClient,
} from '@multiagent/agent-bridge';
import type { BrokerCompanionSessionRunner } from '../blackboard/index.ts';
import type {
  BrokerHealthSnapshot,
  DaemonHealthSnapshot,
  RestartBrokerResult,
  RestartDaemonResult,
} from '../contracts.ts';
import type { ManagedHarnessManager } from './managed-harness-manager.ts';
import type { PartnerSessionPool } from './session-pool.ts';

export class ActiveSessionsExistError extends Error {
  readonly status = 409;
  readonly code = 'ACTIVE_SESSIONS_EXIST';
  readonly activeSessions: number;

  constructor(activeSessions: number) {
    super(`Cannot restart broker while ${activeSessions} active session(s) exist; pass force: true to terminate them.`);
    this.name = 'ActiveSessionsExistError';
    this.activeSessions = activeSessions;
  }
}

export interface RuntimePoolHealthView {
  readonly isBrokerBacked: boolean;
  readonly stateDir: string;
  readonly activeSessionCount: number;
  readonly brokerClient?: SessionRunnerBrokerClient;
  listLiveDaemonSessionIds(): string[];
}

export interface RuntimeControlDeps {
  readonly sessionPool: PartnerSessionPool;
  readonly managedHarnessManager?: ManagedHarnessManager;
  readonly companionRunner?: BrokerCompanionSessionRunner;
}

export type BaseDaemonHealth = Omit<DaemonHealthSnapshot, 'daemonPid' | 'broker'>;

let cachedDaemonVersion: string | undefined;

export function resolveDaemonVersion(): string {
  if (cachedDaemonVersion !== undefined) return cachedDaemonVersion;
  try {
    const pkgPath = new URL('../../package.json', import.meta.url);
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    const version = typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.1.0';
    cachedDaemonVersion = version;
  } catch {
    cachedDaemonVersion = '0.1.0';
  }
  return cachedDaemonVersion;
}

export function resolveDaemonLogPath(
  stateDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  const override = env.MBOT_DAEMON_LOG_PATH?.trim();
  if (override) return override;
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'MBot', 'logs', 'daemon.log');
  }
  if (stateDir) {
    return path.join(stateDir, 'logs', 'daemon.log');
  }
  return path.join(homeDir, '.mbot', 'logs', 'daemon.log');
}

function formatBrokerUrl(record: BrokerDiscoveryRecord): string {
  return record.socketPath ? `unix://${record.socketPath}` : `tcp://${record.host}:${record.port}`;
}

export function buildBrokerHealthSnapshot(
  pool: Pick<RuntimePoolHealthView, 'isBrokerBacked' | 'stateDir'>,
  activeSessions: number,
): BrokerHealthSnapshot {
  if (!pool.isBrokerBacked) {
    return {
      enabled: false,
      healthy: true,
      status: 'in-process',
      pid: null,
      url: null,
      activeSessions,
      startedAt: null,
    };
  }
  const record = readBrokerDiscoveryRecord(pool.stateDir);
  if (!record || !isPidAlive(record.pid)) {
    return {
      enabled: true,
      healthy: false,
      status: 'offline',
      pid: null,
      url: null,
      activeSessions,
      startedAt: null,
    };
  }
  return {
    enabled: true,
    healthy: true,
    status: 'running',
    pid: record.pid,
    url: formatBrokerUrl(record),
    activeSessions,
    startedAt: record.startedAt ?? null,
  };
}

type ManagedHarnessRuntimeReader = Pick<ManagedHarnessManager, 'listManagedHarnesses'> & {
  listRunningManagedHarnesses?: (conversationId?: string) => ReturnType<ManagedHarnessManager['listManagedHarnesses']>;
};

function readRunningManagedHarnesses(manager?: ManagedHarnessRuntimeReader) {
  if (!manager) return [];
  if (typeof manager.listRunningManagedHarnesses === 'function') {
    return manager.listRunningManagedHarnesses();
  }
  return manager.listManagedHarnesses().filter((r) => r.status === 'running');
}

function collectLocalLiveSessionIds(
  deps: {
    readonly sessionPool: Pick<RuntimePoolHealthView, 'listLiveDaemonSessionIds'>;
    readonly managedHarnessManager?: ManagedHarnessRuntimeReader;
    readonly companionRunner?: Pick<BrokerCompanionSessionRunner, 'listLiveDaemonSessionIds'>;
  },
  runningManagedRuns?: ReturnType<ManagedHarnessManager['listManagedHarnesses']>,
): Set<string> {
  const ids = new Set<string>(deps.sessionPool.listLiveDaemonSessionIds());
  for (const id of deps.companionRunner?.listLiveDaemonSessionIds() ?? []) {
    ids.add(id);
  }
  const running = runningManagedRuns ?? readRunningManagedHarnesses(deps.managedHarnessManager);
  for (const run of running) {
    if (run.status === 'running' && run.daemonSessionId) {
      ids.add(run.daemonSessionId);
    }
  }
  return ids;
}

export function enrichDaemonHealth(
  baseHealth: BaseDaemonHealth,
  pool: Pick<RuntimePoolHealthView, 'isBrokerBacked' | 'stateDir'>,
  stateDir?: string,
): DaemonHealthSnapshot {
  const effectiveStateDir = stateDir ?? pool.stateDir;
  return {
    ...baseHealth,
    daemonPid: process.pid,
    version: resolveDaemonVersion(),
    ...(effectiveStateDir ? { stateDir: effectiveStateDir } : {}),
    logPath: resolveDaemonLogPath(effectiveStateDir),
    broker: buildBrokerHealthSnapshot(pool, baseHealth.activeSessions),
  };
}

function countActiveDispatchJobsSafe(deps: {
  readonly countActiveDispatchJobs?: () => number;
  readonly db?: { prepare: (sql: string) => { get: () => unknown } };
}): number {
  if (deps.countActiveDispatchJobs) {
    try {
      const count = deps.countActiveDispatchJobs();
      return Number.isFinite(count) && count > 0 ? count : 0;
    } catch {
      return 0;
    }
  }
  if (!deps.db) return 0;
  try {
    const row = deps.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM group_dispatch_jobs WHERE status IN ('running', 'queued', 'waiting_lead_answer', 'waiting_answer', 'blocked_by_conflict')",
      )
      .get() as { cnt?: unknown } | undefined;
    return typeof row?.cnt === 'number' && Number.isFinite(row.cnt) ? row.cnt : 0;
  } catch {
    return 0;
  }
}

export function buildDaemonHealthWithRuntime(
  baseHealth: BaseDaemonHealth,
  deps: {
    readonly sessionPool: Pick<RuntimePoolHealthView, 'isBrokerBacked' | 'stateDir' | 'activeSessionCount' | 'listLiveDaemonSessionIds'> & {
      listActiveTurnSnapshots?: () => readonly unknown[];
    };
    readonly managedHarnessManager?: ManagedHarnessRuntimeReader;
    readonly companionRunner?: Pick<BrokerCompanionSessionRunner, 'listLiveDaemonSessionIds'>;
    readonly countActiveDispatchJobs?: () => number;
    readonly db?: { prepare: (sql: string) => { get: () => unknown } };
    readonly stateDir?: string;
  },
): DaemonHealthSnapshot {
  const runningManaged = readRunningManagedHarnesses(deps.managedHarnessManager);
  const activeSessions = Math.max(baseHealth.activeSessions, collectLocalLiveSessionIds(deps, runningManaged).size);
  const runningTurns = deps.sessionPool.listActiveTurnSnapshots?.().length ?? 0;
  const activeManagedRuns = runningManaged.length;
  const activeDispatchJobs = countActiveDispatchJobsSafe(deps);
  return enrichDaemonHealth(
    { ...baseHealth, activeSessions, runningTurns, activeManagedRuns, activeDispatchJobs },
    deps.sessionPool,
    deps.stateDir,
  );
}

export async function countActiveRuntimeSessions(deps: RuntimeControlDeps): Promise<number> {
  const liveIds = collectLocalLiveSessionIds(deps);
  const client = deps.sessionPool.brokerClient;
  if (client) {
    try {
      const descriptors = await client.listSessions();
      for (const desc of descriptors) {
        if (desc.state !== 'closed') liveIds.add(desc.daemonSessionId);
      }
    } catch {
      // Fall back to local live handle counts when broker client disconnects transiently.
    }
  }
  return Math.max(liveIds.size, deps.sessionPool.activeSessionCount);
}

async function readPreviousBrokerPid(pool: PartnerSessionPool): Promise<number | null> {
  if (pool.brokerClient) {
    const ping = await pool.brokerClient.ping().catch(() => undefined);
    if (ping && typeof ping.pid === 'number') return ping.pid;
  }
  const record = readBrokerDiscoveryRecord(pool.stateDir);
  return record && isPidAlive(record.pid) ? record.pid : null;
}

function cleanupStaleBrokerArtifacts(stateDir: string, orphanPid: number | null): void {
  if (orphanPid !== null && isPidAlive(orphanPid)) {
    try { process.kill(orphanPid, 'SIGTERM'); } catch { /* Ignore ESRCH/EPERM. */ }
  }
  const record = readBrokerDiscoveryRecord(stateDir);
  for (const target of [path.join(stateDir, 'broker.json'), path.join(stateDir, 'broker.sock'), record?.socketPath]) {
    if (!target) continue;
    try { fs.rmSync(target, { force: true }); } catch { /* Ignore cleanup error. */ }
  }
}

async function waitForBrokerExit(stateDir: string, previousPid: number | null): Promise<void> {
  const deadline = Date.now() + 800;
  while (Date.now() < deadline) {
    const recordGone = !readBrokerDiscoveryRecord(stateDir);
    const pidGone = previousPid === null || !isPidAlive(previousPid);
    if (recordGone && pidGone) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function abortRunningManagedHarnesses(manager?: ManagedHarnessManager): Promise<void> {
  if (!manager) return;
  for (const run of readRunningManagedHarnesses(manager)) {
    if (run.status === 'running') {
      await manager.abortManagedHarness(run.runId).catch(() => {});
    }
  }
}

export async function restartRuntimeBroker(
  deps: RuntimeControlDeps,
  options?: { force?: boolean },
): Promise<RestartBrokerResult> {
  const activeSessions = await countActiveRuntimeSessions(deps);
  if (activeSessions > 0 && !options?.force) {
    throw new ActiveSessionsExistError(activeSessions);
  }
  const hadConnectedClient = Boolean(deps.sessionPool.brokerClient);
  const previousPid = deps.sessionPool.isBrokerBacked ? await readPreviousBrokerPid(deps.sessionPool) : null;
  await deps.companionRunner?.closeAll({ killSessions: true });
  await abortRunningManagedHarnesses(deps.managedHarnessManager);
  await deps.sessionPool.resetBrokerConnection(true);
  if (!deps.sessionPool.isBrokerBacked) {
    return { restarted: true, previousPid: null, brokerPid: null, activeSessions: 0 };
  }
  if (!hadConnectedClient && previousPid !== null) {
    cleanupStaleBrokerArtifacts(deps.sessionPool.stateDir, previousPid);
  }
  await waitForBrokerExit(deps.sessionPool.stateDir, previousPid);
  const freshClient = await deps.sessionPool.ensureBrokerClient();
  const ping = await freshClient.ping().catch(() => undefined);
  const record = readBrokerDiscoveryRecord(deps.sessionPool.stateDir);
  const brokerPid = ping?.pid ?? (record && isPidAlive(record.pid) ? record.pid : null);
  return { restarted: true, previousPid, brokerPid, activeSessions: 0 };
}

export function scheduleDaemonReload(
  res: ServerResponse,
  onRestartDaemon?: () => Promise<void> | void,
): RestartDaemonResult {
  const result: RestartDaemonResult = {
    restarting: true,
    previousPid: process.pid,
    brokerPreserved: true,
  };
  if (onRestartDaemon) {
    res.once('finish', () => {
      const timer = setTimeout(() => {
        void Promise.resolve(onRestartDaemon()).catch(() => {});
      }, 25);
      timer.unref?.();
    });
  }
  return result;
}
