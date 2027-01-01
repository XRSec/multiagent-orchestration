/**
 * Purpose: Verification suite for Track T83 OS app-data default stateDir, space-in-path runtime helpers, and bundled-partners nativeTools guard.
 * Context: Guards cross-platform default stateDir resolution, CLI precedence, space-safe shim/socket/workspace paths, and bundled partner manifests.
 * Exports/Usage: Run via `node --test packages/daemon-server/tests/t83-state-dir-and-bundled-tools.test.ts`.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly: true), node:test, and @multiagent/agent-bridge.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_UNIX_SOCKET_PATH_BYTES, resolveBrokerPaths } from '@multiagent/agent-bridge';
import { parseCliArgs } from '../src/cli.ts';
import { resolveDefaultMbotStateDir as resolveDefaultFromBarrel } from '../src/index.ts';
import { materializeCliTakeoverShims } from '../src/orchestrator/cli-takeover-shim.ts';
import { ensureGroupDedicatedWorkspaceDir } from '../src/orchestrator/group-workspace-dir.ts';
import { materializeSafeRmShim } from '../src/orchestrator/safe-rm-shim.ts';
import { resolveDefaultMbotStateDir } from '../src/state-dir.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('T83 Part A: resolveDefaultMbotStateDir & parseCliArgs', () => {
  it('resolves OS app-data stateDir across darwin, win32, and linux with env overrides', () => {
    assert.equal(resolveDefaultFromBarrel, resolveDefaultMbotStateDir);

    assert.equal(
      resolveDefaultMbotStateDir({
        platform: 'darwin',
        homeDir: '/home/demo',
        env: {},
      }),
      '/home/demo/Library/Application Support/MBot',
    );

    assert.equal(
      resolveDefaultMbotStateDir({
        platform: 'win32',
        homeDir: 'C:\\UsersMock\\demo',
        env: { APPDATA: 'C:\\UsersMock\\demo\\CustomRoaming' },
      }),
      'C:\\UsersMock\\demo\\CustomRoaming\\MBot',
    );

    assert.equal(
      resolveDefaultMbotStateDir({
        platform: 'win32',
        homeDir: 'C:\\UsersMock\\demo',
        env: { APPDATA: '   ' },
      }),
      'C:\\UsersMock\\demo\\AppData\\Roaming\\MBot',
    );

    assert.equal(
      resolveDefaultMbotStateDir({
        platform: 'linux',
        homeDir: '/home/demo',
        env: { XDG_DATA_HOME: '/var/opt/xdg-data' },
      }),
      '/var/opt/xdg-data/MBot',
    );

    assert.equal(
      resolveDefaultMbotStateDir({
        platform: 'linux',
        homeDir: '/home/demo',
        env: {},
      }),
      '/home/demo/.local/share/MBot',
    );

    assert.equal(
      resolveDefaultMbotStateDir({
        platform: 'darwin',
        homeDir: '/home/demo',
        env: { MBOT_STATE_DIR: '  /opt/mbot state  ' },
      }),
      path.posix.resolve('/opt/mbot state'),
    );

    assert.equal(
      resolveDefaultMbotStateDir({
        platform: 'win32',
        homeDir: 'C:\\UsersMock\\demo',
        env: { MBOT_STATE_DIR: 'D:\\Custom\\MBot State', APPDATA: 'C:\\Ignored' },
      }),
      'D:\\Custom\\MBot State',
    );
  });

  it('defaults parseCliArgs stateDir to resolveDefaultMbotStateDir while keeping --state-dir highest priority', () => {
    const wsDir = makeTempDir('t83-cli-ws-');

    const defaultCfg = parseCliArgs(['--workspace', wsDir], {});
    assert.equal(defaultCfg.stateDir, path.resolve(resolveDefaultMbotStateDir({ env: {} })));
    assert.equal(defaultCfg.dbPath, path.join(defaultCfg.stateDir, 'daemon.sqlite'));

    const envStateDir = path.join(wsDir, 'custom-env-state');
    const envCfg = parseCliArgs(['--workspace', wsDir], { MBOT_STATE_DIR: envStateDir });
    assert.equal(envCfg.stateDir, path.resolve(envStateDir));

    const explicitStateDir = path.join(wsDir, 'explicit-cli-state');
    const explicitCfg = parseCliArgs(
      ['--workspace', wsDir, '--state-dir', explicitStateDir],
      { MBOT_STATE_DIR: envStateDir },
    );
    assert.equal(explicitCfg.stateDir, path.resolve(explicitStateDir));
  });
});

describe('T83 Part C: space-in-path runtime safety & bundled partners nativeTools guard', () => {
  it('handles spaces in Application Support/MBot across broker paths, group workspaces, and materialized shims', () => {
    const root = makeTempDir('t83-space-');
    const stateDir = path.join(root, 'Application Support', 'MBot');
    fs.mkdirSync(stateDir, { recursive: true });
    const resolvedStateDir = path.resolve(stateDir);

    const brokerPaths = resolveBrokerPaths(stateDir);
    assert.equal(brokerPaths.stateDir, resolvedStateDir);
    assert.equal(brokerPaths.discoveryFilePath, path.join(resolvedStateDir, 'broker.json'));
    const candidateSock = path.join(resolvedStateDir, 'broker.sock');
    if (Buffer.byteLength(candidateSock, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) {
      assert.equal(brokerPaths.socketPath, candidateSock);
    } else {
      assert.equal(brokerPaths.socketPath, undefined);
    }

    const groupCwd = ensureGroupDedicatedWorkspaceDir(stateDir, 'conv-space-test');
    assert.equal(groupCwd, path.join(resolvedStateDir, 'workspaces', 'groups', 'conv-space-test'));
    assert.equal(fs.statSync(groupCwd).isDirectory(), true);

    const takeoverShims = materializeCliTakeoverShims(stateDir);
    const safeRmShims = materializeSafeRmShim(stateDir);
    assert.equal(takeoverShims.shimDir, safeRmShims.shimDir);
    assert.equal(fs.existsSync(takeoverShims.mbotAgyPath), true);
    assert.equal(fs.existsSync(takeoverShims.mbotClaudePath), true);
    assert.equal(fs.existsSync(safeRmShims.rmPath), true);

    const proc = spawnSync(safeRmShims.rmPath, ['--version'], {
      cwd: groupCwd,
      encoding: 'utf8',
    });
    assert.equal(proc.error, undefined, `unexpected spawn error: ${proc.error?.message}`);
    assert.equal(proc.status, 0, `expected rm --version status 0, stderr=${proc.stderr}`);
    assert.match(proc.stdout, /safe-rm \(MBot\)/);
  });

  it('requires native tools for ordinary bundled partners and none for the curator', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const bundledRoot = path.resolve(testDir, '..', 'bundled-partners');
    const partnerDirs = fs
      .readdirSync(bundledRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    assert.ok(
      partnerDirs.length >= 13,
      `expected >= 13 bundled partner directories, found ${partnerDirs.length}`,
    );

    for (const dirName of partnerDirs) {
      const manifestPath = path.join(bundledRoot, dirName, 'manifest.json');
      assert.equal(fs.existsSync(manifestPath), true, `missing manifest.json for ${dirName}`);
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { id: string; nativeTools?: unknown };
      assert.equal(parsed.id, dirName);
      if (parsed.id === 'memory-curator') {
        assert.deepEqual(parsed.nativeTools, []);
        continue;
      }
      assert.ok(
        Array.isArray(parsed.nativeTools),
        `manifest ${dirName}/manifest.json must declare array nativeTools`,
      );
      assert.ok(
        parsed.nativeTools.length > 0,
        `manifest ${dirName}/manifest.json must have non-empty nativeTools`,
      );
    }
  });
});
