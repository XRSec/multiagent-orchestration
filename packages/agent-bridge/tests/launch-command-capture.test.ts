/**
 * Purpose: Unit and integration tests for HarnessLaunchCommand capture, redaction, and Broker propagation.
 * Context: Verifies formatShellCommand, redactEnvForLaunch, Claude/AGY real spawnSpec+pid capture, and Broker round-trip.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` (`npm --prefix packages/agent-bridge run verify`).
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge modules.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  ManagedBrokerSession,
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  buildHarnessLaunchCommand,
  createDefaultBuiltInArtifact,
  formatShellCommand,
  redactEnvForLaunch,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type HarnessLaunchCommand,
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

function createFakeAcpEchoScript(scriptDir: string): string {
  const scriptPath = path.join(scriptDir, 'fake-agy-acp.mjs');
  const source = [
    '#!/usr/bin/env node',
    "import { createInterface } from 'node:readline';",
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    'const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\\n`);',
    "rl.on('line', (line) => {",
    '  const trimmed = line.trim();',
    '  if (!trimmed) return;',
    '  const msg = JSON.parse(trimmed);',
    "  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return; }",
    "  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-launch-1' } }); return; }",
    "  if (msg.method === 'session/set_model') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }",
    "  if (msg.method === 'session/set_config_option') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); }",
    '});',
  ].join('\n');
  fs.writeFileSync(scriptPath, source, { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

function createFakeClaudeScript(scriptDir: string): string {
  const scriptPath = path.join(scriptDir, 'fake-claude.mjs');
  const source = [
    '#!/usr/bin/env node',
    "import { createInterface } from 'node:readline';",
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', () => {});",
  ].join('\n');
  fs.writeFileSync(scriptPath, source, { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

describe('HarnessLaunchCommand formatting and env redaction', () => {
  it('formatShellCommand quotes empty strings, whitespace, quotes, newlines, and shell metacharacters deterministically', () => {
    const cmd = formatShellCommand('/Applications/My Tool/claude', [
      '-p',
      '--setting-sources',
      '',
      '--settings',
      '{"useG1Credits":false}',
      '--system-prompt',
      "You're an $AGENT;\nline2",
      'plain/path_v1.2:3',
    ]);
    assert.equal(
      cmd,
      `'/Applications/My Tool/claude' -p --setting-sources '' --settings '{"useG1Credits":false}' --system-prompt 'You'\\''re an $AGENT;\nline2' plain/path_v1.2:3`,
    );
  });

  it('redactEnvForLaunch never leaks secrets, passwords, tokens, or URL userinfo while preserving safe allowlist values', () => {
    const result = redactEnvForLaunch({
      ANTHROPIC_API_KEY: 'sk-ant-super-secret-value',
      ANTHROPIC_AUTH_TOKEN: 'Bearer secret-token-123',
      MY_CUSTOM_SECRET: 'top-secret',
      DB_PASSWORD: 'hunter2',
      SESSION_COOKIE: 'sid=xyz',
      AWS_CREDENTIAL: 'cred-abc',
      WEBHOOK_SIGNATURE: 'sig-123',
      PRIVATE_KEY_PEM: '-----BEGIN',
      HOME: '/Users/example',
      UNDEFINED_VAR: undefined,
      ANTHROPIC_BASE_URL: 'https://openrouter.ai/api/v1',
      OPENAI_BASE_URL: 'https://api.example.com/v1?api_key=leak123',
      HTTP_PROXY: ['http://', 'alice', ':', 'demoUserPass', '@127.0.0.1:7890'].join(''),
      HTTPS_PROXY: 'Bearer sk-should-reject-bearer-value',
      NO_PROXY: 'localhost,127.0.0.1',
      CLAUDE_CONFIG_DIR: '/tmp/claude-isolated',
      NODE_ENV: 'production',
    });

    const joined = result.join('\n');
    for (const leaked of [
      'sk-ant-super-secret-value',
      'secret-token-123',
      'top-secret',
      'hunter2',
      'sid=xyz',
      'cred-abc',
      'sig-123',
      '-----BEGIN',
      '/Users/example',
      'leak123',
      'alice:',
      'demoUserPass',
      'sk-should-reject-bearer-value',
    ]) {
      assert.equal(joined.includes(leaked), false, `Must not leak "${leaked}"`);
    }

    assert.deepEqual(result, [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL=https://openrouter.ai/api/v1',
      'AWS_CREDENTIAL',
      'CLAUDE_CONFIG_DIR=/tmp/claude-isolated',
      'DB_PASSWORD',
      'HOME',
      'HTTPS_PROXY',
      'HTTP_PROXY=http://127.0.0.1:7890',
      'MY_CUSTOM_SECRET',
      'NODE_ENV=production',
      'NO_PROXY=localhost,127.0.0.1',
      'OPENAI_BASE_URL',
      'PRIVATE_KEY_PEM',
      'SESSION_COOKIE',
      'WEBHOOK_SIGNATURE',
    ]);
  });
});

describe('Adapter launchCommand capture and Broker propagation', () => {
  it('ClaudeCodeHarnessAdapter captures real spawnSpec, pid, and redacted envKeys', async () => {
    const dir = createTempDir('t13-claude-launch-');
    const fakeScript = createFakeClaudeScript(dir);
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default-claude', harness: 'claude-code' });
    const adapter = new ClaudeCodeHarnessAdapter({ claudeCommand: fakeScript });

    const handle = await adapter.openSession({
      daemonSessionId: 'daemon-claude-1',
      artifact,
      cwd: dir,
      modelOverride: 'claude-sonnet-4-6',
      env: {
        ANTHROPIC_BASE_URL: 'https://relay.example.com/v1',
        ANTHROPIC_API_KEY: 'sk-ant-never-leak-this',
      },
      extraEnv: {
        CLAUDE_CONFIG_DIR: path.join(dir, 'claude-cfg'),
        CUSTOM_TOKEN: 'tok-never-leak',
      },
    });
    cleanupQueue.push(() => handle.close());

    const lc = handle.launchCommand;
    assert.ok(lc, 'Expected handle.launchCommand to be captured');
    assert.equal(lc.command, fakeScript);
    assert.equal(lc.cwd, dir);
    assert.equal(typeof lc.pid, 'number');
    assert.ok((lc.pid ?? 0) > 0);
    assert.ok(lc.args.includes('--model'));
    assert.ok(lc.args.includes('claude-sonnet-4-6'));
    assert.equal(lc.displayCommand, formatShellCommand(lc.command, lc.args));
    assert.ok(lc.capturedAt.length > 0);
    assert.deepEqual(lc.envKeys, [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_BASE_URL=https://relay.example.com/v1',
      `CLAUDE_CONFIG_DIR=${path.join(dir, 'claude-cfg')}`,
      'CUSTOM_TOKEN',
    ]);
    assert.equal(JSON.stringify(lc).includes('sk-ant-never-leak-this'), false);
    assert.equal(JSON.stringify(lc).includes('tok-never-leak'), false);
  });

  it('AgyHarnessAdapter captures real spawnSpec, pid, and redacted envKeys', async () => {
    const dir = createTempDir('t13-agy-launch-');
    const fakeScript = createFakeAcpEchoScript(dir);
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default-agy', harness: 'agy' });
    const adapter = new AgyHarnessAdapter({ agyCommand: fakeScript });

    const handle = await adapter.openSession({
      daemonSessionId: 'daemon-agy-1',
      artifact,
      cwd: dir,
      modelOverride: 'gemini-4-carbon-medium',
      appDataDir: 'antigravity',
      env: {
        HOME: path.join(dir, 'agy-home'),
        AGY_API_TOKEN: 'agy-secret-token',
        MBOT_WORKSPACE: dir,
      },
    });
    cleanupQueue.push(() => handle.close());

    const lc = handle.launchCommand;
    assert.ok(lc, 'Expected AGY handle.launchCommand to be captured');
    assert.equal(lc.command, fakeScript);
    assert.equal(lc.cwd, dir);
    assert.equal(typeof lc.pid, 'number');
    assert.ok((lc.pid ?? 0) > 0);
    assert.deepEqual(lc.args, [
      '--settings',
      '{"useG1Credits":false}',
      '--model',
      'gemini-4-carbon-medium',
      'acp',
      '--disable-telemetry',
      '--app-data-dir',
      'antigravity',
    ]);
    assert.equal(lc.displayCommand, formatShellCommand(lc.command, lc.args));
    assert.deepEqual(lc.envKeys, [
      'AGY_API_TOKEN',
      'AGY_CLI_AUTO_COMPACT_OVERRIDE',
      'AGY_CLI_DISABLE_AUTO_UPDATE',
      'HOME',
      `MBOT_WORKSPACE=${dir}`,
    ]);
    assert.equal(JSON.stringify(lc).includes('agy-secret-token'), false);
  });

  it('propagates launchCommand through ManagedBrokerSession -> BrokerSessionDescriptor -> BrokerSessionHandle over IPC', async () => {
    const dir = createTempDir('t13-broker-launch-');
    const stateDir = path.join(dir, 'broker-state');
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default-claude', harness: 'claude-code' });
    const mockTransportFactory: ClaudeStreamTransportFactory = async (): Promise<ClaudeStreamTransport> => ({
      pid: 42424,
      send: async () => {},
      onFrame: () => () => {},
      onClose: () => () => {},
      close: async () => {},
    });
    const claudeAdapter = new ClaudeCodeHarnessAdapter({
      claudeCommand: '/usr/local/bin/claude',
      transportFactory: mockTransportFactory,
    });

    const directHandle = await claudeAdapter.openSession({
      daemonSessionId: 'slot-check-1',
      artifact,
      cwd: dir,
      env: { ANTHROPIC_BASE_URL: 'https://api.test.local', SECRET_KEY: 'nope' },
    });
    const slot = new ManagedBrokerSession({ handle: directHandle, cwd: dir });
    try {
      assert.deepEqual(slot.getDescriptor().launchCommand, directHandle.launchCommand);
    } finally {
      await slot.close();
    }

    let server: SessionRunnerBrokerServer | undefined;
    let client: SessionRunnerBrokerClient | undefined;
    try {
      server = new SessionRunnerBrokerServer({
        stateDir,
        adapters: { 'claude-code': claudeAdapter },
      });
      const discovery = await server.start();
      client = await SessionRunnerBrokerClient.connect(discovery);

      const brokerHandle = await client.openSession({
        daemonSessionId: 'broker-launch-1',
        artifact,
        cwd: dir,
        modelOverride: 'claude-opus-4-6',
        env: {
          ANTHROPIC_BASE_URL: 'https://broker-relay.example.com',
          ANTHROPIC_AUTH_TOKEN: 'secret-bearer-token',
        },
      });

      const expected: HarnessLaunchCommand | undefined = brokerHandle.launchCommand;
      assert.ok(expected, 'BrokerSessionHandle.launchCommand should survive IPC open+attach');
      assert.equal(expected.command, '/usr/local/bin/claude');
      assert.equal(expected.pid, 42424);
      assert.equal(expected.cwd, dir);
      assert.ok(expected.args.includes('claude-opus-4-6'));
      assert.deepEqual(expected.envKeys, [
        'ANTHROPIC_AUTH_TOKEN',
        'ANTHROPIC_BASE_URL=https://broker-relay.example.com',
      ]);
      assert.equal(JSON.stringify(expected).includes('secret-bearer-token'), false);

      const listed = await client.listSessions();
      assert.equal(listed.length, 1);
      assert.deepEqual(listed[0]?.launchCommand, expected);

      const built = buildHarnessLaunchCommand({
        command: expected.command,
        args: expected.args,
        cwd: expected.cwd,
        pid: expected.pid,
        capturedAt: expected.capturedAt,
      });
      assert.equal(built.displayCommand, expected.displayCommand);
    } finally {
      await client?.closeClientOnly().catch(() => {});
      await server?.shutdown({ killSessions: true }).catch(() => {});
      terminateBrokerFromStateDir(stateDir);
    }
  });
});
