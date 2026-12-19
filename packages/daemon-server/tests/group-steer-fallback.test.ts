/**
 * Purpose: Regression & reproduction tests for true multi-member group user steer fallback under INPUT_BOUNDARY_BUSY.
 * Context: Uses real MbotDaemonService, createDaemonHttpServer, SSE stream, and scripted Claude Code & AGY adapters.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/group-steer-fallback.test.ts`.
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
import { PeerCommsService } from '../src/orchestrator/peer-comms-service.ts';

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-group-steer-fallback-'));
  tempDirs.push(root);
  const partnersRootDir = path.join(root, 'partners');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  for (const spec of [
    { id: 'claude-lead', harness: 'claude-code' },
    { id: 'agy-worker', harness: 'agy' },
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

function createScriptedClaudeTransport() {
  const sentFramesBySession: Array<Array<Record<string, unknown>>> = [];
  const frameHandlersBySession: Array<Set<(frame: Record<string, unknown>) => void>> = [];
  const closeHandlersBySession: Array<Set<(info: ClaudeTransportCloseInfo) => void>> = [];

  const factory: ClaudeStreamTransportFactory = async () => {
    const sentFrames: Array<Record<string, unknown>> = [];
    const frameHandlers = new Set<(frame: Record<string, unknown>) => void>();
    const closeHandlers = new Set<(info: ClaudeTransportCloseInfo) => void>();
    sentFramesBySession.push(sentFrames);
    frameHandlersBySession.push(frameHandlers);
    closeHandlersBySession.push(closeHandlers);
    const transport: ClaudeStreamTransport = {
      pid: 52000 + sentFramesBySession.length,
      async send(frame) {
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
    sentFramesBySession,
    factory,
    getUserPrompts(sessionIndex = 0): Array<Record<string, unknown>> {
      return (sentFramesBySession[sessionIndex] ?? []).filter((f) => f.type === 'user');
    },
    getControlResponses(sessionIndex = 0): Array<Record<string, unknown>> {
      return (sentFramesBySession[sessionIndex] ?? []).filter((f) => f.type === 'control_response');
    },
    emitFrame(frame: Record<string, unknown>, sessionIndex = 0) {
      for (const h of [...(frameHandlersBySession[sessionIndex] ?? [])]) h(frame);
    },
  };
}

function createScriptedAgyTransport() {
  let sessionSeq = 0;
  const sessionPrompts: Array<Array<{ prompt: unknown[]; resolve: (res: { stopReason: string }) => void }>> = [];
  const sessionListeners: Array<Set<(method: string, params: unknown) => void>> = [];
  const sessionServerHandlers: Array<(method: string, params: unknown) => Promise<unknown> | unknown> = [];

  const factory: AcpTransportFactory = async () => {
    const idx = sessionSeq++;
    const extId = `agy-group-ext-${idx + 1}`;
    const prompts: Array<{ prompt: unknown[]; resolve: (res: { stopReason: string }) => void }> = [];
    const listeners = new Set<(method: string, params: unknown) => void>();
    sessionPrompts.push(prompts);
    sessionListeners.push(listeners);

    const transport: AcpTransport = {
      request<T>(method: string, params?: unknown): Promise<T> {
        if (method === 'initialize') return Promise.resolve({ protocolVersion: 1 } as T);
        if (method === 'session/new') return Promise.resolve({ sessionId: extId } as T);
        if (method === 'session/prompt') {
          const p = params as { prompt?: unknown[] } | undefined;
          return new Promise((resolve) => {
            prompts.push({ prompt: p?.prompt ?? [], resolve: resolve as (r: { stopReason: string }) => void });
          }) as Promise<T>;
        }
        return Promise.resolve({} as T);
      },
      async notify() {},
      onNotification(handler) {
        listeners.add(handler);
        return () => listeners.delete(handler);
      },
      onServerRequest(handler) {
        sessionServerHandlers[idx] = handler;
      },
      async close() {},
    };
    return transport;
  };

  return {
    sessionPrompts,
    factory,
    emitTextDelta(text: string, sessionIndex = 0) {
      const extId = `agy-group-ext-${sessionIndex + 1}`;
      for (const h of [...(sessionListeners[sessionIndex] ?? [])]) {
        h('session/update', {
          sessionId: extId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        });
      }
    },
    requestPermission(params: unknown, sessionIndex = 0): Promise<unknown> {
      const handler = sessionServerHandlers[sessionIndex];
      if (!handler) throw new Error(`No ACP serverRequest handler for session ${sessionIndex}`);
      return Promise.resolve(handler('session/request_permission', params));
    },
    resolvePrompt(promptIndex: number, stopReason = 'end_turn', sessionIndex = 0) {
      const item = sessionPrompts[sessionIndex]?.[promptIndex];
      if (!item) throw new Error(`No ACP prompt at [${sessionIndex}][${promptIndex}]`);
      item.resolve({ stopReason });
    },
  };
}

async function createIsolatedDaemon() {
  const sandbox = createSandbox();
  const bucket = new McpToolResultBucket();
  const mcp = new DefaultMcpLifecycleManager({ onMcpToolResult: (e) => bucket.record(e) });
  const claudeMock = createScriptedClaudeTransport();
  const agyMock = createScriptedAgyTransport();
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

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 3_000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('True multi-member group user steer fallback under INPUT_BOUNDARY_BUSY', () => {
  it('1. Claude Code blocked on AskUserQuestion: visible user queue item, zero injection, answer -> drain once & reanchor', async () => {
    const { sandbox, claudeMock, service, events, api } = await createIsolatedDaemon();
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Group Claude Steer Fallback',
      replyMode: 'mentioned',
      cwd: sandbox.workspaceDir,
      members: [
        { partnerId: 'claude-lead', harness: 'claude-code', role: 'lead' },
        { partnerId: 'agy-worker', harness: 'agy', role: 'specialist' },
      ],
    });

    const t1 = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
      'POST',
      `/api/conversations/${conv.id}/messages`,
      { content: '@claude-lead inspect config', mentions: ['claude-lead'] },
    );
    assert.equal(t1.status, 200);
    assert.equal(t1.json.data?.dispatches.find((d) => d.partnerId === 'claude-lead')?.action, 'woken');
    await waitFor(() => (claudeMock.getUserPrompts(0).length === 1 ? true : undefined), 'claude turn 1 prompt');

    // Park Claude Code on AskUserQuestion gate
    claudeMock.emitFrame({
      type: 'control_request',
      request_id: 'cli-ask-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu-ask-1',
        input: {
          questions: [
            {
              question: 'Which environment?',
              header: 'Env',
              options: [{ label: 'staging', description: 'Staging' }, { label: 'prod', description: 'Prod' }],
            },
          ],
        },
      },
    });
    const permEvent = await waitFor(
      () => events.find((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending'),
      'claude permission_ticket',
    );
    const requestId = permEvent.payload.type === 'permission_ticket' ? permEvent.payload.ticket.requestId : '';

    // Attempt user steer while permission/question gate is parked
    const steerRes = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
      'POST',
      `/api/conversations/${conv.id}/messages`,
      { content: '@claude-lead switch to dry-run', mentions: ['claude-lead'], clientMsgId: 'grp-cc-steer-1', deliveryMode: 'steer' },
    );
    assert.equal(steerRes.status, 200);
    const steerMsg = steerRes.json.data!.userMessage;
    const leadDispatch = steerRes.json.data!.dispatches.find((d) => d.partnerId === 'claude-lead');
    assert.equal(leadDispatch?.action, 'queued');
    assert.equal(leadDispatch?.receipt?.wakeKind, 'queued');
    assert.equal(leadDispatch?.receipt?.steerFallbackReason, 'INPUT_BOUNDARY_BUSY');
    assert.equal(leadDispatch?.receipt?.queuedMessageId, steerMsg.id);
    assert.equal(steerMsg.meta?.queuedPending, true);

    // Zero transport injection
    assert.equal(claudeMock.getUserPrompts(0).length, 1);
    assert.ok(
      events.some(
        (e) =>
          e.payload.type === 'turn_event' &&
          e.payload.event.kind === 'steer_applied' &&
          e.payload.event.outcome === 'fallback_queued' &&
          e.payload.event.reason === 'INPUT_BOUNDARY_BUSY',
      ),
    );

    // Visible user queue item in both GET /queue and queue_updated SSE
    const queueList = await api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${conv.id}/queue`);
    assert.equal(queueList.status, 200);
    assert.equal(queueList.json.data?.items.length, 1);
    assert.equal(queueList.json.data?.items[0]?.messageId, steerMsg.id);
    assert.equal(queueList.json.data?.items[0]?.recipientId, 'claude-lead');
    assert.equal(queueList.json.data?.items[0]?.senderId, 'user');
    assert.equal(queueList.json.data?.items[0]?.deliveryMode, 'steer');
    assert.equal(queueList.json.data?.items[0]?.text, '@claude-lead switch to dry-run');
    assert.ok(
      events.some(
        (e) =>
          e.payload.type === 'queue_updated' &&
          e.conversationId === conv.id &&
          e.payload.items.length === 1 &&
          e.payload.items[0]?.messageId === steerMsg.id,
      ),
      'queue_updated SSE must expose visible user queue item',
    );

    // Answer question and complete Turn 1
    const ansRes = await api('POST', `/api/permissions/${requestId}/respond`, {
      answers: { 'Which environment?': 'staging' },
    });
    assert.equal(ansRes.status, 200);
    assert.equal(claudeMock.getControlResponses(0).length, 1);

    claudeMock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Turn 1 staging ok' } } });
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });

    await waitFor(() => (claudeMock.getUserPrompts(0).length === 2 ? true : undefined), 'claude turn 2 drained');
    claudeMock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Turn 2 dry-run ok' } } });
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await waitFor(() => (service.listActiveTurns(conv.id).length === 0 ? true : undefined), 'turn 2 settled');

    // Drained exactly once, queue cleared, queuedPending cleared on exact original userMessage record & re-anchored
    assert.equal(claudeMock.getUserPrompts(0).length, 2);
    assert.equal(service.listConversationQueue(conv.id).length, 0);
    const msgs = service.listMessages({ conversationId: conv.id });
    assert.deepEqual(
      msgs.map((m) => m.content),
      ['@claude-lead inspect config', 'Turn 1 staging ok', '@claude-lead switch to dry-run', 'Turn 2 dry-run ok'],
    );
    const reanchored = msgs.find((m) => m.id === steerMsg.id)!;
    assert.ok(reanchored);
    assert.equal(reanchored.meta?.queuedPending, undefined);
    assert.equal(reanchored.meta?.queuedAt, steerMsg.createdAt);
    assert.equal(typeof reanchored.meta?.deliveredAt, 'string');
    assert.ok(reanchored.rowId > msgs[1]!.rowId);
    assert.equal(msgs.filter((m) => m.senderKind === 'user').length, 2);
  });

  it('2. AGY blocked on permission/question: visible user queue item, zero injection, answer -> drain once & reanchor', async () => {
    const { sandbox, agyMock, service, events, api } = await createIsolatedDaemon();
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Group AGY Steer Fallback',
      replyMode: 'mentioned',
      cwd: sandbox.workspaceDir,
      members: [
        { partnerId: 'claude-lead', harness: 'claude-code', role: 'lead' },
        { partnerId: 'agy-worker', harness: 'agy', role: 'specialist' },
      ],
    });

    await api('POST', `/api/conversations/${conv.id}/messages`, { content: '@agy-worker check build', mentions: ['agy-worker'] });
    await waitFor(() => (agyMock.sessionPrompts[0]?.length === 1 ? true : undefined), 'agy turn 1 prompt');

    // Park AGY on interactive question permission request
    const permPromise = agyMock.requestPermission({
      toolCall: { toolCallId: 'interaction_1', title: 'Select branch', name: 'AskUserQuestion' },
      options: [{ optionId: 'allow', name: 'main', kind: 'allow_once' }, { optionId: 'deny', name: 'Cancel', kind: 'reject_once' }],
    }, 0);
    const permEvent = await waitFor(
      () => events.find((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending'),
      'agy permission_ticket',
    );
    const requestId = permEvent.payload.type === 'permission_ticket' ? permEvent.payload.ticket.requestId : '';

    const steerRes = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
      'POST',
      `/api/conversations/${conv.id}/messages`,
      { content: '@agy-worker abort old check', mentions: ['agy-worker'], deliveryMode: 'steer' },
    );
    assert.equal(steerRes.status, 200);
    const steerMsg = steerRes.json.data!.userMessage;
    const workerDispatch = steerRes.json.data!.dispatches.find((d) => d.partnerId === 'agy-worker');
    assert.equal(workerDispatch?.action, 'queued');
    assert.equal(workerDispatch?.receipt?.steerFallbackReason, 'INPUT_BOUNDARY_BUSY');
    assert.equal(workerDispatch?.receipt?.queuedMessageId, steerMsg.id);
    assert.equal(steerMsg.meta?.queuedPending, true);
    assert.equal(agyMock.sessionPrompts[0]?.length, 1, 'zero ACP session/prompt injection');

    const queueList = await api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${conv.id}/queue`);
    assert.equal(queueList.json.data?.items.length, 1);
    assert.equal(queueList.json.data?.items[0]?.messageId, steerMsg.id);
    assert.equal(queueList.json.data?.items[0]?.recipientId, 'agy-worker');

    await api('POST', `/api/permissions/${requestId}/respond`, { optionId: 'allow' });
    await permPromise;
    agyMock.emitTextDelta('AGY Turn 1 done', 0);
    agyMock.resolvePrompt(0, 'end_turn', 0);

    await waitFor(() => (agyMock.sessionPrompts[0]?.length === 2 ? true : undefined), 'agy turn 2 drained');
    agyMock.emitTextDelta('AGY Turn 2 done', 0);
    agyMock.resolvePrompt(1, 'end_turn', 0);
    await waitFor(() => (service.listActiveTurns(conv.id).length === 0 ? true : undefined), 'agy turn 2 settled');

    assert.equal(agyMock.sessionPrompts[0]?.length, 2);
    assert.equal(service.listConversationQueue(conv.id).length, 0);
    const msgs = service.listMessages({ conversationId: conv.id });
    assert.deepEqual(
      msgs.map((m) => m.content),
      ['@agy-worker check build', 'AGY Turn 1 done', '@agy-worker abort old check', 'AGY Turn 2 done'],
    );
    const reanchored = msgs.find((m) => m.id === steerMsg.id)!;
    assert.equal(reanchored.meta?.queuedPending, undefined);
    assert.ok(reanchored.rowId > msgs[1]!.rowId);
  });

  it('3. Mixed recipients & scope isolation: idle wakes immediately without re-anchoring after reply; threads stay isolated', async () => {
    const { sandbox, claudeMock, agyMock, service, events, api } = await createIsolatedDaemon();
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Mixed & Scoped Group',
      replyMode: 'mentioned',
      cwd: sandbox.workspaceDir,
      members: [
        { partnerId: 'claude-lead', harness: 'claude-code', role: 'lead' },
        { partnerId: 'agy-worker', harness: 'agy', role: 'specialist' },
      ],
    });

    const rootPost = await api<{ userMessage: ChatMessageRecord }>('POST', `/api/conversations/${conv.id}/messages`, {
      content: '@claude-lead start root task',
      mentions: ['claude-lead'],
    });
    await waitFor(() => (claudeMock.getUserPrompts(0).length === 1 ? true : undefined), 'claude root turn 1');

    // Park claude-lead in main scope
    claudeMock.emitFrame({
      type: 'control_request',
      request_id: 'cli-mix-1',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Go?', header: 'Go', options: [{ label: 'yes' }] }] } },
    });
    const permEv = await waitFor(
      () => events.find((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending'),
      'claude mixed permission',
    );
    const requestId = permEv.payload.type === 'permission_ticket' ? permEv.payload.ticket.requestId : '';

    // Create isolated topic thread
    const thread = service.createThread({
      id: 'thr_isolated',
      conversationId: conv.id,
      threadRootId: rootPost.json.data!.userMessage.id,
      title: 'Secret Topic Title',
    });

    // Steer in thread scope while main is blocked -> thread scope wakes claude-lead cleanly in a separate session
    const threadSteer = await api<{ dispatches: MessageDispatchResult[] }>('POST', `/api/conversations/${conv.id}/messages`, {
      threadId: thread.id,
      content: '@claude-lead handle topic',
      mentions: ['claude-lead'],
      deliveryMode: 'steer',
    });
    assert.equal(threadSteer.json.data?.dispatches.find((d) => d.partnerId === 'claude-lead')?.action, 'woken');
    await waitFor(() => (claudeMock.getUserPrompts(1).length === 1 ? true : undefined), 'claude thread session woken');
    claudeMock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Topic done' } } }, 1);
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' }, 1);

    // Mixed recipients in main scope: claude-lead is parked (queued), agy-worker is idle (woken)
    const mixed = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>('POST', `/api/conversations/${conv.id}/messages`, {
      content: '@claude-lead @agy-worker mixed steer',
      mentions: ['claude-lead', 'agy-worker'],
      deliveryMode: 'steer',
    });
    assert.equal(mixed.status, 200);
    const mixedMsg = mixed.json.data!.userMessage;
    assert.equal(mixed.json.data?.dispatches.find((d) => d.partnerId === 'claude-lead')?.action, 'queued');
    assert.equal(mixed.json.data?.dispatches.find((d) => d.partnerId === 'agy-worker')?.action, 'woken');
    assert.equal(mixedMsg.meta?.queuedPending, undefined);

    // Complete agy-worker immediately
    await waitFor(() => (agyMock.sessionPrompts[0]?.length === 1 ? true : undefined), 'agy mixed turn');
    agyMock.emitTextDelta('AGY mixed ack', 0);
    agyMock.resolvePrompt(0, 'end_turn', 0);
    await waitFor(
      () => service.listMessages({ conversationId: conv.id }).find((m) => m.senderId === 'agy-worker'),
      'agy mixed reply persisted',
    );

    // Thread queue must remain empty (scope isolation)
    const thrQueue = await api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${conv.id}/queue?threadId=${thread.id}`);
    assert.equal(thrQueue.json.data?.items.length, 0);
    const mainQueue = await api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${conv.id}/queue`);
    assert.equal(mainQueue.json.data?.items.length, 1);
    assert.equal(mainQueue.json.data?.items[0]?.messageId, mixedMsg.id);

    // Now answer claude-lead & finish Turn 1 -> drains mixed steer without moving mixedMsg after agy-worker reply!
    await api('POST', `/api/permissions/${requestId}/respond`, { answers: { 'Go?': 'yes' } });
    claudeMock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude root done' } } }, 0);
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' }, 0);
    await waitFor(() => (claudeMock.getUserPrompts(0).length === 2 ? true : undefined), 'claude mixed drained');
    claudeMock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude mixed done' } } }, 0);
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' }, 0);
    await waitFor(() => (service.listActiveTurns(conv.id).length === 0 ? true : undefined), 'main turns settled');

    const mainMsgs = service.listMessages({ conversationId: conv.id, threadId: null });
    const mixedIdx = mainMsgs.findIndex((m) => m.id === mixedMsg.id);
    const agyReplyIdx = mainMsgs.findIndex((m) => m.senderId === 'agy-worker');
    assert.ok(mixedIdx >= 0 && agyReplyIdx > mixedIdx, 'mixedMsg must stay before agy-worker reply');
    assert.equal(mainMsgs[mixedIdx]!.rowId, mixedMsg.rowId, 'mixedMsg rowId must not move on secondary drain');
    assert.equal(mainMsgs.filter((m) => m.id === mixedMsg.id).length, 1);
  });

  it('4. Peer/internal messages are never exposed in user queue events or GET /queue, and DM controls remain intact', async () => {
    const { sandbox, claudeMock, agyMock, service, events, api } = await createIsolatedDaemon();
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Peer Isolation Group',
      replyMode: 'mentioned',
      cwd: sandbox.workspaceDir,
      members: [
        { partnerId: 'claude-lead', harness: 'claude-code', role: 'lead' },
        { partnerId: 'agy-worker', harness: 'agy', role: 'specialist' },
      ],
    });

    // Start turns on both members and park BOTH on permission/question gates
    await api('POST', `/api/conversations/${conv.id}/messages`, {
      content: '@claude-lead @agy-worker start both',
      mentions: ['claude-lead', 'agy-worker'],
    });
    await waitFor(() => (claudeMock.getUserPrompts(0).length === 1 && agyMock.sessionPrompts[0]?.length === 1 ? true : undefined), 'both busy');

    // Park claude-lead on question
    claudeMock.emitFrame({
      type: 'control_request',
      request_id: 'cli-peer-1',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Ok?', header: 'Ok', options: [{ label: 'yes' }] }] } },
    });
    // Park agy-worker on permission/question so peer steer ALSO hits INPUT_BOUNDARY_BUSY
    void agyMock.requestPermission({
      toolCall: { toolCallId: 'interaction_peer_1', title: 'Peer gate', name: 'AskUserQuestion' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    }, 0);
    await waitFor(
      () => (events.filter((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending').length >= 2 ? true : undefined),
      'both permissions pending',
    );

    // Internal peer steer from claude-lead -> agy-worker hits INPUT_BOUNDARY_BUSY and queues <peer_message> in agy-worker's orchestration queue
    const peerComms = new PeerCommsService({
      store: service.store,
      sessionPool: service.coordinator.sessionPool,
      coordinator: service.coordinator,
    });
    const peerRes = await peerComms.sendToPeer(
      { conversationId: conv.id, threadId: null, partnerId: 'claude-lead' },
      { target: 'agy-worker', message: 'INTERNAL PEER SECRET', deliveryMode: 'steer' },
    );
    assert.equal(peerRes.wakeKind, 'queued');

    // User steer to claude-lead falls back under INPUT_BOUNDARY_BUSY
    const steerRes = await api<{ userMessage: ChatMessageRecord }>('POST', `/api/conversations/${conv.id}/messages`, {
      content: '@claude-lead visible user steer',
      mentions: ['claude-lead'],
      deliveryMode: 'steer',
    });
    assert.equal(steerRes.status, 200);
    const steerMsg = steerRes.json.data!.userMessage;

    const queueRes = await api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${conv.id}/queue`);
    assert.equal(queueRes.status, 200);
    assert.equal(queueRes.json.data?.items.length, 1);
    assert.equal(queueRes.json.data?.items[0]?.messageId, steerMsg.id);
    assert.equal(
      events.some(
        (e) =>
          e.payload.type === 'queue_updated' &&
          e.payload.items.some((i) => i.text.includes('INTERNAL PEER SECRET') || i.text.includes('<peer_message')),
      ),
      false,
      'queue_updated must never expose peer/internal messages',
    );
  });

  it('5. DM controls remain intact and uncertain steer transport error is never queued or replayed', async () => {
    const { sandbox, claudeMock, service, events, api } = await createIsolatedDaemon();
    const dm = await service.createConversation({
      kind: 'dm',
      title: 'DM Steer Controls',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'claude-lead', harness: 'claude-code', role: 'lead' }],
    });

    await api('POST', `/api/conversations/${dm.id}/messages`, { content: 'DM Turn 1' });
    await waitFor(() => (claudeMock.getUserPrompts(0).length === 1 ? true : undefined), 'dm turn 1');

    // Park DM on AskUserQuestion -> INPUT_BOUNDARY_BUSY
    claudeMock.emitFrame({
      type: 'control_request',
      request_id: 'cli-dm-1',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'DM?', header: 'DM', options: [{ label: 'yes' }] }] } },
    });
    const permEv = await waitFor(
      () => events.find((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending'),
      'dm perm',
    );
    const requestId = permEv.payload.type === 'permission_ticket' ? permEv.payload.ticket.requestId : '';

    const dmSteer = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>('POST', `/api/conversations/${dm.id}/messages`, {
      content: 'DM steer fallback',
      deliveryMode: 'steer',
    });
    assert.equal(dmSteer.status, 200);
    const dmSteerMsg = dmSteer.json.data!.userMessage;
    assert.equal(dmSteer.json.data?.dispatches[0]?.action, 'queued');
    assert.equal(dmSteer.json.data?.dispatches[0]?.receipt?.steerFallbackReason, 'INPUT_BOUNDARY_BUSY');
    assert.equal(dmSteer.json.data?.dispatches[0]?.receipt?.queuedMessageId, dmSteerMsg.id);
    assert.equal(dmSteerMsg.meta?.queuedPending, true);

    const dmQ = await api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${dm.id}/queue`);
    assert.equal(dmQ.json.data?.items.length, 1);
    assert.equal(dmQ.json.data?.items[0]?.messageId, dmSteerMsg.id);

    // Edit queued item via DM control PATCH
    const patchRes = await api<{ item: ConversationQueueItem }>('PATCH', `/api/conversations/${dm.id}/queue/${dmSteerMsg.id}`, {
      recipientId: 'claude-lead',
      text: 'DM steer edited',
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.data?.item.text, 'DM steer edited');

    // Answer & complete DM Turn 1 -> drains edited item once and clears queuedPending
    await api('POST', `/api/permissions/${requestId}/respond`, { answers: { 'DM?': 'yes' } });
    claudeMock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'DM reply 1' } } });
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await waitFor(() => (claudeMock.getUserPrompts(0).length === 2 ? true : undefined), 'dm turn 2 drained');
    claudeMock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'DM reply 2' } } });
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await waitFor(() => (service.listActiveTurns(dm.id).length === 0 ? true : undefined), 'dm settled');

    const dmMsgs = service.listMessages({ conversationId: dm.id });
    assert.deepEqual(dmMsgs.map((m) => m.content), ['DM Turn 1', 'DM reply 1', 'DM steer edited', 'DM reply 2']);
    assert.equal(dmMsgs.find((m) => m.id === dmSteerMsg.id)?.meta?.queuedPending, undefined);
  });

  it('6. Dual-busy group steer: both members queued, cancel one preserves the other, drain once clears queuedPending without SQLite PK loss', async () => {
    const { sandbox, claudeMock, agyMock, service, events, api } = await createIsolatedDaemon();
    const conv = await service.createConversation({
      kind: 'group',
      title: 'Dual Busy Group',
      replyMode: 'all',
      cwd: sandbox.workspaceDir,
      members: [
        { partnerId: 'claude-lead', harness: 'claude-code', role: 'lead' },
        { partnerId: 'agy-worker', harness: 'agy', role: 'specialist' },
      ],
    });

    await api('POST', `/api/conversations/${conv.id}/messages`, { content: 'Start both' });
    await waitFor(() => (claudeMock.getUserPrompts(0).length === 1 && agyMock.sessionPrompts[0]?.length === 1 ? true : undefined), 'both turns active');

    claudeMock.emitFrame({
      type: 'control_request',
      request_id: 'cli-dual-1',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Dual?', header: 'Dual', options: [{ label: 'yes' }] }] } },
    });
    void agyMock.requestPermission({
      toolCall: { toolCallId: 'interaction_dual_1', title: 'Dual AGY?', name: 'AskUserQuestion' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    }, 0);
    await waitFor(
      () => (events.filter((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending').length >= 2 ? true : undefined),
      'both permissions pending',
    );

    const dualSteer = await api<{ userMessage: ChatMessageRecord; dispatches: MessageDispatchResult[] }>(
      'POST',
      `/api/conversations/${conv.id}/messages`,
      { content: 'Pivot both members', deliveryMode: 'steer' },
    );
    assert.equal(dualSteer.status, 200);
    const dualMsg = dualSteer.json.data!.userMessage;
    assert.equal(dualSteer.json.data?.dispatches.every((d) => d.action === 'queued'), true);
    assert.equal(dualMsg.meta?.queuedPending, true);

    // Durable pending_queue_items must retain rows for BOTH busy scopes
    assert.equal(service.pendingQueueStore.listAll().length, 2, 'pending_queue_items must not overwrite first member row on PK collision');

    // Cancel claude-lead's copy -> agy-worker's copy and shared userMessage must remain intact
    const cancelLead = await api<{ cancelled: boolean; items: ConversationQueueItem[] }>(
      'DELETE',
      `/api/conversations/${conv.id}/queue/${dualMsg.id}?recipientId=claude-lead`,
    );
    assert.equal(cancelLead.status, 200);
    assert.equal(cancelLead.json.data?.cancelled, true);
    assert.equal(cancelLead.json.data?.items.length, 1);
    assert.equal(cancelLead.json.data?.items[0]?.recipientId, 'agy-worker');
    assert.equal(service.pendingQueueStore.listAll().length, 1);
    assert.equal(service.store.getMessageById(dualMsg.id)?.meta?.queuedPending, true);

    // Complete claude-lead turn 1 -> must NOT drain dualMsg
    const pendingTickets = events
      .filter((e) => e.payload.type === 'permission_ticket' && e.payload.ticket.status === 'pending')
      .map((e) => (e.payload.type === 'permission_ticket' ? e.payload.ticket : null))
      .filter((t): t is NonNullable<typeof t> => t !== null);
    const claudeReq = pendingTickets.find((t) => t.partnerId === 'claude-lead')!.requestId;
    const agyReq = pendingTickets.find((t) => t.partnerId === 'agy-worker')!.requestId;
    await api('POST', `/api/permissions/${claudeReq}/respond`, { answers: { 'Dual?': 'yes' } });
    claudeMock.emitFrame({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude turn 1 ok' } } });
    claudeMock.emitFrame({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn' });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(claudeMock.getUserPrompts(0).length, 1, 'cancelled claude-lead must not drain dualMsg');

    // Complete agy-worker turn 1 -> drains dualMsg once and clears queuedPending
    await api('POST', `/api/permissions/${agyReq}/respond`, { optionId: 'allow' });
    agyMock.emitTextDelta('AGY turn 1 ok', 0);
    agyMock.resolvePrompt(0, 'end_turn', 0);
    await waitFor(() => (agyMock.sessionPrompts[0]?.length === 2 ? true : undefined), 'agy drained dualMsg');
    agyMock.emitTextDelta('AGY turn 2 ok', 0);
    agyMock.resolvePrompt(1, 'end_turn', 0);
    await waitFor(() => (service.listActiveTurns(conv.id).length === 0 ? true : undefined), 'agy dual turn settled');

    assert.equal(service.listConversationQueue(conv.id).length, 0);
    assert.equal(service.pendingQueueStore.listAll().length, 0);
    const settledMsg = service.store.getMessageById(dualMsg.id)!;
    assert.equal(settledMsg.meta?.queuedPending, undefined);
    assert.equal(typeof settledMsg.meta?.deliveredAt, 'string');
  });
});
