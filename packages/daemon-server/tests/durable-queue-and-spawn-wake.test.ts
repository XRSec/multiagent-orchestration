/**
 * Purpose: End-to-end tests for Track T20 durable SQLite write-through queue, hot-restart recovery, and Spawn-and-Wake.
 * Context: Verifies pending_queue_items persistence, dispatching double-send guard, idle/running/unopened recovery, notifyOnComplete CAS wake, and re-entrant wait_harness.
 * Exports/Usage: Executed via `node --test tests/durable-queue-and-spawn-wake.test.ts` or `npm --prefix packages/daemon-server test`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/index.ts, and ./helpers/broker-cleanup.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  SessionRunnerBrokerClient,
  SessionRunnerBrokerServer,
  readBrokerDiscoveryRecord,
} from '@multiagent/agent-bridge';
import type {
  HarnessAdapter,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  QueuedPartnerMessage,
} from '@multiagent/agent-bridge/contracts';
import {
  MbotDaemonService,
  buildScopeKey,
  createMbotDaemon,
  type ConversationQueueItem,
  type DaemonStreamEnvelope,
  type ManagedHarnessRunRecord,
} from '../src/index.ts';
import { executeMbotMcpTool } from '../src/http/mbot-mcp-tools.ts';
import { PendingQueueStore } from '../src/db/pending-queue-store.ts';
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

function setupPartnerWorkspace(root: string): { stateDir: string; dbPath: string; partnersRootDir: string } {
  const stateDir = path.join(root, '.mbot');
  const dbPath = path.join(stateDir, 'daemon.sqlite');
  const partnersRootDir = path.join(root, 'partners');
  const partnerDir = path.join(partnersRootDir, 'worker-alpha');
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: 'worker-alpha',
      name: 'Worker Alpha',
      description: 'T20 test worker',
      modelTier: 'flash',
      nativeTools: ['read_file', 'write_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'Execute tasks reliably.\n');
  return { stateDir, dbPath, partnersRootDir };
}

function createFakeAcpChildScript(dir: string, promptsLogPath: string): string {
  const scriptPath = path.join(dir, 'fake-acp-t20.mjs');
  const lines = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { createInterface } from 'node:readline';",
    `const LOG_PATH = ${JSON.stringify(promptsLogPath)};`,
    `const ROOT_DIR = ${JSON.stringify(dir)};`,
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\\n`);',
    "const sendUpdate = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ext-t20', update } });",
    'function finishPrompt(id, promptText) {',
    "  sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: `ACK:${promptText}` } });",
    "  send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });",
    '}',
    "rl.on('line', (line) => {",
    '  const trimmed = line.trim();',
    '  if (!trimmed) return;',
    '  const msg = JSON.parse(trimmed);',
    "  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return; }",
    "  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-t20' } }); return; }",
    "  if (msg.method === 'session/set_model' || msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }",
    "  if (msg.method === 'session/prompt') {",
    "    const promptText = msg.params?.prompt?.map((p) => p.text ?? '').join('') ?? '';",
    '    fs.appendFileSync(LOG_PATH, `${JSON.stringify({ promptText, ts: Date.now() })}\\n`);',
    '    const match = /\\[HOLD:([^\\]]+)\\]/.exec(promptText);',
    '    if (!match) { finishPrompt(msg.id, promptText); return; }',
    '    const flagFile = path.join(ROOT_DIR, `release-${match[1]}.flag`);',
    '    const timer = setInterval(() => {',
    '      if (!fs.existsSync(flagFile)) return;',
    '      clearInterval(timer);',
    '      finishPrompt(msg.id, promptText);',
    '    }, 15);',
    '  }',
    '});',
  ];
  fs.writeFileSync(scriptPath, lines.join('\n'), { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

function readPromptsLog(logPath: string): string[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { promptText: string }).promptText);
}

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for condition: ${label}`);
}

interface InProcessControl {
  readonly promptHistory: string[];
  finishCurrent(replyText?: string, toolCalls?: Array<{ toolCallId: string; toolName: string; filePath: string }>): void;
}

function createInProcessAdapter(controls: InProcessControl[], holdAll = false): HarnessAdapter {
  let sessionIdx = 0;
  return {
    id: 'claude-code',
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      sessionIdx += 1;
      const sessionId = request.daemonSessionId ?? `inproc-${sessionIdx}`;
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      let activeTurnId: string | undefined;
      let pendingResolve: ((r: { turnId: string }) => void) | undefined;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      const promptHistory: string[] = [];

      const emit = (partial: Record<string, unknown>) => {
        seq += 1;
        const ev = {
          ...partial,
          seq,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const l of listeners) l(ev);
      };

      const finish = (replyText = 'done', toolCalls: Array<{ toolCallId: string; toolName: string; filePath: string }> = []) => {
        const turnId = activeTurnId ?? 'turn-1';
        for (const tc of toolCalls) {
          emit({
            kind: 'tool_call',
            call: {
              toolCallId: tc.toolCallId,
              canonicalName: tc.toolName,
              kind: 'execute',
              toolName: tc.toolName,
              arguments: { file_path: tc.filePath },
              status: 'completed',
            },
          });
        }
        emit({ kind: 'text_delta', turnId, delta: replyText });
        state = 'idle';
        activeTurnId = undefined;
        emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 42 } });
        pendingResolve?.({ turnId });
        pendingResolve = undefined;
      };

      controls.push({ promptHistory, finishCurrent: finish });

      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness: 'claude-code',
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness: 'claude-code',
          cwd: request.cwd,
          state,
          ...(activeTurnId ? { activeTurnId } : {}),
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          const turnId = input.turnId ?? `turn-${seq + 1}`;
          promptHistory.push(input.text);
          state = 'running';
          activeTurnId = turnId;
          emit({ kind: 'turn_started', turnId, promptText: input.text });
          if (!holdAll && !input.text.includes('[HOLD]')) {
            finish(`ACK:${input.text}`);
          }
          return { turnId };
        },
        async steer() {
          return { outcome: 'fallback_queued' as const, reason: 'STEER_UNSUPPORTED' as const };
        },
        async updateSessionConfig() {},
        async respondPermission() {},
        async abort() {
          state = 'idle';
          activeTurnId = undefined;
        },
        async close() {
          state = 'closed';
          listeners.clear();
        },
        subscribe(listener, opts) {
          const afterSeq = opts?.afterSeq ?? 0;
          if (afterSeq < 0) {
            // noop
          }
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

describe('Track T20: Durable Pending Queue, Recovery, and Spawn-and-Wake', () => {
  it('(1) persists queued items to SQLite on enqueue/edit/reorder/cancel and survives restart', async () => {
    const root = createTempDir('t20-persist-');
    const { stateDir, dbPath, partnersRootDir } = setupPartnerWorkspace(root);
    const controls: InProcessControl[] = [];

    const service1 = new MbotDaemonService({
      dbPath,
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': createInProcessAdapter(controls, true) },
      autoStartScheduler: false,
    });
    cleanups.push(() => service1.close({ killSessions: true }));

    const conv = await service1.createConversation({
      id: 'conv_persist',
      kind: 'dm',
      title: 'Persist Queue',
      cwd: root,
      members: [{ partnerId: 'worker-alpha', role: 'lead', harness: 'claude-code' }],
    });
    const scopeKey = buildScopeKey(conv.id, null, 'worker-alpha');

    // Turn 1 starts and stays busy
    await service1.postMessage({ conversationId: conv.id, content: 'First active turn' });
    await waitForCondition(() => controls[0]?.promptHistory.length === 1, 'turn 1 started');

    // Enqueue 3 items
    const q1 = await service1.postMessage({ conversationId: conv.id, content: 'Queued A' });
    const q2 = await service1.postMessage({ conversationId: conv.id, content: 'Queued B' });
    const q3 = await service1.postMessage({ conversationId: conv.id, content: 'Queued C' });
    const idA = q1.dispatches[0]!.receipt!.queuedMessageId!;
    const idB = q2.dispatches[0]!.receipt!.queuedMessageId!;
    const idC = q3.dispatches[0]!.receipt!.queuedMessageId!;

    assert.deepEqual(
      service1.pendingQueueStore.listScope(scopeKey).map((r) => [r.messageId, r.text.split('\n')[0], r.state, r.position]),
      [
        [idA, 'Queued A', 'queued', 0],
        [idB, 'Queued B', 'queued', 1],
        [idC, 'Queued C', 'queued', 2],
      ],
    );

    // Edit B -> B2, move C -> index 0, cancel A
    service1.updateConversationQueueItem(conv.id, idB, { recipientId: 'worker-alpha', text: 'Queued B2' });
    service1.moveConversationQueueItem(conv.id, idC, { recipientId: 'worker-alpha', newIndex: 0 });
    service1.cancelConversationQueueItem(conv.id, idA, { recipientId: 'worker-alpha' });

    assert.deepEqual(
      service1.pendingQueueStore.listScope(scopeKey).map((r) => [r.messageId, r.text.split('\n')[0], r.position]),
      [
        [idC, 'Queued C', 0],
        [idB, 'Queued B2', 1],
      ],
    );

    await service1.close({ killSessions: true });

    // Reopen fresh store + daemon against same SQLite DB
    const controls2: InProcessControl[] = [];
    const service2 = new MbotDaemonService({
      dbPath,
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': createInProcessAdapter(controls2, false) },
      autoStartScheduler: false,
    });
    cleanups.push(() => service2.close({ killSessions: true }));

    assert.deepEqual(
      service2.pendingQueueStore.listScope(scopeKey).map((r) => [r.messageId, r.text.split('\n')[0]]),
      [
        [idC, 'Queued C'],
        [idB, 'Queued B2'],
      ],
    );

    // Recovery on unopened session opens it and drains C then B2 in exact order
    await service2.reconcileBrokerSessions();
    await waitForCondition(() => (controls2[0]?.promptHistory.length ?? 0) === 2, 'recovered queue drained C and B2');
    assert.equal(controls2[0]?.promptHistory[0]?.startsWith('Queued C'), true);
    assert.equal(controls2[0]?.promptHistory[0]?.includes('Queue note: 1 more message(s) waiting in FIFO queue.'), true);
    assert.equal(controls2[0]?.promptHistory[1]?.startsWith('Queued B2'), true);
    await waitForCondition(() => service2.pendingQueueStore.listScope(scopeKey).length === 0, 'queue cleared in SQLite');
  });

  it('(2a) keeps hydrated queue waiting behind running Broker session after restart and drains on turn_completed', async () => {
    const root = createTempDir('t20-broker-running-');
    const { stateDir, dbPath, partnersRootDir } = setupPartnerWorkspace(root);
    brokerStateDirs.push(stateDir);
    const promptsLog = path.join(root, 'prompts.jsonl');
    const fakeAgyPath = createFakeAcpChildScript(root, promptsLog);

    const daemon1 = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'auto', brokerEnv: { MBOT_AGY_COMMAND: fakeAgyPath },
      permissionPolicy: 'auto-allow', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    cleanups.push(() => daemon1.stop({ killSessions: true }).catch(() => {}));

    const addr1 = await daemon1.start();
    await fetch(`${addr1.baseUrl}/api/conversations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'conv_run', kind: 'dm', title: 'Broker Running', cwd: root, members: [{ partnerId: 'worker-alpha', role: 'lead' }] }),
    });

    await fetch(`${addr1.baseUrl}/api/conversations/conv_run/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Task 1 [HOLD:t1]' }),
    });
    await waitForCondition(() => readPromptsLog(promptsLog).length === 1, 'turn 1 reached broker');

    await fetch(`${addr1.baseUrl}/api/conversations/conv_run/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Queued after restart 1' }),
    });
    await fetch(`${addr1.baseUrl}/api/conversations/conv_run/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Queued after restart 2' }),
    });

    // Hot stop daemon1 without killing broker
    await daemon1.stop();

    const daemon2 = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'auto', permissionPolicy: 'auto-allow', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    cleanups.push(() => daemon2.stop({ killSessions: true }).catch(() => {}));

    const queueEvents: ConversationQueueItem[][] = [];
    daemon2.service.subscribeStream((env) => {
      if (env.payload.type === 'queue_updated') queueEvents.push(env.payload.items);
    });

    const addr2 = await daemon2.start();
    assert.ok(addr2.port > 0);

    // Must hydrate and emit queue_updated WITHOUT draining while Turn 1 is still running
    assert.equal(queueEvents.some((items) => items.length === 2 && items[0]?.text === 'Queued after restart 1'), true);
    assert.equal(daemon2.service.listConversationQueue('conv_run').length, 2);
    assert.equal(readPromptsLog(promptsLog).length, 1);

    // Finish Turn 1 -> Q1 and Q2 automatically drain sequentially
    fs.writeFileSync(path.join(root, 'release-t1.flag'), '1');
    await waitForCondition(() => readPromptsLog(promptsLog).length === 3, 'Q1 and Q2 drained after turn 1');

    const prompts = readPromptsLog(promptsLog);
    assert.equal(prompts[1]?.startsWith('Queued after restart 1'), true);
    assert.equal(prompts[2]?.startsWith('Queued after restart 2'), true);
    await waitForCondition(
      () => daemon2.service.pendingQueueStore.listAll().length === 0,
      'SQLite queue empty after drain',
    );
  });

  it('(2b) auto-drains hydrated queue immediately when Broker session finished during restart downtime', async () => {
    const root = createTempDir('t20-broker-idle-');
    const { stateDir, dbPath, partnersRootDir } = setupPartnerWorkspace(root);
    brokerStateDirs.push(stateDir);
    const promptsLog = path.join(root, 'prompts.jsonl');
    const fakeAgyPath = createFakeAcpChildScript(root, promptsLog);

    const daemon1 = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'auto', brokerEnv: { MBOT_AGY_COMMAND: fakeAgyPath },
      permissionPolicy: 'auto-allow', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    cleanups.push(() => daemon1.stop({ killSessions: true }).catch(() => {}));

    const addr1 = await daemon1.start();
    await fetch(`${addr1.baseUrl}/api/conversations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'conv_idle', kind: 'dm', title: 'Broker Idle', cwd: root, members: [{ partnerId: 'worker-alpha', role: 'lead' }] }),
    });
    await fetch(`${addr1.baseUrl}/api/conversations/conv_idle/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Task 1 [HOLD:idle1]' }),
    });
    await waitForCondition(() => readPromptsLog(promptsLog).length === 1, 'turn 1 started');
    await fetch(`${addr1.baseUrl}/api/conversations/conv_idle/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Auto drain after downtime' }),
    });

    await daemon1.stop();

    // Complete Turn 1 while zero daemon processes are running -> Broker session becomes idle
    fs.writeFileSync(path.join(root, 'release-idle1.flag'), '1');
    await new Promise((r) => setTimeout(r, 120));

    const daemon2 = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'auto', permissionPolicy: 'auto-allow', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    cleanups.push(() => daemon2.stop({ killSessions: true }).catch(() => {}));

    const sseSeen: DaemonStreamEnvelope[] = [];
    daemon2.service.subscribeStream((env) => sseSeen.push(env));

    await daemon2.start();
    await waitForCondition(() => readPromptsLog(promptsLog).length === 2, 'auto-drained on idle recovery');

    assert.equal(readPromptsLog(promptsLog)[1]?.startsWith('Auto drain after downtime'), true);
    assert.equal(sseSeen.some((e) => e.payload.type === 'queue_updated'), true);
    await waitForCondition(() => daemon2.service.pendingQueueStore.listAll().length === 0, 'queue cleared');
  });

  it('(3) dispatching guard avoids double-send when session is running and re-queues unsent item at head when idle', async () => {
    // Part A: reconciled session IS running -> delete dispatching item without double-send
    const rootA = createTempDir('t20-dispatch-run-');
    const setupA = setupPartnerWorkspace(rootA);
    brokerStateDirs.push(setupA.stateDir);
    const promptsLogA = path.join(rootA, 'prompts.jsonl');
    const fakeAgyA = createFakeAcpChildScript(rootA, promptsLogA);

    const daemon1 = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: setupA.dbPath, stateDir: setupA.stateDir,
      workspaceRoot: rootA, partnersRootDir: setupA.partnersRootDir,
      brokerMode: 'auto', brokerEnv: { MBOT_AGY_COMMAND: fakeAgyA },
      permissionPolicy: 'auto-allow', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    cleanups.push(() => daemon1.stop({ killSessions: true }).catch(() => {}));

    const addr1 = await daemon1.start();
    await fetch(`${addr1.baseUrl}/api/conversations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'conv_disp_run', kind: 'dm', title: 'Dispatch Guard Running', cwd: rootA, members: [{ partnerId: 'worker-alpha', role: 'lead' }] }),
    });
    await fetch(`${addr1.baseUrl}/api/conversations/conv_disp_run/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Already dispatched [HOLD:disp]' }),
    });
    await waitForCondition(() => readPromptsLog(promptsLogA).length === 1, 'dispatched turn reached broker');
    await daemon1.stop();

    // Simulate crash window where M1 remained state='dispatching' and M2 is state='queued'
    const scopeKeyA = buildScopeKey('conv_disp_run', null, 'worker-alpha');
    const rawStoreA = new PendingQueueStore(new (await import('node:sqlite')).DatabaseSync(setupA.dbPath));
    const msg1: QueuedPartnerMessage = {
      messageId: 'm-disp-1', senderId: 'user', recipientId: scopeKeyA,
      text: 'Already dispatched [HOLD:disp]', deliveryMode: 'queue',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const msg2: QueuedPartnerMessage = {
      messageId: 'm-queued-2', senderId: 'user', recipientId: scopeKeyA,
      text: 'Follow up queued 2', deliveryMode: 'queue',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    rawStoreA.replaceScopeQueue(scopeKeyA, [msg2]);
    rawStoreA.markDispatching(scopeKeyA, msg1);

    const daemon2 = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: setupA.dbPath, stateDir: setupA.stateDir,
      workspaceRoot: rootA, partnersRootDir: setupA.partnersRootDir,
      brokerMode: 'auto', permissionPolicy: 'auto-allow', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    cleanups.push(() => daemon2.stop({ killSessions: true }).catch(() => {}));
    await daemon2.start();

    // M1 must be deleted (not in queue, not re-sent), M2 stays queued until Turn 1 finishes
    assert.deepEqual(
      daemon2.service.pendingQueueStore.listScope(scopeKeyA).map((r) => [r.messageId, r.state]),
      [['m-queued-2', 'queued']],
    );
    assert.equal(readPromptsLog(promptsLogA).length, 1);

    fs.writeFileSync(path.join(rootA, 'release-disp.flag'), '1');
    await waitForCondition(() => readPromptsLog(promptsLogA).length === 2, 'M2 executed after M1 settled');
    assert.equal(readPromptsLog(promptsLogA)[1], 'Follow up queued 2');
    assert.equal(readPromptsLog(promptsLogA).filter((p) => p.includes('Already dispatched')).length, 1);

    // Part B: session NOT running -> unsent dispatching item re-queued at head ahead of M2
    const rootB = createTempDir('t20-dispatch-idle-');
    const setupB = setupPartnerWorkspace(rootB);
    const controlsB: InProcessControl[] = [];
    const serviceB1 = new MbotDaemonService({
      dbPath: setupB.dbPath, stateDir: setupB.stateDir, workspaceRoot: rootB, partnersRootDir: setupB.partnersRootDir,
      brokerMode: 'in-process', adapters: { 'claude-code': createInProcessAdapter(controlsB, false) }, autoStartScheduler: false,
    });
    cleanups.push(() => serviceB1.close({ killSessions: true }));
    await serviceB1.createConversation({
      id: 'conv_disp_idle', kind: 'dm', title: 'Dispatch Requeue', cwd: rootB,
      members: [{ partnerId: 'worker-alpha', role: 'lead', harness: 'claude-code' }],
    });
    const scopeKeyB = buildScopeKey('conv_disp_idle', null, 'worker-alpha');
    serviceB1.pendingQueueStore.replaceScopeQueue(scopeKeyB, [{
      messageId: 'm-q-2', senderId: 'user', recipientId: scopeKeyB, text: 'Second item',
      deliveryMode: 'queue', createdAt: '2026-01-01T00:00:02.000Z', updatedAt: '2026-01-01T00:00:02.000Z',
    }]);
    serviceB1.pendingQueueStore.markDispatching(scopeKeyB, {
      messageId: 'm-d-1', senderId: 'user', recipientId: scopeKeyB, text: 'Unsent head item',
      deliveryMode: 'queue', createdAt: '2026-01-01T00:00:01.000Z', updatedAt: '2026-01-01T00:00:01.000Z',
    });
    await serviceB1.close({ killSessions: true });

    const controlsB2: InProcessControl[] = [];
    const serviceB2 = new MbotDaemonService({
      dbPath: setupB.dbPath, stateDir: setupB.stateDir, workspaceRoot: rootB, partnersRootDir: setupB.partnersRootDir,
      brokerMode: 'in-process', adapters: { 'claude-code': createInProcessAdapter(controlsB2, false) }, autoStartScheduler: false,
    });
    cleanups.push(() => serviceB2.close({ killSessions: true }));
    await serviceB2.reconcileBrokerSessions();
    await waitForCondition(() => (controlsB2[0]?.promptHistory.length ?? 0) === 2, 're-queued head and second item drained');
    assert.deepEqual(controlsB2[0]?.promptHistory, [
      'Unsent head item\n\n(Queue note: 1 more message(s) waiting in FIFO queue.)',
      'Second item',
    ]);
  });

  it('(4) Spawn-and-Wake notifies parent ONCE on completion and across restart sweep via CAS', async () => {
    const root = createTempDir('t20-spawn-wake-');
    const { stateDir, dbPath, partnersRootDir } = setupPartnerWorkspace(root);
    const parentControls: InProcessControl[] = [];
    const childControls: InProcessControl[] = [];
    let spawnCount = 0;

    const routedAdapter: HarnessAdapter = {
      id: 'claude-code',
      async openSession(req: OpenPartnerSessionRequest) {
        if (req.sessionRole === 'subagent') {
          spawnCount += 1;
          return createInProcessAdapter(childControls, true).openSession(req);
        }
        return createInProcessAdapter(parentControls, false).openSession(req);
      },
    };

    const service1 = new MbotDaemonService({
      dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': routedAdapter },
      brokerClient: {
        openSession: (req: OpenPartnerSessionRequest) => routedAdapter.openSession(req),
        listSessions: async () => [],
        attachSession: async () => { throw new Error('not needed'); },
        ping: async () => ({ ok: true }),
        closeClientOnly: async () => {},
        shutdownBroker: async () => {},
        request: async () => ({}),
      } as unknown as import('@multiagent/agent-bridge').SessionRunnerBrokerClient,
      autoStartScheduler: false,
    });
    cleanups.push(() => service1.close({ killSessions: true }));

    await service1.createConversation({
      id: 'conv_wake', kind: 'dm', title: 'Spawn Wake', cwd: root,
      members: [{ partnerId: 'worker-alpha', role: 'lead', harness: 'claude-code' }],
    });

    // Verify mbot_spawn_harness MCP tool forwards notifyOnComplete
    const mcpRes = await executeMbotMcpTool(
      service1,
      'mbot_spawn_harness',
      {
        parentConversationId: 'conv_wake',
        prompt: 'Child via MCP',
        role: 'reviewer',
        title: 'MCP Child',
        notifyOnComplete: true,
      },
      { kind: 'mcp', callerId: 'mcp-test' },
    );
    const mcpRun = (mcpRes.data as { run: ManagedHarnessRunRecord }).run;
    assert.equal(mcpRun.notifyOnComplete, true);
    assert.equal(spawnCount, 1);

    // Complete child run with a touched file
    childControls[0]!.finishCurrent('Child completed output OK', [
      { toolCallId: 'tc_w1', toolName: 'write_file', filePath: 'src/foo.ts' },
    ]);
    await service1.harnessCompletionWake.whenIdle();

    await waitForCondition(() => (parentControls[0]?.promptHistory.length ?? 0) === 1, 'parent woken once');
    const wakePrompt = parentControls[0]!.promptHistory[0]!;
    assert.match(wakePrompt, new RegExp(`<managed_harness_completed runId="${mcpRun.runId}" role="reviewer" status="completed" durationMs="\\d+">`));
    assert.match(wakePrompt, /Title: MCP Child/);
    assert.match(wakePrompt, /Touched files \(1\): src\/foo\.ts/);
    assert.match(wakePrompt, /Child completed output OK/);
    assert.match(wakePrompt, new RegExp(`tools\\.read_harness\\(\\{ runId: "${mcpRun.runId}" \\}\\)`));

    // CAS guarantees zero duplicate wakeups
    const updatedRun = service1.managedHarnessStore.getRun(mcpRun.runId)!;
    assert.ok(updatedRun.completionNotifiedAt);
    assert.equal(service1.managedHarnessStore.claimCompletionNotification(mcpRun.runId), false);
    assert.equal(await service1.harnessCompletionWake.sweepPendingNotifications(), 0);
    assert.equal(parentControls[0]!.promptHistory.length, 1);

    // Simulate terminal run whose completion notification was missed before restart
    const missedRun: ManagedHarnessRunRecord = {
      ...updatedRun,
      runId: 'run-missed-restart',
      title: 'Missed Across Restart',
      finalOutput: 'Finished during downtime',
      completionNotifiedAt: null,
    };
    service1.managedHarnessStore.upsertRun(missedRun);
    await service1.close({ killSessions: true });

    const parentControls2: InProcessControl[] = [];
    const service2 = new MbotDaemonService({
      dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'in-process',
      adapters: { 'claude-code': createInProcessAdapter(parentControls2, false) },
      autoStartScheduler: false,
    });
    cleanups.push(() => service2.close({ killSessions: true }));

    await service2.reconcileBrokerSessions();
    await service2.harnessCompletionWake.whenIdle();
    await waitForCondition(() => (parentControls2[0]?.promptHistory.length ?? 0) === 1, 'missed run woke parent on restart');
    assert.match(parentControls2[0]!.promptHistory[0]!, /runId="run-missed-restart"/);
    assert.match(parentControls2[0]!.promptHistory[0]!, /Finished during downtime/);
    assert.ok(service2.managedHarnessStore.getRun('run-missed-restart')?.completionNotifiedAt);

    // Re-running reconcile does not double-wake
    await service2.reconcileBrokerSessions();
    assert.equal(parentControls2[0]!.promptHistory.length, 1);
  });

  it('(5) wait_harness returns cleanly after short timeout without killing child and re-enters to completed', async () => {
    const root = createTempDir('t20-wait-chunk-');
    const { stateDir, dbPath, partnersRootDir } = setupPartnerWorkspace(root);
    const controls: InProcessControl[] = [];
    const brokerServer = new SessionRunnerBrokerServer({
      stateDir,
      adapters: { 'claude-code': createInProcessAdapter(controls, true) },
    });
    await brokerServer.start();
    cleanups.push(() => brokerServer.shutdown({ killSessions: true }).catch(() => {}));
    const discovery = readBrokerDiscoveryRecord(stateDir);
    assert.ok(discovery);
    const client = await SessionRunnerBrokerClient.connect(discovery);
    cleanups.push(() => client.closeClientOnly().catch(() => {}));

    const service = new MbotDaemonService({
      dbPath,
      stateDir,
      workspaceRoot: root,
      partnersRootDir,
      brokerClient: client,
      autoStartScheduler: false,
    });
    cleanups.push(() => service.close({ killSessions: true }));

    await service.createConversation({
      id: 'conv_wait', kind: 'dm', title: 'Wait Reentrant', cwd: root,
      members: [{ partnerId: 'worker-alpha', role: 'lead', harness: 'claude-code' }],
    });

    const bridge = service.managedHarnessManager.createToolBridge({
      conversationId: 'conv_wait',
      threadId: null,
      partnerId: 'worker-alpha',
      cwd: root,
    });

    const spawned = await bridge.spawnHarness({
      harness: 'claude-code',
      role: 'worker',
      title: 'Long Child',
      prompt: 'Long running child',
      notifyOnComplete: true,
    });
    assert.equal(spawned.status, 'running');

    // Short chunk timeout -> returns running + timedOut: true WITHOUT killing child
    const chunk1 = await bridge.waitHarnesses({ runIds: [spawned.runId], timeoutMs: 80 });
    assert.equal(chunk1.length, 1);
    assert.equal(chunk1[0]!.status, 'running');
    assert.equal(chunk1[0]!.timedOut, true);
    assert.equal(service.getManagedHarness(spawned.runId)?.status, 'running');

    // Release child -> re-entrant waitHarnesses returns completed
    setTimeout(() => controls[0]!.finishCurrent('Chunked child completed!'), 30);
    const chunk2 = await bridge.waitHarnesses({ runIds: [spawned.runId], timeoutMs: 3_000 });
    assert.equal(chunk2.length, 1);
    assert.equal(chunk2[0]!.status, 'completed');
    assert.equal(chunk2[0]!.timedOut, undefined);
    assert.equal(chunk2[0]!.finalOutput, 'Chunked child completed!');
  });
});
