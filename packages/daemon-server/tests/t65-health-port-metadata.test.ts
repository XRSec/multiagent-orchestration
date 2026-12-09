/**
 * Purpose: Track T65 backend verification suite for live bound listenPort and bindHost reporting on GET /api/health.
 * Context: Verifies createDaemonHttpServer merges actual httpServer.address() port & host into GET /api/health instead of assuming 4310.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t65-health-port-metadata.test.ts`.
 * Prerequisites: Node >= 22.18.0 and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  createDaemonHttpServer,
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  type DaemonHealthSnapshot,
  type DaemonServiceFacade,
} from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t65-health-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Track T65: GET /api/health reports live listenPort and bindHost', () => {
  it('returns the actual ephemeral non-4310 bound port and host in GET /api/health', async () => {
    const stateDir = makeTempDir();
    const settings = { remoteAccess: { ...DEFAULT_REMOTE_ACCESS_SETTINGS } };
    const baseHealth: DaemonHealthSnapshot = {
      ok: true,
      keepDaemonAlive: true,
      daemonPid: process.pid,
      activeSessions: 0,
      latestSeq: 7,
      partnerCount: 2,
      version: '0.1.0',
      stateDir,
      broker: {
        enabled: false,
        healthy: true,
        status: 'in-process',
        pid: null,
        url: null,
        activeSessions: 0,
      },
    };
    const facade = {
      getHealth: () => baseHealth,
      getSettings: () => settings,
      close: async () => undefined,
    } as unknown as DaemonServiceFacade;

    const server = createDaemonHttpServer(facade, {
      host: '127.0.0.1',
      port: 0,
      stateDir,
    });
    const addr = await server.start();
    try {
      assert.ok(addr.port > 0, 'Expected ephemeral port > 0');
      assert.notEqual(addr.port, 4310, 'Ephemeral test port should not be hardcoded 4310');

      const res = await fetch(`${addr.baseUrl}/api/health`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        data: DaemonHealthSnapshot;
      };
      assert.equal(body.ok, true);
      assert.equal(body.data.listenPort, addr.port);
      assert.equal(body.data.bindHost, '127.0.0.1');
      assert.equal(body.data.daemonPid, process.pid);
    } finally {
      await server.stop();
    }
  });
});
