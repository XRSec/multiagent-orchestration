/**
 * Purpose: Daemon-server offline reproduction of MBot embedded Claude Code steer vs AGY across HTTP, SQLite, SSE, and queue promotion.
 * Context: Uses real MbotDaemonService, createDaemonHttpServer, ClaudeCodeHarnessAdapter, and AgyHarnessAdapter with fake transports.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/claude-code-steer-delivery.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict), @multiagent/agent-bridge, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  AgyHarnessAdapter,
  ClaudeCodeHarnessAdapter,
  DefaultMcpLifecycleManager,
  McpToolResultBucket,
  type AcpTransport,
  type AcpTransportFactory,
  type ClaudeStreamTransport,
  type ClaudeStreamTransportFactory,
  type ClaudeTransportCloseInfo,
} from '@multiagent/agent-bridge';
import {
  MbotDaemonService,
  createDaemonHttpServer,
  type ChatMessageRecord,
  type ConversationQueueItem,
  type DaemonStreamEnvelope,
  type MessageDispatchResult,
} from '../src/index.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      try { await fn(); } catch { /* ignore cleanup error */ }
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-cc-daemon-steer-'));
  tempDirs.push(root);
  const partnersRootDir = path.join(root, 'partners');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  for (const spec of [
    { id: 'claude-lead', harness: 'claude-code' },
    { id: 'agy-lead', harness: 'agy' },
  ]) {
    const dir = path.join(partnersRootDir, spec.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      id: spec.id,
      name: spec.id,
      description: spec.id,
      defaultHarness: spec.harness,
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }));
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${spec.id}.\n`);
  }
  return { root, partnersRootDir, workspaceDir };
}

function createFakeClaudeTransport(options: { failSteerSend?: boolean } = {}) {
  const sentFrames: Array<Record<string, unknown>> = [];
  const frameHandlers = new Set<(frame: Record<string, unknown>) => void>();
  const closeHandlers = new Set<(info: ClaudeTransportCloseInfo) => void>();
  let userWrites = 0;

  const factory: ClaudeStreamTransportFactory = async () => {
    const transport: ClaudeStreamTransport = {
      pid: 51001,
      async send(frame) {
        if (frame.type === 'user') {
          userWrites += 1;
          if (userWrites > 1 && options.failSteerSend) {
            throw new Error('stdin pipe closed');
          }
        }
        sentFrames.push(frame);
      },
      onFrame(handler) {
        frameHandlers.add(handler);
        return () => frameHandlers.delete(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      async close() {},
    };
    return transport;
  };

  return {
    sentFrames,
    factory,
    emitFrame: (frame: Record<string, unknown>) => {
      for (const h of [...frameHandlers]) h(frame);
    },
  };
}

function createFakeAgyTransport(options: { rejectConcurrentPrompt?: boolean } = {}) {
  const resolvers: Array<(res: { stopReason: string }) => void> = [];
  const listeners = new Set<(method: string, params: unknown) => void>();
  let inFlightPrompts = 0;

  const factory: AcpTransportFactory = async () => {
    const transport: AcpTransport = {
      request<T>(method: string): Promise<T> {
        if (method === 'initialize') return Promise.resolve({ protocolVersion: 1 } as T);
        if (method === 'session/new') return Promise.resolve({ sessionId: 'agy-daemon-ext-1' } as T);
        if (method === 'session/prompt') {
          if (inFlightPrompts > 0 && options.rejectConcurrentPrompt) {
            return Promise.reject(new Error('Concurrent session/prompt rejected'));
          }
          inFlightPrompts += 1;
          return new Promise((resolve) => {
            resolvers.push((res) => {
              inFlightPrompts = Math.max(0, inFlightPrompts - 1);
              (resolve as (r: { stopReason: string }) => void)(res);
            });
          }) as Promise<T>;
        }
        return Promise.resolve({} as T);
      },
      async notify() {},
      onNotification(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      onServerRequest() {},
      async close() {},
    };
    return transport;
  };

  return {
    resolvers,
    factory,
    emitTextDelta: (text: string) => {
      for (const h of [...listeners]) {
        h('session/update', {
          sessionId: 'agy-daemon-ext-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      }
    },
  };
}

async function createRealHarnessDaemon(opts: {
  claudeOptions?: { failSteerSend?: boolean };
  agyOptions?: { rejectConcurrentPrompt?: boolean };
} = {}) {
  const sandbox = createSandbox();
  const bucket = new McpToolResultBucket();
  const mcp = new DefaultMcpLifecycleManager({ onMcpToolResult: (e) => bucket.record(e) });
  const claudeMock = createFakeClaudeTransport(opts.claudeOptions);
  const agyMock = createFakeAgyTransport(opts.agyOptions);
  const service = new MbotDaemonService({
    partnersRootDir: sandbox.partnersRootDir,
    workspaceRoot: sandbox.workspaceDir,
    stateDir: path.join(sandbox.root, '.mbot'),
    registerAgentsJson: 'none',
    brokerMode: 'in-process',
    enforceClaudeAvailability: false,
    autoStartScheduler: false,
    autoStartAgyUsageRefresher: false,
    permissionPolicy: 'auto-allow',
    adapters: {
      'claude-code': new ClaudeCodeHarnessAdapter({ transportFactory: claudeMock.factory, mcpLifecycleManager: mcp }),
      agy: new AgyHarnessAdapter({ transportFactory: agyMock.factory, mcpLifecycleManager: mcp }),
    },
  });
  const server = createDaemonHttpServer(service, { port: 0, closeFacadeOnStop: true });
  const addr = await server.start();
  cleanups.push(() => server.stop());

  const events: DaemonStreamEnvelope[] = [];
  const unsub = service.subscribeStream((env) => events.push(env));
  cleanups.push(() => unsub());

  const api = async <T>(method: string, routePath: string, body?: unknown) => {
    const res = await fetch(`${addr.baseUrl}${routePath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
    return { status: res.status, json };
  };

  return { sandbox, claudeMock, agyMock, service, events, api };
}

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 2_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('Daemon HTTP + SSE + SessionPool Claude Code steer vs AGY (E-373 & E-374)', () => {
  it('settles a steered Claude turn and persists the reply after a single result', async () => {
    const { sandbox, claudeMock, service, events, api } = await createRealHarnessDaemon();
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Claude Steer DM',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'claude-lead', harness: 'claude-code', role: 'lead' }],
    });

    // Turn 1 starts
    const t1Res = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
      'POST',
      `/api/conversations/${conv.id}/messages`,
      { content: 'Initial task', clientMsgId: 'cmsg-t1' },
    );
    assert.equal(t1Res.status, 200);
    assert.equal(t1Res.json.data?.dispatches[0]?.action, 'woken');

    await waitFor(() => (claudeMock.sentFrames.length >= 1 ? true : undefined), 'initial claude stdin frame');
    claudeMock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Working on Turn 1' } } });
    assert.equal(service.listActiveTurns(conv.id).length, 1);

    // Composer send-as-steer HTTP call during active turn
    const steerRes = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
      'POST',
      `/api/conversations/${conv.id}/messages`,
      { content: 'Steer mid-turn', clientMsgId: 'cmsg-steer-1', deliveryMode: 'steer' },
    );
    assert.equal(steerRes.status, 200);
    assert.equal(steerRes.json.data?.dispatches[0]?.action, 'steered');
    assert.equal(steerRes.json.data?.dispatches[0]?.receipt?.wakeKind, 'steered');

    // Boundary gap 1: persisted userMessage lacks meta.deliveryMode === 'steer' (post-message-pipeline.ts:278 / conversation-origin-helper.ts:55)
    const persistedSteerMsg = steerRes.json.data?.userMessage;
    assert.ok(persistedSteerMsg);
    assert.equal(persistedSteerMsg.meta?.deliveryMode, undefined);
    assert.equal(persistedSteerMsg.meta?.queuedPending, undefined);

    // Boundary gap 2: steer_applied SSE was emitted, queue remains empty, no CLI ack existed
    assert.equal(events.some((e) => e.payload.type === 'turn_event' && e.payload.event.kind === 'steer_applied'), true);
    assert.equal(service.listConversationQueue(conv.id).length, 0);

    claudeMock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Final after steer' } } });
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await waitFor(() => service.listActiveTurns(conv.id).length === 0 ? true : undefined, 'single result settlement');
    const replies = service.listMessages({ conversationId: conv.id }).filter((m) => m.senderKind === 'partner');
    assert.equal(replies.length, 1);
    assert.ok(replies[0].content.includes('Final after steer'));
  });

  it('reproduces queued-item promote on Claude Code removing queue item prematurely vs AGY fallback_queued preservation', async () => {
    const { sandbox, claudeMock, agyMock, service, api } = await createRealHarnessDaemon({
      agyOptions: { rejectConcurrentPrompt: true },
    });

    // 1) Claude Code DM: queue item then click Queue-Panel Steer (promote)
    const ccConv = await service.createConversation({
      kind: 'dm',
      title: 'Claude Promote DM',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'claude-lead', harness: 'claude-code', role: 'lead' }],
    });
    await api('POST', `/api/conversations/${ccConv.id}/messages`, { content: 'CC Turn 1' });
    await waitFor(() => (claudeMock.sentFrames.length >= 1 ? true : undefined), 'cc frame 1');

    const ccQueued = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
      'POST',
      `/api/conversations/${ccConv.id}/messages`,
      { content: 'CC Queued Steer', deliveryMode: 'queue' },
    );
    assert.equal(ccQueued.json.data?.dispatches[0]?.action, 'queued');
    assert.equal(ccQueued.json.data?.userMessage.meta?.queuedPending, true);
    const ccMsgId = ccQueued.json.data!.userMessage.id;

    const ccPromote = await api<{ outcome: string; items: ConversationQueueItem[] }>(
      'POST',
      `/api/conversations/${ccConv.id}/queue/${ccMsgId}/promote`,
      { recipientId: 'claude-lead' },
    );
    assert.equal(ccPromote.status, 200);
    assert.equal(ccPromote.json.data?.outcome, 'injected');
    assert.equal(ccPromote.json.data?.items.length, 0);

    // 2) AGY DM when concurrent session/prompt is rejected: queue then promote -> fallback_queued preserved & drained cleanly
    const agyConv = await service.createConversation({
      kind: 'dm',
      title: 'AGY Promote DM',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'agy-lead', harness: 'agy', role: 'lead' }],
    });
    await api('POST', `/api/conversations/${agyConv.id}/messages`, { content: 'AGY Turn 1' });
    await waitFor(() => (agyMock.resolvers.length >= 1 ? true : undefined), 'agy prompt 1');
    agyMock.emitTextDelta('AGY Turn 1 working');

    const agyQueued = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
      'POST',
      `/api/conversations/${agyConv.id}/messages`,
      { content: 'AGY Queued Steer', deliveryMode: 'queue' },
    );
    assert.equal(agyQueued.json.data?.dispatches[0]?.action, 'queued');
    const agyMsgId = agyQueued.json.data!.userMessage.id;

    const agyPromote = await api<{ outcome: string; items: ConversationQueueItem[] }>(
      'POST',
      `/api/conversations/${agyConv.id}/queue/${agyMsgId}/promote`,
      { recipientId: 'agy-lead' },
    );
    assert.equal(agyPromote.status, 200);
    assert.equal(agyPromote.json.data?.outcome, 'fallback_queued');
    assert.equal(agyPromote.json.data?.items.length, 1);
    assert.equal(agyPromote.json.data?.items[0]?.deliveryMode, 'steer');

    // Settle AGY Turn 1 -> queued message drains into Turn 2 and re-anchors cleanly
    agyMock.resolvers[0]!({ stopReason: 'end_turn' });
    await waitFor(() => (agyMock.resolvers.length >= 2 ? true : undefined), 'agy turn 2 drain');
    agyMock.emitTextDelta('AGY Turn 2 reply');
    agyMock.resolvers[1]!({ stopReason: 'end_turn' });
    await waitFor(() => (service.listActiveTurns(agyConv.id).length === 0 ? true : undefined), 'agy turn 2 settle');

    assert.equal(service.listConversationQueue(agyConv.id).length, 0);
    const agyMessages = service.listMessages({ conversationId: agyConv.id });
    assert.equal(agyMessages.filter((m) => m.senderKind === 'partner').length, 2);
  });

  it('reproduces Claude Code transport failure fallback_queued and post-broadcast error split in postMessage', async () => {
    const { sandbox, claudeMock, service, api } = await createRealHarnessDaemon({
      claudeOptions: { failSteerSend: true },
    });
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Claude Fallback DM',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'claude-lead', harness: 'claude-code', role: 'lead' }],
    });
    await api('POST', `/api/conversations/${conv.id}/messages`, { content: 'Turn 1' });
    await waitFor(() => (claudeMock.sentFrames.length >= 1 ? true : undefined), 'cc frame');

    // When stdin write throws, ClaudeSessionHandle falls back to STEER_UNSUPPORTED -> PartnerQueue queues it
    const steerFail = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
      'POST',
      `/api/conversations/${conv.id}/messages`,
      { content: 'Fallback steer', clientMsgId: 'cmsg-fallback-1', deliveryMode: 'steer' },
    );
    assert.equal(steerFail.status, 200);
    assert.equal(steerFail.json.data?.dispatches[0]?.action, 'queued');
    assert.equal(steerFail.json.data?.dispatches[0]?.receipt?.steerFallbackReason, 'STEER_UNSUPPORTED');
    assert.equal(steerFail.json.data?.userMessage.meta?.queuedPending, true);
    assert.equal(service.listConversationQueue(conv.id).length, 1);

    // Direct session steer route (/api/sessions/:id/steer) when session is idle returns fallback_queued without persisting chat messages
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await waitFor(() => (service.listActiveTurns(conv.id).length === 0 ? true : undefined), 'turn 1 idle');
    const activeTurnMsgCountBefore = service.listMessages({ conversationId: conv.id }).length;

    const sessionId = service.coordinator.sessionPool.listLiveDaemonSessionIds()[0];
    assert.ok(sessionId);
    const directSteer = await api<{ outcome: string; reason?: string }>(
      'POST',
      `/api/sessions/${sessionId}/steer`,
      { text: 'Direct session steer' },
    );
    assert.equal(directSteer.status, 200);
    assert.equal(directSteer.json.data?.outcome, 'fallback_queued');
    assert.equal(directSteer.json.data?.reason, 'INPUT_BOUNDARY_BUSY');
    // Direct session steer does NOT create a user ChatMessageRecord in SQLite
    const msgsAfterDirect = service.listMessages({ conversationId: conv.id });
    assert.equal(msgsAfterDirect.filter((m) => m.senderKind === 'user').length, service.listMessages({ conversationId: conv.id }).slice(0, activeTurnMsgCountBefore).filter((m) => m.senderKind === 'user').length);
  });
});
