/**
 * Purpose: Unit and route integration tests for T56 GET /api/health metadata and IdleReleaseSettingsSchema.
 * Context: Verifies resolveDaemonVersion, resolveDaemonLogPath, live /api/health version/stateDir/logPath, and all-zero idleRelease parsing.
 * Exports/Usage: Executed via `node --test tests/t56-health-metadata.test.ts` or `npm --prefix packages/daemon-server run verify`.
 * Prerequisites: Node >= 22.18.0, ../src/index.ts, ../src/contracts-settings.ts, and ./helpers/broker-cleanup.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  IdleReleaseSettingsSchema,
} from '../src/contracts-settings.ts';
import {
  createMbotDaemon,
  resolveDaemonLogPath,
  resolveDaemonVersion,
  type DaemonHealthSnapshot,
} from '../src/index.ts';
import { runCleanups } from './helpers/broker-cleanup.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const brokerStateDirs: string[] = [];

afterEach(async () => {
  await runCleanups(cleanups, brokerStateDirs);
  brokerStateDirs.length = 0;
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('T56 health metadata & idle release schema', () => {
  it('resolveDaemonVersion() returns semver matching packages/daemon-server/package.json', () => {
    const pkgUrl = new URL('../package.json', import.meta.url);
    const pkg = JSON.parse(fs.readFileSync(pkgUrl, 'utf8')) as { version: string };
    const version = resolveDaemonVersion();
    assert.match(version, /^\d+\.\d+\.\d+/);
    assert.equal(version, pkg.version);
  });

  it('resolveDaemonLogPath() honors env override, darwin default, and non-darwin stateDir fallback', () => {
    const customHome = path.join(os.tmpdir(), 't56-home');
    const customState = path.join(os.tmpdir(), 't56-state');

    assert.equal(
      resolveDaemonLogPath(
        customState,
        { MBOT_DAEMON_LOG_PATH: '  /var/log/mbot-custom.log  ' },
        'darwin',
        customHome,
      ),
      '/var/log/mbot-custom.log',
    );
    assert.equal(
      resolveDaemonLogPath(customState, {}, 'darwin', customHome),
      path.join(customHome, 'Library', 'Application Support', 'MBot', 'logs', 'daemon.log'),
    );
    assert.equal(
      resolveDaemonLogPath(customState, {}, 'linux', customHome),
      path.join(customState, 'logs', 'daemon.log'),
    );
    assert.equal(
      resolveDaemonLogPath(undefined, {}, 'linux', customHome),
      path.join(customHome, '.mbot', 'logs', 'daemon.log'),
    );
  });

  it('GET /api/health returns version, stateDir, and logPath', async () => {
    const root = createTempDir('mbot-t56-');
    const stateDir = path.join(root, '.mbot');
    const partnersRootDir = path.join(root, 'partners');
    fs.mkdirSync(partnersRootDir, { recursive: true });

    const daemon = createMbotDaemon({
      host: '127.0.0.1',
      port: 0,
      dbPath: ':memory:',
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      brokerMode: 'in-process',
      autoStartScheduler: false,
      sseKeepaliveMs: 0,
      webUiDistDir: false,
    });
    cleanups.push(() => daemon.stop({ killSessions: true }));

    const addr = await daemon.start();
    const prevLogPathEnv = process.env.MBOT_DAEMON_LOG_PATH;
    try {
      delete process.env.MBOT_DAEMON_LOG_PATH;
      const res = await fetch(`${addr.baseUrl}/api/health`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; data: DaemonHealthSnapshot };
      assert.equal(body.ok, true);
      assert.equal(body.data.version, resolveDaemonVersion());
      assert.equal(body.data.stateDir, stateDir);
      assert.equal(body.data.logPath, resolveDaemonLogPath(stateDir));

      const overridePath = path.join(root, 'custom-daemon.log');
      process.env.MBOT_DAEMON_LOG_PATH = overridePath;
      const overrideRes = await fetch(`${addr.baseUrl}/api/health`);
      assert.equal(overrideRes.status, 200);
      const overrideBody = (await overrideRes.json()) as { ok: boolean; data: DaemonHealthSnapshot };
      assert.equal(overrideBody.data.logPath, overridePath);
    } finally {
      if (prevLogPathEnv === undefined) {
        delete process.env.MBOT_DAEMON_LOG_PATH;
      } else {
        process.env.MBOT_DAEMON_LOG_PATH = prevLogPathEnv;
      }
    }
  });

  it('IdleReleaseSettingsSchema parses both defaults and all-zero disabled state', () => {
    assert.deepEqual(
      IdleReleaseSettingsSchema.parse(DEFAULT_IDLE_RELEASE_SETTINGS),
      DEFAULT_IDLE_RELEASE_SETTINGS,
    );
    const disabled = {
      primaryMinutes: 0,
      automatedMinutes: 0,
      companionMinutes: 0,
      maxIdleResident: 0,
    };
    assert.deepEqual(IdleReleaseSettingsSchema.parse(disabled), disabled);
  });
});
