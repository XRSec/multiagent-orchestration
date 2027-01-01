/**
 * Purpose: Unit tests for A-179 Claude Code hook isolation (--settings disableAllHooks) and legacy session migration.
 * Context: Verifies buildClaudeSettingsJson/buildClaudeCodeSpawnArgs isolation flags and migrateLegacyClaudeSessionIfNeeded.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/agent-bridge/tests/a179-nowledge-mem-isolation.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and ../src/harness/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createDefaultBuiltInArtifact } from '../src/index.ts';
import { ClaudeCodeHarnessAdapter } from '../src/harness/claude-code-adapter.ts';
import {
  buildClaudeCodeSpawnArgs,
  buildClaudeSettingsJson,
  type ClaudeSpawnSpec,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
} from '../src/harness/claude-code-stdio-transport.ts';
import { migrateLegacyClaudeSessionIfNeeded } from '../src/harness/claude-session-migration.ts';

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

function readArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function createMockClaudeFactory(): {
  spawnSpecs: ClaudeSpawnSpec[];
  factory: ClaudeStreamTransportFactory;
} {
  const spawnSpecs: ClaudeSpawnSpec[] = [];
  const factory: ClaudeStreamTransportFactory = async (spec) => {
    spawnSpecs.push(spec);
    const transport: ClaudeStreamTransport = {
      pid: 41790,
      async send() {},
      onFrame() { return () => {}; },
      onClose() { return () => {}; },
      async close() {},
    };
    return transport;
  };
  return { spawnSpecs, factory };
}

describe('A-179 Lane 1: Claude Code hook isolation without breaking isolated plugins', () => {
  it('omits disableAllHooks by default so isolated MBot plugins can run hooks, and emits it when requested', () => {
    assert.equal(buildClaudeSettingsJson({}), undefined);
    assert.equal(buildClaudeSettingsJson({ ultracode: false }), undefined);
    assert.deepEqual(
      JSON.parse(buildClaudeSettingsJson({ ultracode: true, effortLevel: 'minimal' }) ?? '{}'),
      { ultracode: true, effortLevel: 'low' },
    );
    assert.deepEqual(
      JSON.parse(buildClaudeSettingsJson({ disableAllHooks: true, ultracode: true, effortLevel: 'minimal' }) ?? '{}'),
      { disableAllHooks: true, ultracode: true, effortLevel: 'low' },
    );

    const bareArgs = buildClaudeCodeSpawnArgs({
      useDefaultAgent: true,
      ultracode: false,
      effortLevel: undefined,
    });
    assert.ok(bareArgs.includes('--strict-mcp-config'));
    assert.equal(readArgValue(bareArgs, '--setting-sources'), '');
    assert.equal(bareArgs.includes('--settings'), false);

    const configuredArgs = buildClaudeCodeSpawnArgs({
      systemPrompt: 'Isolated agent',
      ultracode: true,
      effortLevel: 'high',
      disableAllHooks: true,
    });
    assert.deepEqual(JSON.parse(readArgValue(configuredArgs, '--settings') ?? '{}'), {
      disableAllHooks: true,
      ultracode: true,
      effortLevel: 'high',
    });
  });

  it('ClaudeCodeHarnessAdapter enables disableAllHooks only on host ~/.claude fallback, never in isolated CLAUDE_CONFIG_DIR', async () => {
    const root = createTempDir('a179-hook-gate-');
    const fakeHome = path.join(root, 'home');
    const isolatedDir = path.join(root, 'isolated-cfg');
    const cwd = path.join(root, 'repo');
    fs.mkdirSync(cwd, { recursive: true });

    const prevHome = process.env.HOME;
    const prevCfg = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = fakeHome;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const mock = createMockClaudeFactory();
      const adapter = new ClaudeCodeHarnessAdapter({ transportFactory: mock.factory });
      const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });

      const hostHandle = await adapter.openSession({ sessionId: 'mbot-host-fallback', artifact, cwd, useDefaultAgent: true });
      cleanupQueue.push(() => hostHandle.close());
      assert.deepEqual(JSON.parse(readArgValue(mock.spawnSpecs[0]?.args ?? [], '--settings') ?? '{}'), {
        disableAllHooks: true,
      });

      const isoHandle = await adapter.openSession({
        sessionId: 'mbot-isolated-home',
        artifact,
        cwd,
        useDefaultAgent: true,
        extraEnv: { CLAUDE_CONFIG_DIR: isolatedDir },
      });
      cleanupQueue.push(() => isoHandle.close());
      assert.equal((mock.spawnSpecs[1]?.args ?? []).includes('--settings'), false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevCfg;
    }
  });
});

describe('A-179 Lane 1: migrateLegacyClaudeSessionIfNeeded', () => {
  it('copies transcript .jsonl and sibling subagent dir from hostClaudeDir to isolated claudeConfigDir', () => {
    const root = createTempDir('a179-migrate-');
    const hostClaudeDir = path.join(root, 'host-claude');
    const claudeConfigDir = path.join(root, 'isolated-claude');
    const cwd = path.join(root, 'workspace', 'my_repo');
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const sessionId = 'sess-legacy-101';

    const srcProjectDir = path.join(hostClaudeDir, 'projects', encoded);
    const srcSubagentDir = path.join(srcProjectDir, sessionId, 'subagents');
    fs.mkdirSync(srcSubagentDir, { recursive: true });
    fs.writeFileSync(path.join(srcProjectDir, `${sessionId}.jsonl`), '{"type":"user","text":"hi"}\n', 'utf8');
    fs.writeFileSync(path.join(srcSubagentDir, 'agent-1.jsonl'), '{"type":"assistant","text":"sub"}\n', 'utf8');

    const result = migrateLegacyClaudeSessionIfNeeded({
      claudeConfigDir,
      cwd,
      sessionId,
      hostClaudeDir,
    });

    const expectedTarget = path.join(claudeConfigDir, 'projects', encoded, `${sessionId}.jsonl`);
    assert.equal(result.migrated, true);
    assert.equal(result.targetPath, expectedTarget);
    assert.equal(fs.readFileSync(expectedTarget, 'utf8'), '{"type":"user","text":"hi"}\n');
    assert.equal(
      fs.readFileSync(path.join(claudeConfigDir, 'projects', encoded, sessionId, 'subagents', 'agent-1.jsonl'), 'utf8'),
      '{"type":"assistant","text":"sub"}\n',
    );
  });

  it('finds transcript via direct project subdir fallback when encoded cwd differs', () => {
    const root = createTempDir('a179-fallback-');
    const hostClaudeDir = path.join(root, 'host-claude');
    const claudeConfigDir = path.join(root, 'isolated-claude');
    const sessionId = 'sess-subdir-202';
    const legacyDirName = '-private-tmp-legacy-path';

    const srcProjectDir = path.join(hostClaudeDir, 'projects', legacyDirName);
    fs.mkdirSync(srcProjectDir, { recursive: true });
    fs.writeFileSync(path.join(srcProjectDir, `${sessionId}.jsonl`), '{"type":"user"}\n', 'utf8');

    const result = migrateLegacyClaudeSessionIfNeeded({
      claudeConfigDir,
      cwd: path.join(root, 'other-cwd'),
      sessionId,
      hostClaudeDir,
    });

    const expectedTarget = path.join(claudeConfigDir, 'projects', legacyDirName, `${sessionId}.jsonl`);
    assert.equal(result.migrated, true);
    assert.equal(result.targetPath, expectedTarget);
    assert.equal(fs.readFileSync(expectedTarget, 'utf8'), '{"type":"user"}\n');
  });

  it('skips when target already exists and is non-empty, or when dirs match, or on invalid sessionId', () => {
    const root = createTempDir('a179-skip-');
    const hostClaudeDir = path.join(root, 'host-claude');
    const claudeConfigDir = path.join(root, 'isolated-claude');
    const cwd = '/tmp/ws-skip';
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const sessionId = 'sess-existing-303';

    const srcFile = path.join(hostClaudeDir, 'projects', encoded, `${sessionId}.jsonl`);
    const dstFile = path.join(claudeConfigDir, 'projects', encoded, `${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(srcFile), { recursive: true });
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.writeFileSync(srcFile, '{"source":"host"}\n', 'utf8');
    fs.writeFileSync(dstFile, '{"target":"already-migrated"}\n', 'utf8');

    assert.deepEqual(
      migrateLegacyClaudeSessionIfNeeded({ claudeConfigDir, cwd, sessionId, hostClaudeDir }),
      { migrated: false },
    );
    assert.equal(fs.readFileSync(dstFile, 'utf8'), '{"target":"already-migrated"}\n');

    assert.deepEqual(
      migrateLegacyClaudeSessionIfNeeded({
        claudeConfigDir: hostClaudeDir,
        cwd,
        sessionId,
        hostClaudeDir,
      }),
      { migrated: false },
    );

    for (const badId of [undefined, '', '   ', '../escape', 'dir/sess', 'dir\\sess', 'a..b']) {
      assert.deepEqual(
        migrateLegacyClaudeSessionIfNeeded({
          claudeConfigDir,
          cwd,
          sessionId: badId,
          hostClaudeDir,
        }),
        { migrated: false },
      );
    }
  });

  it('returns { migrated: false } non-fatally when host transcript is missing or destination cannot be created', () => {
    const root = createTempDir('a179-nonfatal-');
    const hostClaudeDir = path.join(root, 'missing-host');
    const claudeConfigDir = path.join(root, 'isolated-claude');

    assert.deepEqual(
      migrateLegacyClaudeSessionIfNeeded({
        claudeConfigDir,
        cwd: '/tmp/ws-missing',
        sessionId: 'sess-missing',
        hostClaudeDir,
      }),
      { migrated: false },
    );

    // Block target creation by placing a regular file where 'projects' directory should be.
    const cwd = '/tmp/ws-blocked';
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const srcFile = path.join(hostClaudeDir, 'projects', encoded, 'sess-blocked.jsonl');
    fs.mkdirSync(path.dirname(srcFile), { recursive: true });
    fs.writeFileSync(srcFile, '{"type":"user"}\n', 'utf8');
    fs.mkdirSync(claudeConfigDir, { recursive: true });
    fs.writeFileSync(path.join(claudeConfigDir, 'projects'), 'not-a-directory', 'utf8');

    assert.deepEqual(
      migrateLegacyClaudeSessionIfNeeded({
        claudeConfigDir,
        cwd,
        sessionId: 'sess-blocked',
        hostClaudeDir,
      }),
      { migrated: false },
    );
  });

  it('ClaudeCodeHarnessAdapter migrates legacy transcript before spawn on resume with isolated CLAUDE_CONFIG_DIR', async () => {
    const root = createTempDir('a179-adapter-');
    const fakeHome = path.join(root, 'home');
    const isolatedDir = path.join(root, 'isolated-cfg');
    const cwd = path.join(root, 'repo');
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const sessionId = 'cc-resume-404';

    const legacyFile = path.join(fakeHome, '.claude', 'projects', encoded, `${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(legacyFile, '{"type":"user","text":"resume me"}\n', 'utf8');

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const mock = createMockClaudeFactory();
      const artifact = createDefaultBuiltInArtifact({ partnerId: 'lead', harness: 'claude-code', useDefaultAgent: true });
      let migratedBeforeSpawn = false;
      const wrappedAdapter = new ClaudeCodeHarnessAdapter({
        transportFactory: async (spec) => {
          const targetFile = path.join(isolatedDir, 'projects', encoded, `${sessionId}.jsonl`);
          migratedBeforeSpawn = fs.existsSync(targetFile);
          return mock.factory(spec);
        },
      });

      const handle = await wrappedAdapter.openSession({
        sessionId: 'mbot-a179-1',
        artifact,
        cwd,
        useDefaultAgent: true,
        resumeExternalSessionId: sessionId,
        extraEnv: { CLAUDE_CONFIG_DIR: isolatedDir },
      });
      cleanupQueue.push(() => handle.close());

      assert.equal(migratedBeforeSpawn, true);
      const targetFile = path.join(isolatedDir, 'projects', encoded, `${sessionId}.jsonl`);
      assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"type":"user","text":"resume me"}\n');
      assert.equal((mock.spawnSpecs[0]?.args ?? []).includes('--settings'), false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });
});
