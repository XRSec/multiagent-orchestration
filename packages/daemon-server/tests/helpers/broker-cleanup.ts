/**
 * Purpose: Deterministic teardown helpers for detached SessionRunnerBroker test suites.
 * Context: Prevents temporary broker/cli.ts process leaks via LIFO cleanup and broker.json PID SIGTERM fallback.
 * Exports/Usage: Import { terminateBrokerFromStateDir, runCleanups } from './helpers/broker-cleanup.ts'.
 * Prerequisites: Node >= 22.18.0 (node:fs, node:path), @multiagent/agent-bridge.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readBrokerDiscoveryRecord } from '@multiagent/agent-bridge';

function readFallbackPid(discoveryFile: string): number | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(discoveryFile, 'utf8')) as { pid?: unknown };
    return typeof raw.pid === 'number' ? raw.pid : undefined;
  } catch {
    return undefined;
  }
}

export function terminateBrokerFromStateDir(stateDir: string): void {
  const resolved = path.resolve(stateDir);
  const discoveryFile = path.join(resolved, 'broker.json');
  const discovery = readBrokerDiscoveryRecord(resolved);
  const pid = discovery?.pid ?? readFallbackPid(discoveryFile);
  if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* Ignore ESRCH/EPERM. */ }
  }
  for (const target of [discoveryFile, path.join(resolved, 'broker.sock'), discovery?.socketPath]) {
    if (!target) continue;
    try { fs.rmSync(target, { force: true }); } catch { /* Ignore cleanup errors. */ }
  }
}

export async function runCleanups(
  tasks: Array<() => Promise<void> | void>,
  stateDirs: readonly string[] = [],
): Promise<void> {
  while (tasks.length > 0) {
    const task = tasks.pop();
    if (task) await Promise.resolve(task()).catch(() => {});
  }
  for (const dir of stateDirs) terminateBrokerFromStateDir(dir);
}
