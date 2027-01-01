/**
 * Purpose: Unit and broker pass-through tests for AGY --gemini-dir account pool isolation.
 * Context: Verifies Track T28 Pillar A spawn args, AGY_CLI_FORCE_FILE_TOKEN_STORAGE env, and broker forwarding.
 * Exports/Usage: Executed via `node --test tests/agy-gemini-dir-isolation.test.ts` or `npm --prefix packages/agent-bridge run verify`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge modules.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyHarnessAdapter,
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  buildAgyAcpSpawnArgs,
  createDefaultBuiltInArtifact,
  type AcpSpawnSpec,
  type AcpTransport,
  type AcpTransportFactory,
} from '../src/index.ts';
import { terminateBrokerFromStateDir } from './helpers/broker-cleanup.ts';

const cleanupQueue: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupQueue.length > 0) {
    const task = cleanupQueue.pop();
    if (task) await task();
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupQueue.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createMockTransportFactory(onSpawn: (spec: AcpSpawnSpec) => void): AcpTransportFactory {
  return async (spec) => {
    onSpawn(spec);
    return {
      request: async <T>(method: string) => (method === 'session/new' ? { sessionId: 'ext-iso-1' } : {}) as T,
      notify: async () => {},
      onNotification: () => () => {},
      onServerRequest: () => {},
      close: async () => {},
    } satisfies AcpTransport;
  };
}

describe('AGY --gemini-dir isolation (Track T28 Pillar A)', () => {
  it('places --settings and --model before acp and --gemini-dir + default --app-data-dir after acp', () => {
    const args = buildAgyAcpSpawnArgs('research-auditor', {
      model: 'gemini-4-hydrogen-high',
      geminiDir: ' /tmp/mbot-acc/.gemini ',
    });
    assert.deepEqual(args, [
      '--settings',
      '{"useG1Credits":false}',
      '--model',
      'gemini-4-hydrogen-high',
      'acp',
      '--disable-telemetry',
      '--gemini-dir',
      '/tmp/mbot-acc/.gemini',
      '--app-data-dir',
      'antigravity-cli',
      '--agent',
      'research-auditor',
    ]);
  });

  it('honors explicit appDataDir override with geminiDir and rejects whitespace-only geminiDir', () => {
    const args = buildAgyAcpSpawnArgs('default-agy', {
      geminiDir: '/tmp/mbot-acc/.gemini',
      appDataDir: 'custom-app',
      useDefaultAgent: true,
    });
    assert.deepEqual(args, [
      '--settings',
      '{"useG1Credits":false}',
      'acp',
      '--disable-telemetry',
      '--gemini-dir',
      '/tmp/mbot-acc/.gemini',
      '--app-data-dir',
      'custom-app',
    ]);
    assert.throws(
      () => buildAgyAcpSpawnArgs('research-auditor', { geminiDir: '   ' }),
      /geminiDir must be a non-empty string\./,
    );
  });

  it('keeps extraArgs rejecting raw --gemini-dir and --gemini-dir=... flags', () => {
    assert.throws(
      () => buildAgyAcpSpawnArgs('research-auditor', { extraArgs: ['--gemini-dir', '/tmp/bad'] }),
      /Forbidden AGY ACP flag/,
    );
    assert.throws(
      () => buildAgyAcpSpawnArgs('research-auditor', { extraArgs: ['--gemini-dir=/tmp/bad'] }),
      /Forbidden AGY ACP flag/,
    );
  });

  it('AgyHarnessAdapter.openSession forwards --gemini-dir and injects AGY_CLI_FORCE_FILE_TOKEN_STORAGE without touching HOME', async () => {
    const capturedSpecs: AcpSpawnSpec[] = [];
    const adapter = new AgyHarnessAdapter({
      transportFactory: createMockTransportFactory((spec) => capturedSpecs.push(spec)),
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default-agy', harness: 'agy' });

    const handle = await adapter.openSession({
      daemonSessionId: 'iso-session-1',
      artifact,
      cwd: process.cwd(),
      geminiDir: '/tmp/mbot-acc/.gemini',
      env: { CUSTOM_FLAG: 'yes' },
    });
    await handle.close();

    assert.equal(capturedSpecs.length, 1);
    const spec = capturedSpecs[0]!;
    const acpIdx = spec.args.indexOf('acp');
    const geminiDirIdx = spec.args.indexOf('--gemini-dir');
    const appDataDirIdx = spec.args.indexOf('--app-data-dir');
    assert.ok(acpIdx > 0);
    assert.ok(geminiDirIdx > acpIdx);
    assert.equal(spec.args[geminiDirIdx + 1], '/tmp/mbot-acc/.gemini');
    assert.ok(appDataDirIdx > geminiDirIdx);
    assert.equal(spec.args[appDataDirIdx + 1], 'antigravity-cli');
    assert.deepEqual(spec.env, {
      CUSTOM_FLAG: 'yes',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      AGY_CLI_AUTO_COMPACT_OVERRIDE: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? '650K',
      AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? 'true',
    });
    assert.equal('HOME' in (spec.env ?? {}), false);

    // Explicit HOME in request.env must not be overwritten, and whitespace-only geminiDir must reject.
    const handleWithHome = await adapter.openSession({
      daemonSessionId: 'iso-session-2',
      artifact,
      cwd: process.cwd(),
      geminiDir: '/tmp/mbot-acc-2/.gemini',
      env: { HOME: '/Users/preserved-home' },
    });
    await handleWithHome.close();
    assert.equal(capturedSpecs[1]?.env?.HOME, '/Users/preserved-home');
    assert.equal(capturedSpecs[1]?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');

    await assert.rejects(
      () =>
        adapter.openSession({
          daemonSessionId: 'iso-session-bad',
          artifact,
          cwd: process.cwd(),
          geminiDir: '   ',
        }),
      /geminiDir must be a non-empty string\./,
    );
  });

  it('SessionRunnerBrokerClient.openSession forwards geminiDir verbatim through SessionRunnerBrokerServer', async () => {
    const rootDir = createTempDir('mb-gemini-broker-');
    const stateDir = path.join(rootDir, 'state');
    const capturedSpecs: AcpSpawnSpec[] = [];
    const agyAdapter = new AgyHarnessAdapter({
      transportFactory: createMockTransportFactory((spec) => capturedSpecs.push(spec)),
    });
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default-agy', harness: 'agy' });

    let server: SessionRunnerBrokerServer | undefined;
    let client: SessionRunnerBrokerClient | undefined;
    try {
      server = new SessionRunnerBrokerServer({
        stateDir,
        adapters: { agy: agyAdapter },
      });
      const discovery = await server.start();
      client = await SessionRunnerBrokerClient.connect(discovery);

      const brokerHandle = await client.openSession({
        daemonSessionId: 'broker-gemini-iso-1',
        artifact,
        cwd: rootDir,
        geminiDir: '/tmp/broker-pool/.gemini',
      });
      await brokerHandle.close();

      assert.equal(capturedSpecs.length, 1);
      const spec = capturedSpecs[0]!;
      assert.equal(spec.args[spec.args.indexOf('--gemini-dir') + 1], '/tmp/broker-pool/.gemini');
      assert.equal(spec.args[spec.args.indexOf('--app-data-dir') + 1], 'antigravity-cli');
      assert.equal(spec.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
      assert.equal('HOME' in (spec.env ?? {}), false);
    } finally {
      await client?.closeClientOnly().catch(() => {});
      await server?.shutdown({ killSessions: true }).catch(() => {});
      terminateBrokerFromStateDir(stateDir);
    }
  });
});
