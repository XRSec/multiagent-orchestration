/**
 * Purpose: Exercise callback batching, retry membership and reply boundaries across recovery.
 * Context: Real in-memory SQLite and loopback Castor MCP, with controlled queue and turn state.
 * Exports/Usage: node --test tests/callback-coalesce-and-stale-guard.test.ts
 * Prerequisites: Node >= 22.18 and daemon dependencies.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CallbackDispatcher, CallbackService, CallbackStore } from '../src/callbacks/index.ts';
import { formatConversationCallbackPayload, pickLastPartnerMessage } from '../src/callbacks/callback-formatter.ts';
import { coalesceCallbacks } from '../src/callbacks/callback-coalesce.ts';
import { DEFAULT_CALLBACK_SETTINGS, type TaskCallbackRequest } from '../src/contracts-callbacks.ts';
import type { ChatMessageRecord, DaemonStreamPayload, WorkbenchSettings } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';

const conversationId = 'conv_callbacks';

async function startCastor(t: TestContext) {
  const calls: Array<{ prompt: string; chat_id: string; account_index: number }> = [];
  const state = { fail: false, error: 'invalid chat_id' };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    if (method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    let result: unknown = { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'test', version: '1' } };
    if (method === 'tools/call') {
      assert.equal(params.name, 'castor_chat');
      calls.push(params.arguments);
      result = { isError: state.fail, content: [{ type: 'text', text: state.fail ? state.error : 'ok' }] };
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { calls, state, mcpUrl: `http://127.0.0.1:${address.port}/mcp` };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const until = Date.now() + 5_000;
  while (!condition()) {
    assert.ok(Date.now() < until, 'Callback did not settle');
    await delay(10);
  }
}

async function setup(t: TestContext, retryDelaysMs: number[] = []) {
  const castor = await startCastor(t);
  const store = new DaemonSqliteStore(':memory:');
  const callbacks = new CallbackStore(store.db);
  const settings = { callbacks: {
    ...DEFAULT_CALLBACK_SETTINGS, enabled: true,
    castor: { enabled: true, autoFallbackOnApiMcp: false, mcpUrl: castor.mcpUrl, defaultChatId: 'demo', defaultAccountIndex: 0 },
  } } as WorkbenchSettings;
  const messages: ChatMessageRecord[] = [];
  const state = { queued: false, active: false };
  t.mock.method(store, 'listMessages', ({ threadId }: { threadId: string | null }) => messages.filter((m) => m.threadId === threadId));
  function createService() {
    return new CallbackService({
      store, callbackStore: callbacks, dispatcher: new CallbackDispatcher({ retryDelaysMs }),
      settleDebounceMs: 5, getSettings: () => settings,
      listActiveTurns: () => state.active ? [{ threadId: null }] : [],
      listConversationQueue: () => state.queued ? [{}] : [], listGroupWakes: () => [],
      hasPendingDispatchWake: () => false, listManagedHarnesses: () => [],
      getDispatchSnapshot: () => ({ conversationId, jobs: [], pendingQuestions: [], verifyLock: null }),
    });
  }
  let service = createService();
  t.after(async () => { await service.close(); store.close(); });
  function emit(payload: DaemonStreamPayload, threadId: string | null = null) {
    service.handleStreamEnvelope({ seq: messages.length, timestamp: new Date().toISOString(), conversationId, threadId, payload });
  }
  function append(senderKind: 'user' | 'partner', content: string, threadId: string | null = null, meta?: Record<string, unknown>) {
    const rowId = messages.length + 1;
    const message = { id: `msg_${rowId}`, rowId, streamSeq: rowId, conversationId, threadId, senderKind, content,
      senderId: senderKind === 'partner' ? 'lead' : 'user', mentions: [], createdAt: new Date().toISOString(), meta };
    messages.push(message);
    emit({ type: 'message_created', message }, threadId);
    return message;
  }
  function register(label: string, options: Partial<TaskCallbackRequest> = {}, threadId: string | null = null) {
    const userMessageId = append('user', label, threadId).id;
    const result = service.registerConversationCallbackOnPost({ conversationId, threadId, content: label, userMessageId,
      callback: { channel: 'castor', label, ...options }, origin: 'api', dispatches: [{ partnerId: 'lead', action: 'queued' }] });
    assert.ok(result?.callbackId);
    return result.callbackId;
  }
  const restart = async () => { await service.close(); service = createService(); return service; };
  return { castor, state, callbacks, service, restart, settings, messages, emit, append, register };
}

test('three queued requests resolve to one Castor chat and use the newest callback', async (t) => {
  const { state, castor, callbacks, register, append, service } = await setup(t);
  state.queued = true;
  const ids = [register('one'), register('two', { chatId: ' demo ' }), register('three', { chatId: 'demo', accountIndex: 0 })];
  append('partner', 'intermediate');
  await delay(30);
  assert.equal(castor.calls.length, 0);
  state.queued = false;
  state.active = true;
  service.onDispatchWakeSettled(conversationId);
  await delay(30);
  assert.equal(castor.calls.length, 0);
  state.active = false;
  append('partner', 'final answer');
  await waitFor(() => ids.every((id) => callbacks.getCallback(id)?.status === 'delivered'));
  service.onDispatchWakeSettled(conversationId);
  await delay(30);
  assert.equal(castor.calls.length, 1);
  assert.equal(callbacks.listDeliveries().length, 1);
  const { prompt, chat_id, account_index } = castor.calls[0];
  assert.equal(chat_id, 'demo');
  assert.equal(account_index, 0);
  assert.ok(prompt.startsWith(`[MBot Callback] id=${ids[2]} hop=1 status=completed\nCoalesced: 3 callbacks (${ids.join(', ')})`));
  assert.match(prompt, /Label: three/);
  assert.match(prompt, /final answer/);
  assert.doesNotMatch(prompt, /intermediate/);
  assert.ok(ids.every((id) => callbacks.getCallback(id)?.attempts === 1));
});

test('different Castor chats, accounts and threads stay independent', async (t) => {
  const { castor, callbacks, register, append } = await setup(t);
  const ids = [register('one'), register('two', { chatId: 'other' }), register('three', { accountIndex: 1 }), register('topic', {}, 't')];
  append('partner', 'topic only', 't');
  append('partner', 'main only');
  await waitFor(() => ids.every((id) => callbacks.getCallback(id)?.status === 'delivered'));
  assert.deepEqual(castor.calls.map((c) => `${c.chat_id}:${c.account_index}`).sort(), ['demo:0', 'demo:0', 'demo:1', 'other:0']);
  for (const { prompt } of castor.calls) {
    assert.doesNotMatch(prompt, /Coalesced:/);
    assert.equal(prompt.includes('topic only'), prompt.includes(ids[3]));
  }
});

test('one failed network attempt settles all siblings and a manual retry keeps membership across restart', async (t) => {
  const { castor, callbacks, register, append, restart } = await setup(t);
  castor.state.fail = true;
  const ids = [register('first'), register('last')];
  append('partner', 'report');
  await waitFor(() => ids.every((id) => callbacks.getCallback(id)?.status === 'failed'));
  assert.equal(castor.calls.length, 1);
  const errors = ids.map((id) => callbacks.getCallback(id)?.lastError);
  assert.ok(errors[0]?.includes('invalid chat_id'));
  assert.equal(errors[1], errors[0]);
  const service = await restart();
  castor.state.fail = false;
  await service.retryDelivery(callbacks.listDeliveries()[0].id);
  assert.equal(castor.calls.length, 2);
  assert.equal(castor.calls[1].prompt, castor.calls[0].prompt);
  for (const id of ids) {
    const cb = callbacks.getCallback(id)!;
    assert.equal(cb.status, 'delivered');
    assert.equal(cb.attempts, 2);
    assert.equal(cb.lastError, null);
  }
});

test('a known trigger bounds both the body and partner identity, while absent triggers retain compatibility', async (t) => {
  const { callbacks, messages, service, append, register } = await setup(t);
  const previous = append('partner', 'OLD_REPLY');
  const cb = callbacks.getCallback(register('new task'))!;
  assert.equal(pickLastPartnerMessage(messages, cb.triggerMessageId), undefined);
  assert.equal(pickLastPartnerMessage(messages, previous.id), undefined);
  assert.equal(pickLastPartnerMessage(messages, null), previous);
  assert.equal(pickLastPartnerMessage(messages, 'outside-window'), previous);
  const payload = formatConversationCallbackPayload(cb, service.formatDeps());
  assert.doesNotMatch(payload.summary, /OLD_REPLY/);
  assert.equal(payload.bodyText, '(no assistant reply)');
  assert.equal(payload.partnerName, null);
});

test('recovery blocks early evaluation, then a fresh reply unblocks the entire pending batch', async (t) => {
  const { castor, callbacks, register, append, restart } = await setup(t);
  const older = register('one');
  append('partner', 'OLD_REPLY');
  const latest = register('two');
  const service = await restart();
  await service.duringRecovery(async () => {
    service.onDispatchWakeSettled(conversationId);
    await delay(40);
    assert.equal(callbacks.listDeliveries().length, 0);
    return 0;
  });
  await delay(60);
  assert.equal(callbacks.listPendingByConversation(conversationId).length, 2);
  append('partner', 'FRESH_REPLY');
  await waitFor(() => callbacks.getCallback(latest)?.status === 'delivered');
  assert.equal(callbacks.getCallback(older)?.status, 'delivered');
  assert.equal(castor.calls.length, 1);
  assert.match(castor.calls[0].prompt, /FRESH_REPLY/);
  assert.doesNotMatch(castor.calls[0].prompt, /OLD_REPLY|no assistant reply/);
});

test('recovery rechecks pending scopes without new events and delivers persisted terminal errors', async (t) => {
  const { castor, callbacks, register, append, restart } = await setup(t);
  const id = register('report failure');
  append('partner', 'execution failed', null, { kind: 'turn_error' });
  const service = await restart();
  await service.duringRecovery(async () => 0);
  await waitFor(() => callbacks.getCallback(id)?.status === 'delivered');
  assert.match(castor.calls[0].prompt, /hop=1 status=failed/);
  assert.match(castor.calls[0].prompt, /execution failed/);
});

test('a silent NO_REPLY settles after bounded idle time without echoing previous content', async (t) => {
  const { castor, callbacks, register, append, emit } = await setup(t);
  append('partner', 'OLD_REPLY');
  const id = register('silent');
  emit({ type: 'partner_skipped', partnerId: 'lead', reason: 'no_reply_suppressed' });
  await waitFor(() => callbacks.getCallback(id)?.status === 'delivered');
  assert.equal(castor.calls.length, 1);
  assert.doesNotMatch(castor.calls[0].prompt, /OLD_REPLY/);
  assert.match(castor.calls[0].prompt, /no assistant reply/);
});

test('channel IDs isolate identical URLs and each configured Feishu or MCP target coalesces independently', async (t) => {
  const { settings, callbacks, register } = await setup(t);
  const url = 'http://localhost:1234/test';
  const base = { enabled: true, name: 'test' };
  const channels = [
    { ...base, kind: 'webhook', id: 'a', url }, { ...base, kind: 'webhook', id: 'b', url },
    { ...base, kind: 'feishu_webhook', id: 'c', webhookUrl: url },
    { ...base, kind: 'mcp', id: 'd', transport: 'http', url, toolName: 'notify' },
    { ...base, kind: 'mcp', id: 'e', transport: 'stdio', command: 'test', toolName: 'notify' },
  ] as const;
  const sample = callbacks.getCallback(register('sample'))!;
  const records = channels.flatMap(({ id }) => [1, 2].map((n) => ({ ...sample, id: `${id}${n}`, channelId: id, options: { channel: id } })));
  const groups = coalesceCallbacks(records, { ...settings, callbacks: { ...settings.callbacks!, channels } });
  assert.deepEqual(groups.map((group) => group.primary.id), ['a2', 'b2', 'c2', 'd2', 'e2']);
  assert.ok(groups.every((group) => group.ids.length === 2));
});

test('closing during retry backoff releases the waiting delivery and fails every member', { timeout: 5_000 }, async (t) => {
  const { service, callbacks, castor, register, append } = await setup(t, [30_000]);
  castor.state.fail = true;
  castor.state.error = 'Castor bridge disconnected';
  const ids = [register('a'), register('b')];
  append('partner', 'reply before shutdown');
  await waitFor(() => Boolean(callbacks.listDeliveries()[0]?.errorMessage));
  await service.close();
  assert.equal(castor.calls.length, 1);
  for (const id of ids) {
    assert.equal(callbacks.getCallback(id)?.status, 'failed');
    assert.equal(callbacks.getCallback(id)?.lastError, 'Dispatcher closed during retry');
  }
});

test('a failed recovery cannot flush callbacks while queue state is unavailable', async (t) => {
  const { register, append, restart, callbacks, castor } = await setup(t);
  const id = register('restore');
  append('partner', 'intermediate reply');
  const service = await restart();
  await assert.rejects(service.duringRecovery(async () => {
    service.onDispatchWakeSettled(conversationId);
    throw new Error('recovery failed');
  }), /recovery failed/);
  await delay(30);
  assert.equal(callbacks.getCallback(id)?.status, 'pending');
  await service.duringRecovery(async () => {
    append('partner', 'after recovery');
    await delay(30);
    assert.equal(callbacks.getCallback(id)?.status, 'pending');
    return 1;
  });
  await waitFor(() => callbacks.getCallback(id)?.status === 'delivered');
  assert.equal(castor.calls.length, 1);
  assert.match(castor.calls[0].prompt, /after recovery/);
});
