/**
 * Purpose: Deterministic broker teardown and PID-fallback cleanup helpers for agent-bridge tests.
 * Context: Ensures detached SessionRunnerBroker processes never leak across failures or partial Promise.all results.
 * Exports/Usage: Export terminateBrokerFromStateDir and safeShutdownBrokerClients.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS) and ../../src/index.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveBrokerPaths, type SessionRunnerBrokerClient } from '../../src/index.ts';

export function terminateBrokerFromStateDir(stateDir: string): void {
  const { discoveryFilePath, socketPath } = resolveBrokerPaths(stateDir);
  try {
    const raw = fs.readFileSync(discoveryFilePath, 'utf8');
    const pid = (JSON.parse(raw) as { pid?: unknown } | null)?.pid;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* ESRCH/EPERM ignored */
      }
    }
  } catch {
    /* broker.json absent or unreadable */
  }
  try {
    fs.rmSync(discoveryFilePath, { force: true });
  } catch {
    /* ignore */
  }
  const sock = socketPath ?? path.join(path.resolve(stateDir), 'broker.sock');
  try {
    fs.rmSync(sock, { force: true });
  } catch {
    /* ignore */
  }
}

export async function safeShutdownBrokerClients(
  clients: ReadonlyArray<SessionRunnerBrokerClient | undefined>,
): Promise<void> {
  for (const client of clients) {
    if (client) await client.shutdownBroker({ killSessions: true }).catch(() => {});
  }
}
