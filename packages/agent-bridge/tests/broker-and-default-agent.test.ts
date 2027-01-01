/**
 * Purpose: Integration and unit tests for detached SessionRunnerBroker, default-agent flags, and Keychain retry.
 * Context: Verifies AGY/Claude default-agent CLI args, -32000 auth backoff retry, and zero-loss broker reattach.
 * Exports/Usage: Executed via `node --test tests/*.test.ts` or `npm --prefix packages/agent-bridge run verify`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict) and @multiagent/agent-bridge modules.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AcpRpcError,
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  buildAgyAcpSpawnArgs,
  buildClaudeCodeSpawnArgs,
  createDefaultBuiltInArtifact,
  ensureSessionRunnerBroker,
  readBrokerDiscoveryRecord,
  type AcpTransport,
  type AcpTransportFactory,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type NormalizedTurnEvent,
  type SessionRunnerBrokerClient,
} from '../src/index.ts';
import { safeShutdownBrokerClients, terminateBrokerFromStateDir } from './helpers/broker-cleanup.ts';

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

function createFakeAcpScript(scriptDir: string, signalFile: string): string {
  const scriptPath = path.join(scriptDir, 'fake-agy.mjs');
  const source = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    `const SIGNAL_FILE = ${JSON.stringify(signalFile)};`,
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    'let pendingPromptId = null;',
    'const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\\n`);',
    "const sendUpdate = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ext-broker-1', update } });",
    'const waitForSignalThenEmitMiddle = () => {',
    '  const timer = setInterval(() => {',
    '    if (!fs.existsSync(SIGNAL_FILE)) return;',
    '    clearInterval(timer);',
    "    sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Thinking buffered' } });",
    "    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Middle buffered ' } });",
    '  }, 15);',
    '};',
    "rl.on('line', (line) => {",
    '  const trimmed = line.trim();',
    '  if (!trimmed) return;',
    '  const msg = JSON.parse(trimmed);',
    "  if (msg.id !== undefined && !msg.method) {",
    "    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Final live' } });",
    "    if (pendingPromptId !== null) { send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'end_turn' } }); pendingPromptId = null; }",
    '    return;',
    '  }',
    "  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return; }",
    "  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-broker-1' } }); return; }",
    "  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_model') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }",
    "  if (msg.method === 'session/prompt') {",
    '    pendingPromptId = msg.id;',
    "    sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Thinking initial' } });",
    "    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Initial ' } });",
    "    send({ jsonrpc: '2.0', id: 'srv-perm-1', method: 'session/request_permission', params: { toolCall: { title: 'run_shell' }, options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }] } });",
    '    waitForSignalThenEmitMiddle();',
    '    return;',
    '  }',
    "  if (msg.id !== undefined) { send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }); }",
    '});',
  ].join('\n');
  fs.writeFileSync(scriptPath, source, { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

describe('Default agent spawn args, built-in artifacts, and auth backoff', () => {
  it('buildAgyAcpSpawnArgs omits --agent for useDefaultAgent and places --model before acp and --app-data-dir after acp', () => {
    const args = buildAgyAcpSpawnArgs('default-agy', {
      model: 'gemini-4-carbon-medium',
      appDataDir: 'antigravity',
      useDefaultAgent: true,
    });
    assert.deepEqual(args, [
      '--settings',
      '{"useG1Credits":false}',
      '--model',
      'gemini-4-carbon-medium',
      'acp',
      '--disable-telemetry',
      '--app-data-dir',
      'antigravity',
    ]);
    assert.equal(args.includes('--agent'), false);
    assert.throws(() => buildAgyAcpSpawnArgs('default-agy', { useDefaultAgent: true, extraArgs: ['--model', 'bad'] }), /root agy flag/);
  });

  it('createDefaultBuiltInArtifact and Claude/AGY adapters honour daemonSessionId, modelOverride, useDefaultAgent, and appDataDir', async () => {
    const agyArtifact = createDefaultBuiltInArtifact({ partnerId: 'default-agy', harness: 'agy', harnessModel: 'gemini-4-carbon-medium' });
    assert.equal(agyArtifact.useDefaultAgent, true);
    let capturedAgyArgs: string[] = [];
    const agyTransportFactory: AcpTransportFactory = async (spec) => {
      capturedAgyArgs = spec.args;
      return {
        request: async <T>(method: string) => (method === 'session/new' ? { sessionId: 'ext-1' } : {}) as T,
        notify: async () => {},
        onNotification: () => () => {},
        onServerRequest: () => {},
        close: async () => {},
      } satisfies AcpTransport;
    };
    const agyAdapter = new AgyHarnessAdapter({ transportFactory: agyTransportFactory });
    const agyHandle = await agyAdapter.openSession({
      daemonSessionId: 'pinned-agy-id',
      artifact: agyArtifact,
      cwd: process.cwd(),
      modelOverride: 'gemini-4-hydrogen-high',
      appDataDir: 'antigravity',
    });
    assert.equal(agyHandle.sessionId, 'pinned-agy-id');
    assert.deepEqual(capturedAgyArgs, [
      '--settings', '{"useG1Credits":false}', '--model', 'gemini-4-hydrogen-high',
      'acp', '--disable-telemetry', '--app-data-dir', 'antigravity',
    ]);
    await agyHandle.close();

    const ccArtifact = createDefaultBuiltInArtifact({ partnerId: 'default-claude', harness: 'claude-code' });
    let capturedCcArgs: string[] = [];
    const ccTransportFactory: ClaudeStreamTransportFactory = async (spec) => {
      capturedCcArgs = spec.args;
      return {
        send: async () => {},
        onFrame: () => () => {},
        onClose: () => () => {},
        close: async () => {},
      } satisfies ClaudeStreamTransport;
    };
    const ccAdapter = new ClaudeCodeHarnessAdapter({ transportFactory: ccTransportFactory });
    const ccHandle = await ccAdapter.openSession({
      daemonSessionId: 'pinned-cc-id',
      artifact: ccArtifact,
      cwd: process.cwd(),
      modelOverride: 'claude-sonnet-4-5',
    });
    assert.equal(ccHandle.sessionId, 'pinned-cc-id');
    assert.equal(capturedCcArgs.includes('--system-prompt'), false);
    assert.equal(capturedCcArgs.includes('--tools'), false);
    assert.equal(capturedCcArgs[capturedCcArgs.indexOf('--model') + 1], 'claude-sonnet-4-5');
    assert.equal(agyArtifact.partnerId, 'default');
    assert.equal(ccArtifact.partnerId, 'default');
    assert.equal(buildClaudeCodeSpawnArgs({ useDefaultAgent: true, model: 'opus' }).includes('--system-prompt'), false);
    assert.equal(buildClaudeCodeSpawnArgs({ useDefaultAgent: true, systemPrompt: '   ', model: 'opus' }).includes('--system-prompt'), false);
    const mainWithPromptArgs = buildClaudeCodeSpawnArgs({
      useDefaultAgent: true,
      sessionMode: 'main-agent',
      systemPrompt: 'Custom default SOUL prompt',
      model: 'opus',
    });
    assert.equal(mainWithPromptArgs[mainWithPromptArgs.indexOf('--system-prompt') + 1], 'Custom default SOUL prompt');
    await ccHandle.close();
  });

  it('AgyHarnessAdapter retries -32000 Authentication required with short backoff and succeeds on 3rd attempt', async () => {
    const artifact = createDefaultBuiltInArtifact({ partnerId: 'default-agy', harness: 'agy' });
    let resumeAttempts = 0;
    let loadCalls = 0;
    const transportFactory: AcpTransportFactory = async () => ({
      request: async <T>(method: string) => {
        if (method === 'session/resume') {
          resumeAttempts += 1;
          if (resumeAttempts < 3) {
            throw new AcpRpcError(-32000, 'Authentication required');
          }
          return { sessionId: 'ext-auth-ok' } as T;
        }
        if (method === 'session/load') loadCalls += 1;
        return {} as T;
      },
      notify: async () => {},
      onNotification: () => () => {},
      onServerRequest: () => {},
      close: async () => {},
    });

    const adapter = new AgyHarnessAdapter({
      transportFactory,
      authRetryDelaysMs: [1, 1, 1, 1],
    });
    const handle = await adapter.openSession({
      daemonSessionId: 'auth-retry-session',
      resumeExternalSessionId: 'ext-auth-ok',
      artifact,
      cwd: process.cwd(),
    });
    assert.equal(resumeAttempts, 3);
    assert.equal(loadCalls, 0);
    assert.equal(handle.externalSessionId, 'ext-auth-ok');
    await handle.close();

    // Verify -32601 still falls back immediately to session/load without auth retry.
    let methodNotFoundAttempts = 0;
    let loadAuthAttempts = 0;
    const fallbackAdapter = new AgyHarnessAdapter({
      authRetryDelaysMs: [1, 1, 1, 1],
      transportFactory: async () => ({
        request: async <T>(method: string) => {
          if (method === 'session/resume') {
            methodNotFoundAttempts += 1;
            throw new AcpRpcError(-32601, 'Method not found');
          }
          if (method === 'session/load') {
            loadAuthAttempts += 1;
            if (loadAuthAttempts < 2) throw new Error('Authentication required');
            return { sessionId: 'ext-loaded' } as T;
          }
          return {} as T;
        },
        notify: async () => {},
        onNotification: () => () => {},
        onServerRequest: () => {},
        close: async () => {},
      }),
    });
    const fallbackHandle = await fallbackAdapter.openSession({
      resumeExternalSessionId: 'ext-loaded',
      artifact,
      cwd: process.cwd(),
    });
    assert.equal(methodNotFoundAttempts, 1);
    assert.equal(loadAuthAttempts, 2);
    await fallbackHandle.close();
  });
});

describe('Detached SessionRunnerBroker zero-loss reattach', () => {
  it('survives client disconnect mid-turn, buffers middle chunks, replays afterSeq, and resolves pending permission', async () => {
    const rootDir = createTempDir('mb-broker-');
    const stateDir = path.join(rootDir, 'state');
    const signalFile = path.join(rootDir, 'emit-middle.flag');
    const fakeAgyPath = createFakeAcpScript(rootDir, signalFile);
    const artifact = createDefaultBuiltInArtifact({
      partnerId: 'default-agy',
      harness: 'agy',
      harnessModel: 'gemini-4-carbon-medium',
    });

    let client1: SessionRunnerBrokerClient | undefined;
    let client2: SessionRunnerBrokerClient | undefined;
    try {
      client1 = await ensureSessionRunnerBroker({
        stateDir,
        env: { MBOT_AGY_COMMAND: fakeAgyPath },
        connectTimeoutMs: 5_000,
      });
      const discovery1 = readBrokerDiscoveryRecord(stateDir);
      assert.ok(discovery1 && discovery1.pid > 0);

      const handle1 = await client1.openSession({
        daemonSessionId: 'daemon-hot-1',
        artifact,
        cwd: rootDir,
        permissionPolicy: 'ask',
      });
      const seenClient1: NormalizedTurnEvent[] = [];
      const unsub1 = handle1.subscribe((ev) => seenClient1.push(ev));

      const promptPromise = handle1.sendPrompt({ turnId: 'turn-hot-1', text: 'Run streaming task' });
      promptPromise.catch(() => {});

      // Wait until client1 observes initial thinking/text and permission_requested.
      const deadline1 = Date.now() + 4_000;
      while (Date.now() < deadline1) {
        if (seenClient1.some((e) => e.kind === 'permission_requested')) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(seenClient1.some((e) => e.kind === 'thinking_delta'), true);
      assert.equal(seenClient1.some((e) => e.kind === 'text_delta'), true);
      const permEv = seenClient1.find((e) => e.kind === 'permission_requested');
      assert.ok(permEv && permEv.kind === 'permission_requested');
      const lastSeqBeforeDisconnect = seenClient1[seenClient1.length - 1]!.seq;
      unsub1();

      // Simulate daemon-server hot restart: disconnect client1 WITHOUT killing broker/sessions.
      await client1.closeClientOnly();

      // Trigger fake agy process to emit middle chunks while zero clients are connected.
      fs.writeFileSync(signalFile, 'emit-now', 'utf8');
      await new Promise((r) => setTimeout(r, 120));

      // Client #2 connects to the SAME live broker.json (spawnDetached: false proves original survived).
      client2 = await ensureSessionRunnerBroker({ stateDir, spawnDetached: false });
      const ping2 = await client2.ping();
      assert.equal(ping2.pid, discovery1.pid);

      const listed = await client2.listSessions();
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.daemonSessionId, 'daemon-hot-1');
      assert.equal(listed[0]?.state, 'running');
      assert.equal(listed[0]?.pendingPermissions.length, 1);

      const attached = await client2.attachSession('daemon-hot-1', { afterSeq: lastSeqBeforeDisconnect });
      assert.equal(attached.currentTurnEvents.length >= 4, true);

      const seenClient2: NormalizedTurnEvent[] = [];
      const unsub2 = attached.handle.subscribe((ev) => seenClient2.push(ev), { afterSeq: lastSeqBeforeDisconnect });

      // Wait for buffered middle chunks if still flushing, then verify isReplay: true on missed chunks.
      const deadlineReplay = Date.now() + 3_000;
      while (Date.now() < deadlineReplay) {
        const hasMiddleText = seenClient2.some((e) => e.kind === 'text_delta' && e.delta.includes('Middle buffered'));
        if (hasMiddleText) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const middleThought = seenClient2.find((e) => e.kind === 'thinking_delta' && e.delta === 'Thinking buffered');
      const middleText = seenClient2.find((e) => e.kind === 'text_delta' && e.delta === 'Middle buffered ');
      assert.ok(middleThought && middleThought.isReplay === true);
      assert.ok(middleText && middleText.isReplay === true);

      // Resolve the pending permission from client #2 and wait for live completion.
      await attached.handle.respondPermission({ requestId: permEv.requestId, optionId: 'allow_once' });
      const deadlineDone = Date.now() + 3_000;
      while (Date.now() < deadlineDone) {
        if (seenClient2.some((e) => e.kind === 'turn_completed')) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      unsub2();

      const finalLive = seenClient2.find((e) => e.kind === 'text_delta' && e.delta === 'Final live');
      const completed = seenClient2.find((e) => e.kind === 'turn_completed');
      assert.ok(finalLive);
      assert.equal(finalLive.isReplay, undefined);
      assert.ok(completed && completed.kind === 'turn_completed');
      assert.equal(completed.stopReason, 'end_turn');

      await client2.shutdownBroker({ killSessions: true });
      assert.equal(readBrokerDiscoveryRecord(stateDir), undefined);
    } finally {
      await safeShutdownBrokerClients([client2, client1]);
      terminateBrokerFromStateDir(stateDir);
    }
  });
});
