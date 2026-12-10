/**
 * Purpose: Unit and hot-restart integration tests for broker-reconciler missed terminal-turn backfill.
 * Context: Verifies Pillar 4 recovery of turn_completed/turn_error replies lost during daemon restart gaps without duplicates.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/broker-reconciler-backfill.test.ts`.
 * Prerequisites: Node >= 22.18.0, @multiagent/agent-bridge, ../src/index.ts, and ./helpers/broker-cleanup.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { BrokerSessionDescriptor, SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type { HarnessSessionHandle, NormalizedTurnEvent } from '@multiagent/agent-bridge/contracts';
import { createMbotDaemon, type ChatMessageRecord, type DaemonStreamPayload } from '../src/index.ts';
import { DaemonImportStore } from '../src/db/import-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { backfillMissedTerminalTurn } from '../src/orchestrator/broker-reconciler-backfill.ts';
import { reconcileBrokerSessions, type ReconciledSessionRegistration } from '../src/orchestrator/broker-reconciler.ts';
import { terminateBrokerFromStateDir } from './helpers/broker-cleanup.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const task = cleanups.pop();
    if (task) await Promise.resolve(task()).catch(() => {});
  }
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupStoreFixture(prefix: string) {
  const root = createTempDir(prefix);
  const store = new DaemonSqliteStore(path.join(root, 'daemon.sqlite'));
  cleanups.push(() => store.close());
  const importStore = new DaemonImportStore(store);
  store.createConversation({
    id: 'conv_p4',
    kind: 'dm',
    title: 'Backfill Test',
    replyMode: 'all',
    cwd: root,
    keepAlive: true,
    members: [{ conversationId: 'conv_p4', partnerId: 'worker-alpha', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
  });
  store.upsertPartnerScopeSession({
    conversationId: 'conv_p4',
    threadId: null,
    partnerId: 'worker-alpha',
    harness: 'agy',
    daemonSessionId: 'ds_p4_1',
    runtimeEpochSha256: 'epoch_1',
    updatedAt: '2026-12-07T00:00:00.000Z',
  });
  const emitted: Array<{ conversationId?: string; threadId?: string | null; payload: DaemonStreamPayload }> = [];
  const appendChatMessage = (input: {
    conversationId: string;
    threadId?: string | null;
    senderKind: 'user' | 'partner' | 'system';
    senderId: string;
    content: string;
    mentions?: string[];
    turnId?: string;
    meta?: Record<string, unknown>;
  }) => {
    const streamSeq = store.getLatestStreamSeq() + 1;
    return store.appendMessage({ ...input, streamSeq });
  };
  const emitStreamEvent = (input: {
    conversationId?: string;
    threadId?: string | null;
    timestamp?: string;
    payload: DaemonStreamPayload;
  }) => {
    emitted.push({ conversationId: input.conversationId, threadId: input.threadId, payload: input.payload });
    return store.appendStreamEvent(input);
  };
  return { root, store, importStore, emitted, appendChatMessage, emitStreamEvent };
}

function makeDescriptor(overrides?: Partial<BrokerSessionDescriptor>): BrokerSessionDescriptor {
  return {
    daemonSessionId: 'ds_p4_1',
    partnerId: 'worker-alpha',
    harness: 'agy',
    cwd: '/tmp/ws',
    state: 'idle',
    snapshot: {
      partnerId: 'worker-alpha',
      harness: 'agy',
      soulSha256: 's1',
      allowedNativeTools: ['read_file'],
      resolvedSkills: [],
      resolvedMcpServers: [],
      runtimeEpochSha256: 'epoch_1',
      createdAt: '2026-12-07T00:00:00.000Z',
    },
    lastSeq: 4,
    activeTurnId: null,
    pendingPermissions: [],
    ...overrides,
  };
}

function makeMockHandle(descriptor: BrokerSessionDescriptor): HarnessSessionHandle {
  return {
    sessionId: descriptor.daemonSessionId,
    externalSessionId: descriptor.externalSessionId,
    partnerId: descriptor.partnerId,
    harness: descriptor.harness,
    snapshot: descriptor.snapshot,
    getState: () => ({
      sessionId: descriptor.daemonSessionId,
      partnerId: descriptor.partnerId,
      harness: descriptor.harness,
      cwd: descriptor.cwd,
      state: descriptor.state === 'running' ? 'running' : 'idle',
      latestSeq: descriptor.lastSeq,
      runtimeEpochSha256: descriptor.snapshot.runtimeEpochSha256,
      driftDetected: false,
      updatedAt: '2026-12-07T00:00:05.000Z',
    }),
    sendPrompt: async () => ({ turnId: 't_next' }),
    steer: async () => ({ outcome: 'injected' }),
    respondPermission: async () => {},
    updateSessionConfig: async () => {},
    abort: async () => {},
    close: async () => {},
    subscribe: () => () => {},
  };
}

function makeFakeBrokerClient(
  descriptor: BrokerSessionDescriptor,
  currentTurnEvents: readonly NormalizedTurnEvent[],
): SessionRunnerBrokerClient {
  const handle = makeMockHandle(descriptor);
  return {
    listSessions: async () => [descriptor],
    attachSession: async () => ({ handle, descriptor, currentTurnEvents }),
  } as unknown as SessionRunnerBrokerClient;
}

function createTerminalGapAcpScript(dir: string, signalFile: string, pidFile: string): string {
  const scriptPath = path.join(dir, 'fake-agy-terminal-gap.mjs');
  const lines = [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
    `const SIGNAL_FILE = ${JSON.stringify(signalFile)};`,
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'let turnNumber = 0;',
    'const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\\n`);',
    "const sendUpdate = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'ext-gap-1', update } });",
    'const finishTurnWhenSignaled = (promptId) => {',
    '  const timer = setInterval(() => {',
    '    if (!fs.existsSync(SIGNAL_FILE)) return;',
    '    clearInterval(timer);',
    "    sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: ' Gap thinking.' } });",
    "    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Part 2 complete!' } });",
    "    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });",
    '  }, 15);',
    '};',
    "rl.on('line', (line) => {",
    '  const trimmed = line.trim();',
    '  if (!trimmed) return;',
    '  const msg = JSON.parse(trimmed);',
    "  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return; }",
    "  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ext-gap-1' } }); return; }",
    "  if (msg.method === 'session/set_model' || msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') { send({ jsonrpc: '2.0', id: msg.id, result: {} }); return; }",
    "  if (msg.method === 'session/prompt') {",
    '    turnNumber += 1;',
    '    if (turnNumber === 1) {',
    "      sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { text: 'Initial thinking.' } });",
    "      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Part 1 ' } });",
    '      finishTurnWhenSignaled(msg.id);',
    '      return;',
    '    }',
    "    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { text: 'Turn 2 alive!' } });",
    "    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });",
    '  }',
    '});',
  ];
  fs.writeFileSync(scriptPath, lines.join('\n'), { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

describe('broker-reconciler missed terminal-turn backfill', () => {
  it('backfills missed turn_completed reply + trajectory meta and advances afterSeq', async () => {
    const { store, importStore, emitted, appendChatMessage, emitStreamEvent } = setupStoreFixture('p4-completed-');
    const descriptor = makeDescriptor({ lastSeq: 5 });
    const events: NormalizedTurnEvent[] = [
      { seq: 1, sessionId: 'ds_p4_1', turnId: 'turn_1', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:01.000Z', kind: 'turn_started', promptText: 'hi' },
      { seq: 2, sessionId: 'ds_p4_1', turnId: 'turn_1', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:02.000Z', kind: 'thinking_delta', delta: 'Thinking... ' },
      { seq: 3, sessionId: 'ds_p4_1', turnId: 'turn_1', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:03.000Z', kind: 'text_delta', delta: 'Hello ' },
      {
        seq: 4, sessionId: 'ds_p4_1', turnId: 'turn_1', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:04.000Z',
        kind: 'tool_call', call: { toolCallId: 'tc_1', canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: { Path: 'a.ts' }, status: 'completed' },
      },
      { seq: 5, sessionId: 'ds_p4_1', turnId: 'turn_1', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:05.000Z', kind: 'text_delta', delta: 'world!' },
      { seq: 6, sessionId: 'ds_p4_1', turnId: 'turn_1', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:06.000Z', kind: 'turn_completed', stopReason: 'end_turn' },
    ];
    let registeredSeq = -1;
    let registeredActiveTurn: unknown = 'unset';
    const reattached = await reconcileBrokerSessions({
      brokerClient: makeFakeBrokerClient(descriptor, events),
      store,
      importStore,
      hasActiveScope: () => false,
      registerSession: (reg: ReconciledSessionRegistration, afterSeq: number) => {
        registeredActiveTurn = reg.activeTurn;
        registeredSeq = afterSeq;
      },
      appendChatMessage,
      emitStreamEvent,
    });
    assert.equal(reattached, 1);
    assert.equal(registeredSeq, 6);
    assert.equal(registeredActiveTurn, null);

    const messages = store.listMessages({ conversationId: 'conv_p4', threadId: null });
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.senderKind, 'partner');
    assert.equal(messages[0]?.content, 'Hello world!');
    assert.equal(messages[0]?.turnId, 'turn_1');
    const traj = messages[0]?.meta?.trajectory as { thinking?: string; toolCalls?: unknown[]; durationMs?: number } | undefined;
    assert.equal(traj?.thinking, 'Thinking... ');
    assert.equal(traj?.toolCalls?.length, 1);
    assert.equal(traj?.durationMs, 5000);
    assert.equal(emitted.some((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_completed'), true);
  });

  it('backfills missed turn_error reply with errorCode and emits turn_event', async () => {
    const { store, importStore, emitted, appendChatMessage, emitStreamEvent } = setupStoreFixture('p4-error-');
    const descriptor = makeDescriptor({ lastSeq: 3 });
    const events: NormalizedTurnEvent[] = [
      { seq: 1, sessionId: 'ds_p4_1', turnId: 'turn_err', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:01.000Z', kind: 'turn_started', promptText: 'go' },
      { seq: 3, sessionId: 'ds_p4_1', turnId: 'turn_err', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:03.000Z', kind: 'turn_error', code: 'RATE_LIMITED', message: 'Too many requests' },
    ];
    const res = backfillMissedTerminalTurn({
      descriptor,
      currentTurnEvents: events,
      lastPersistedSeq: 1,
      conversationId: 'conv_p4',
      threadId: null,
      partnerId: 'worker-alpha',
      store,
      importStore,
      appendChatMessage,
      emitStreamEvent,
    });
    assert.deepEqual(res, { backfilled: true, nextAfterSeq: 3 });
    const messages = store.listMessages({ conversationId: 'conv_p4', threadId: null });
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.content, 'Too many requests');
    assert.equal(messages[0]?.turnId, 'turn_err');
    assert.deepEqual(messages[0]?.meta, { kind: 'turn_error', turnId: 'turn_err', errorCode: 'RATE_LIMITED' });
    assert.equal(emitted.some((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_error'), true);
  });

  it('backfills missed turn_error preserving reconstructed tool trajectory, processSummary, and trajectoryRef', () => {
    const { store, importStore, emitted, appendChatMessage, emitStreamEvent } = setupStoreFixture('p4-error-traj-');
    const descriptor = makeDescriptor({ lastSeq: 5, externalSessionId: 'ext_err_session_88' });
    const events: NormalizedTurnEvent[] = [
      { seq: 1, sessionId: 'ds_p4_1', turnId: 'turn_err_traj', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:01.000Z', kind: 'turn_started', promptText: 'audit' },
      { seq: 2, sessionId: 'ds_p4_1', turnId: 'turn_err_traj', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:02.000Z', kind: 'thinking_delta', delta: 'Checking files...' },
      {
        seq: 3, sessionId: 'ds_p4_1', turnId: 'turn_err_traj', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:03.000Z',
        kind: 'tool_call', call: { toolCallId: 'tc_done', canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: { Path: 'a.ts' }, status: 'completed', output: 'ok' },
      },
      {
        seq: 4, sessionId: 'ds_p4_1', turnId: 'turn_err_traj', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:04.000Z',
        kind: 'tool_call', call: { toolCallId: 'tc_mid', canonicalName: 'run_command', kind: 'native', toolName: 'run_command', arguments: { CommandLine: 'npm test' }, status: 'running' },
      },
      { seq: 5, sessionId: 'ds_p4_1', turnId: 'turn_err_traj', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:06.000Z', kind: 'turn_error', code: 'UPSTREAM_ABORT', message: 'Upstream dropped' },
    ];
    const res = backfillMissedTerminalTurn({
      descriptor,
      currentTurnEvents: events,
      lastPersistedSeq: 2,
      conversationId: 'conv_p4',
      threadId: null,
      partnerId: 'worker-alpha',
      agyAccountId: 'agy-acc-88',
      store,
      importStore,
      appendChatMessage,
      emitStreamEvent,
    });
    assert.deepEqual(res, { backfilled: true, nextAfterSeq: 5 });
    const messages = store.listMessages({ conversationId: 'conv_p4', threadId: null });
    assert.equal(messages.length, 1);
    const meta = messages[0]?.meta as Record<string, unknown> | undefined;
    assert.equal(meta?.kind, 'turn_error');
    assert.equal(meta?.turnId, 'turn_err_traj');
    assert.equal(meta?.errorCode, 'UPSTREAM_ABORT');
    const traj = meta?.trajectory as { thinking?: string; toolCalls?: Array<{ toolCallId: string; status: string }>; durationMs?: number } | undefined;
    assert.equal(traj?.thinking, 'Checking files...');
    assert.equal(traj?.durationMs, 5000);
    assert.equal(traj?.toolCalls?.length, 2);
    assert.equal(traj?.toolCalls?.[0]?.toolCallId, 'tc_done');
    assert.equal(traj?.toolCalls?.[0]?.status, 'completed');
    assert.equal(traj?.toolCalls?.[1]?.toolCallId, 'tc_mid');
    assert.equal(traj?.toolCalls?.[1]?.status, 'failed');
    const summary = meta?.processSummary as { toolCount?: number; filesRead?: number; commandsRun?: number; failedTools?: number } | undefined;
    assert.equal(summary?.toolCount, 2);
    assert.equal(summary?.filesRead, 1);
    assert.equal(summary?.commandsRun, 1);
    assert.equal(summary?.failedTools, 1);
    const ref = meta?.trajectoryRef as { harness?: string; externalSessionId?: string; turnId?: string; agyAccountId?: string } | undefined;
    assert.equal(ref?.harness, 'agy');
    assert.equal(ref?.externalSessionId, 'ext_err_session_88');
    assert.equal(ref?.turnId, 'turn_err_traj');
    assert.equal(ref?.agyAccountId, 'agy-acc-88');
    assert.equal(emitted.some((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'turn_error'), true);
  });

  it('does not duplicate partner message when turnId is already persisted in SQLite', async () => {
    const { store, importStore, emitted, appendChatMessage, emitStreamEvent } = setupStoreFixture('p4-dedup-');
    const userMsg = appendChatMessage({
      conversationId: 'conv_p4',
      senderKind: 'user',
      senderId: 'operator',
      content: 'prompt',
      turnId: 'turn_dup',
    }).message;
    assert.equal(importStore.hasPartnerMessageForTurn('conv_p4', 'turn_dup', null), false);

    const thread = store.createThread({ conversationId: 'conv_p4', threadRootId: userMsg.id, title: 'T1' });
    appendChatMessage({
      conversationId: 'conv_p4',
      threadId: thread.id,
      senderKind: 'partner',
      senderId: 'worker-alpha',
      content: 'thread reply',
      turnId: 'turn_dup',
    });
    assert.equal(importStore.hasPartnerMessageForTurn('conv_p4', 'turn_dup', thread.id), true);
    assert.equal(importStore.hasPartnerMessageForTurn('conv_p4', 'turn_dup', null), false);

    appendChatMessage({
      conversationId: 'conv_p4',
      senderKind: 'partner',
      senderId: 'worker-alpha',
      content: 'already saved',
      turnId: 'turn_dup',
    });

    const events: NormalizedTurnEvent[] = [
      { seq: 2, sessionId: 'ds_p4_1', turnId: 'turn_dup', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:02.000Z', kind: 'text_delta', delta: 'already saved' },
      { seq: 4, sessionId: 'ds_p4_1', turnId: 'turn_dup', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:04.000Z', kind: 'turn_completed', stopReason: 'end_turn' },
    ];
    const res = backfillMissedTerminalTurn({
      descriptor: makeDescriptor({ lastSeq: 4 }),
      currentTurnEvents: events,
      lastPersistedSeq: 2,
      conversationId: 'conv_p4',
      threadId: null,
      partnerId: 'worker-alpha',
      store,
      importStore,
      appendChatMessage,
      emitStreamEvent,
    });
    assert.deepEqual(res, { backfilled: false, nextAfterSeq: 4 });
    assert.equal(store.listMessages({ conversationId: 'conv_p4', threadId: null }).filter((m) => m.senderKind === 'partner').length, 1);
    assert.equal(emitted.length, 0);
  });

  it('skips persisting NO_REPLY completed turns while advancing nextAfterSeq', () => {
    const { store, importStore, emitted, appendChatMessage, emitStreamEvent } = setupStoreFixture('p4-noreply-');
    const events: NormalizedTurnEvent[] = [
      { seq: 1, sessionId: 'ds_p4_1', turnId: 'turn_np', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:01.000Z', kind: 'turn_started', promptText: 'ping' },
      { seq: 2, sessionId: 'ds_p4_1', turnId: 'turn_np', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:02.000Z', kind: 'text_delta', delta: '  NO_REPLY\n' },
      { seq: 3, sessionId: 'ds_p4_1', turnId: 'turn_np', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:03.000Z', kind: 'turn_completed', stopReason: 'end_turn' },
    ];
    const res = backfillMissedTerminalTurn({
      descriptor: makeDescriptor({ lastSeq: 3 }),
      currentTurnEvents: events,
      lastPersistedSeq: 1,
      conversationId: 'conv_p4',
      threadId: null,
      partnerId: 'worker-alpha',
      store,
      importStore,
      appendChatMessage,
      emitStreamEvent,
    });
    assert.deepEqual(res, { backfilled: false, nextAfterSeq: 3 });
    assert.equal(store.listMessages({ conversationId: 'conv_p4', threadId: null }).length, 0);
    assert.equal(emitted.length, 0);
  });

  it('leaves active in-flight turn untouched and reconstructs activeTurn as before', async () => {
    const { store, importStore, appendChatMessage, emitStreamEvent } = setupStoreFixture('p4-active-');
    const descriptor = makeDescriptor({ state: 'running', activeTurnId: 'turn_live', lastSeq: 2 });
    const events: NormalizedTurnEvent[] = [
      { seq: 1, sessionId: 'ds_p4_1', turnId: 'turn_live', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:01.000Z', kind: 'turn_started', promptText: 'work' },
      { seq: 2, sessionId: 'ds_p4_1', turnId: 'turn_live', partnerId: 'worker-alpha', timestamp: '2026-12-07T00:00:02.000Z', kind: 'text_delta', delta: 'Partial' },
    ];
    let captured: { reg?: ReconciledSessionRegistration; afterSeq?: number } = {};
    await reconcileBrokerSessions({
      brokerClient: makeFakeBrokerClient(descriptor, events),
      store,
      importStore,
      hasActiveScope: () => false,
      registerSession: (reg, afterSeq) => { captured = { reg, afterSeq }; },
      appendChatMessage,
      emitStreamEvent,
    });
    assert.equal(captured.afterSeq, 0);
    assert.equal(captured.reg?.activeTurn, null);
    assert.equal(store.listMessages({ conversationId: 'conv_p4', threadId: null }).length, 0);
  });

  it('recovers missed terminal reply end-to-end across detached broker hot restart without duplication', async () => {
    const root = createTempDir('mbot-gap-terminal-');
    const stateDir = path.join(root, '.mbot');
    const dbPath = path.join(stateDir, 'daemon.sqlite');
    const partnersRootDir = path.join(root, 'partners');
    const partnerDir = path.join(partnersRootDir, 'worker-alpha');
    fs.mkdirSync(partnerDir, { recursive: true });
    fs.writeFileSync(
      path.join(partnerDir, 'manifest.json'),
      JSON.stringify({ id: 'worker-alpha', name: 'Worker Alpha', description: 'Gap worker', modelTier: 'flash', nativeTools: ['read_file'], skills: [], mcpServers: [] }),
    );
    fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), 'Execute tasks reliably.\n');

    const signalFile = path.join(root, 'finish-gap.flag');
    const pidFile = path.join(root, 'child-gap.pid');
    const fakeAgyPath = createTerminalGapAcpScript(root, signalFile, pidFile);

    const daemon1 = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'auto', brokerEnv: { MBOT_AGY_COMMAND: fakeAgyPath }, permissionPolicy: 'auto-allow',
      autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    let daemon1Active = true;
    let daemon2: ReturnType<typeof createMbotDaemon> | undefined;
    cleanups.push(async () => {
      if (daemon2) await daemon2.stop({ killSessions: true }).catch(() => {});
      if (daemon1Active) await daemon1.stop({ killSessions: true }).catch(() => {});
      terminateBrokerFromStateDir(stateDir);
    });

    const addr1 = await daemon1.start();
    const convRes = await fetch(`${addr1.baseUrl}/api/conversations`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'conv_gap', kind: 'dm', title: 'Gap Recovery', cwd: root, members: [{ partnerId: 'worker-alpha', role: 'lead' }] }),
    });
    assert.equal(convRes.status, 201);

    const postRes = await fetch(`${addr1.baseUrl}/api/conversations/conv_gap/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Start turn before restart' }),
    });
    assert.equal(postRes.status, 200);

    // Wait until Part 1 has been emitted and persisted to stream_events before stopping daemon1.
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      const evRes = await fetch(`${addr1.baseUrl}/api/conversations/conv_gap/messages`);
      const body = (await evRes.json()) as { data: ChatMessageRecord[] };
      if (body.data.length >= 1 && fs.existsSync(pidFile)) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 120));

    await daemon1.stop();
    daemon1Active = false;

    // Complete turn while zero daemon-server instances are running.
    fs.writeFileSync(signalFile, 'done', 'utf8');
    await new Promise((r) => setTimeout(r, 180));

    daemon2 = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root, partnersRootDir,
      brokerMode: 'auto', permissionPolicy: 'auto-allow', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    const addr2 = await daemon2.start();

    const listRes = await fetch(`${addr2.baseUrl}/api/conversations/conv_gap/messages`);
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { ok: true; data: ChatMessageRecord[] };
    const partnerReplies = listJson.data.filter((m) => m.senderKind === 'partner');
    assert.equal(partnerReplies.length, 1);
    assert.equal(partnerReplies[0]?.content, 'Part 1 Part 2 complete!');
    assert.ok(partnerReplies[0]?.turnId);
    const traj = partnerReplies[0]?.meta?.trajectory as { thinking?: string } | undefined;
    assert.equal(traj?.thinking, 'Initial thinking. Gap thinking.');

    // Re-reconcile on daemon2 must not duplicate the backfilled reply.
    await daemon2.service.reconcileBrokerSessions();
    const listRes2 = await fetch(`${addr2.baseUrl}/api/conversations/conv_gap/messages`);
    const listJson2 = (await listRes2.json()) as { ok: true; data: ChatMessageRecord[] };
    assert.equal(listJson2.data.filter((m) => m.senderKind === 'partner').length, 1);

    await daemon2.stop({ killSessions: true });
    daemon2 = undefined;
  });
});
