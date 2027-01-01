/** Purpose: Exercise native Claude branches and same-run routed child retries.
 * Context: Real in-memory persistence and controlled session and broker boundaries.
 * Usage: node --test tests/claude-fork-and-managed-route-failover.test.ts */
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PartnerOrchestrationHub, type SessionRunnerBrokerClient } from '@multiagent/agent-bridge';
import type { NormalizedTurnEvent, OpenPartnerSessionRequest } from '@multiagent/agent-bridge/contracts';
import { buildScopeKey, DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { TurnSnapshotStore } from '../src/db/turn-snapshot-store.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { ConversationHistoryService, type ConversationHistoryServiceOptions } from '../src/orchestrator/conversation-history-service.ts';
import { resolveSingleMemberEffectiveForkHarness } from '../src/orchestrator/claude-native-fork.ts';
import { handleManagedAgyTurnEventFailover, registerManagedAgyFailoverContext } from '../src/orchestrator/managed-harness-failover.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import { EngineService } from '../src/engines/engine-service.ts';
import type { ManagedHarnessRunRecord, SmartRouteRecord, StoredAntigravityToken } from '../src/contracts.ts';

function database(t: TestContext, memberHarness: 'agy' | 'claude-code' = 'claude-code') {
  const store = new DaemonSqliteStore(':memory:');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-route-'));
  t.after(() => { store.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const now = new Date().toISOString();
  const conversationId = 'parent';
  store.createConversation({ id: conversationId, title: 'Parent', kind: 'dm', cwd, keepAlive: false, replyMode: 'all',
    members: [{ conversationId, partnerId: 'lead', role: 'lead', harness: memberHarness, position: 0, lastSeenSeq: 0 }],
    createdAt: now, updatedAt: now });
  return { store, cwd, conversationId };
}

for (const scenario of ['latest', 'earlier', 'unbound', 'failure', 'same-id']) {
  test(`Claude branch ${scenario} binds only a fresh latest-session fork`, async t => {
    const { store, conversationId } = database(t);
    const board = new GroupBlackboardStore(store.db);
    const epochs = new EpochStore(store.db);
    const messages = [1, 2].map(i => store.appendMessage({ conversationId, streamSeq: i, senderId: 'lead',
      senderKind: 'partner', content: `response ${i}` }).message);
    board.appendEntry({ conversationId, actorId: 'lead', summary: 'summary', rawMessageId: messages[0].id });
    const requests: Array<{ harness: string; launchOverride: unknown }> = [];
    const cleared: string[] = [];
    const sessionPool = {
      orchestration: new PartnerOrchestrationHub(), blackboardStore: board,
      listConversationSessions: () => scenario === 'unbound' ? [] : [{ partnerId: 'lead', threadId: null, harness: 'claude-code', handle: { externalSessionId: 'source' } }],
      async ensureScopeSession(input: { harness: string; launchOverride: unknown }) {
        requests.push(input);
        if (scenario === 'failure') throw new Error('fork refused');
        return { harness: 'claude-code', handle: { externalSessionId: scenario === 'same-id' ? 'source' : 'forked' } };
      },
      async closeScopeSession() {}, clearScopeExternalSessionBinding(id: string) { cleared.push(id); },
    };
    const history = new ConversationHistoryService({ store, sessionPool, blackboard: { epochStore: epochs },
      snapshotStore: new TurnSnapshotStore(store.db), snapshotService: {}, emitStreamEvent() {},
    } as unknown as ConversationHistoryServiceOptions);
    const result = await history.forkConversation(conversationId, { targetMessageId: messages[scenario === 'earlier' ? 0 : 1].id });
    const id = result.conversation.id;
    assert.equal(result.forkStrategy, scenario === 'latest' ? 'native-latest' : 'epoch-handoff');
    assert.equal(requests.length, ['earlier', 'unbound'].includes(scenario) ? 0 : 1);
    if (requests.length) {
      assert.equal(requests[0].harness, 'claude-code');
      const launch = requests[0].launchOverride as { forkExternalSessionId: string };
      assert.match(launch.forkExternalSessionId, /^[0-9a-f-]{36}$/);
      assert.deepEqual(launch, { resumeExternalSessionId: 'source', forkSession: true, forkExternalSessionId: launch.forkExternalSessionId });
    }
    assert.equal(epochs.getActiveEpoch(id, 'lead')?.externalSessionId, scenario === 'latest' ? 'forked' : null);
    assert.equal(epochs.getActiveEpoch(id, 'lead')?.harness, 'claude-code');
    assert.equal(board.getCursor(id, 'lead')?.lastSeenEntrySeq, 1);
    assert.deepEqual(cleared, ['failure', 'same-id'].includes(scenario) ? [id] : []);
  });
}

const ccA = { engine: 'claude-code' as const, providerId: 'cpa', modelId: 'claude-one' };
const ccB = { engine: 'claude-code' as const, providerId: 'colab', modelId: 'claude-two' };
const agy = { engine: 'agy' as const, modelId: 'gemini-fast' };

async function routeFixture(
  t: TestContext,
  outcomes: string[],
  sources: SmartRouteRecord['sources'] = [ccA, ccB, agy],
  opts: { engineService?: EngineService; effort?: 'low' | 'medium' | 'high' | 'max' } = {},
) {
  const { store, cwd, conversationId } = database(t);
  const route: SmartRouteRecord = { id: 'team', name: 'Team', strategy: 'ordered', sources, updatedAt: 'now' };
  const managedStore = new ManagedHarnessStore(store.db);
  const settled: ManagedHarnessRunRecord[] = [];
  const opens: OpenPartnerSessionRequest[] = [];
  const prompts: string[] = [];
  const updates: ManagedHarnessRunRecord[] = [];
  const broker = { async openSession(request: OpenPartnerSessionRequest) {
    opens.push(request);
    const outcome = outcomes.shift() ?? 'ok';
    if (outcome === 'launch') throw new Error('HTTP 503 Service Unavailable');
    const sessionId = request.daemonSessionId!;
    let send: (event: NormalizedTurnEvent) => void = () => {};
    let seq = 0;
    const emit = (payload: Record<string, unknown>) => send({ ...payload, sessionId, turnId: 'turn', partnerId: 'worker',
      timestamp: new Date().toISOString(), seq: ++seq } as NormalizedTurnEvent);
    return { sessionId, externalSessionId: `ext-${sessionId}`, async close() {},
      subscribe(fn: typeof send) { send = fn; return () => {}; },
      async sendPrompt(input: { text: string }) {
        prompts.push(input.text);
        emit({ kind: 'turn_started', promptText: input.text });
        if (outcome === 'reject') throw new Error('connection timeout');
        if (outcome !== 'ok' && outcome !== 'pseudo') {
          emit({ kind: 'turn_error', code: outcome, message: `HTTP ${outcome}` });
          emit({ kind: 'turn_completed', stopReason: 'stale' });
          throw new Error('late rejected send');
        }
        emit({ kind: 'text_delta', delta: outcome === 'pseudo' ? '⚠ You have reached your quota limit' : 'success' });
        emit({ kind: 'turn_completed', stopReason: 'end_turn' });
        return { turnId: 'turn' };
      } };
  } } as unknown as SessionRunnerBrokerClient;
  const manager = new ManagedHarnessManager({ managedStore, sqliteStore: store, workspaceRoot: cwd, getSmartRoutes: () => [route],
    engineService: opts.engineService,
    getBrokerClient: async () => broker, onRunSettled: run => settled.push(run),
    emitStreamEvent(ev) {
      if (ev.payload.type === 'managed_harness_updated') updates.push(ev.payload.run);
      return { seq: 1, timestamp: new Date().toISOString(), ...ev };
    } });
  t.after(() => manager.closeAll({ shutdownSessions: true }));
  const run = await manager.spawnManagedHarness({ parentConversationId: conversationId, parentPartnerId: 'lead',
    prompt: 'keep this prompt', routeId: route.id, ...(opts.effort ? { effort: opts.effort } : {}), wait: true, timeoutMs: 2000 });
  assert.equal(settled.length, 1);
  assert.equal(new Set(updates.map(e => e.runId)).size, 1);
  assert.equal(updates.filter(e => e.status !== 'running').length, 1);
  assert.equal(new Set(opens.map(e => e.daemonSessionId)).size, opens.length);
  assert.ok(prompts.every(p => p === 'keep this prompt'));
  assert.equal(managedStore.getRun(run.runId)?.routeSourceKey, run.routeSourceKey);
  return { run, opens, updates };
}

test('managed CC 429 retries on the next Claude provider and ignores the first attempt rejection', async t => {
  const { run, opens } = await routeFixture(t, ['429', 'ok']);
  assert.equal(run.status, 'completed');
  assert.equal(run.finalOutput, 'success');
  assert.equal(run.providerId, 'colab');
  assert.equal(run.routeSourceKey, 'claude-code:colab:claude-two');
  assert.deepEqual(opens.map(r => r.modelOverride), ['claude-one', 'claude-two']);
});

test('managed launch failure and send timeout retry CC to AGY with no stale provider', async t => {
  const { run, opens } = await routeFixture(t, ['launch', 'reject', 'ok']);
  assert.deepEqual(opens.map(r => r.artifact.harness), ['claude-code', 'claude-code', 'agy']);
  assert.equal(run.status, 'completed');
  assert.equal(run.harness, 'agy');
  assert.equal(run.resolvedModel, 'gemini-fast');
  assert.equal(run.providerId, null);
  assert.equal(run.routeSourceKey, 'agy::gemini-fast');
});

test('managed AGY pseudo-success follows the route to Claude', async t => {
  const { run, opens } = await routeFixture(t, ['pseudo', 'ok'], [agy, ccB]);
  assert.deepEqual(opens.map(r => r.artifact.harness), ['agy', 'claude-code']);
  assert.equal(run.harness, 'claude-code');
  assert.equal(run.providerId, 'colab');
  assert.equal(run.status, 'completed');
});

test('managed route is bounded to three attempts and never revisits duplicate sources', async t => {
  const { run, opens } = await routeFixture(t, ['503', '503', '503'], [ccA, ccA, ccB, agy, { ...ccB, modelId: 'extra' }]);
  assert.deepEqual(opens.map(r => r.modelOverride), ['claude-one', 'claude-two', 'gemini-fast']);
  assert.equal(run.status, 'failed');
});

test('non-recoverable validation failures do not switch providers', async t => {
  const { run, opens } = await routeFixture(t, ['400']);
  assert.equal(opens.length, 1);
  assert.equal(run.status, 'failed');
});

for (const switchMode of ['live', 'persisted'] as const) {
  test(`DM with static agy member switched at runtime (${switchMode}) to claude-code forks natively`, async t => {
    const { store, conversationId } = database(t, 'agy');
    const board = new GroupBlackboardStore(store.db);
    const epochs = new EpochStore(store.db);
    const msg = store.appendMessage({ conversationId, streamSeq: 1, senderId: 'lead', senderKind: 'partner', content: 'reply' }).message;
    board.appendEntry({ conversationId, actorId: 'lead', summary: 'summary', rawMessageId: msg.id });
    if (switchMode === 'persisted') {
      store.upsertPartnerScopeSession({
        scopeKey: buildScopeKey(conversationId, null, 'lead'), conversationId, threadId: null, partnerId: 'lead',
        harness: 'claude-code', daemonSessionId: 'd1', externalSessionId: 'persisted-cc', agyAccountId: null,
        runtimeEpochSha256: '', updatedAt: new Date().toISOString(),
      });
    }
    const requests: Array<{ harness: string }> = [];
    const sessionPool = {
      orchestration: new PartnerOrchestrationHub(), blackboardStore: board,
      listConversationSessions: () => switchMode === 'live'
        ? [{ partnerId: 'lead', threadId: null, harness: 'claude-code', handle: { externalSessionId: 'live-cc' } }]
        : [],
      async ensureScopeSession(input: { harness: string }) {
        requests.push(input);
        return { harness: 'claude-code', handle: { externalSessionId: 'forked-cc', getState: () => ({ state: 'idle' }) } };
      },
      async closeScopeSession() {}, clearScopeExternalSessionBinding() {},
    };
    const history = new ConversationHistoryService({ store, sessionPool, blackboard: { epochStore: epochs },
      snapshotStore: new TurnSnapshotStore(store.db), snapshotService: {}, emitStreamEvent() {},
    } as unknown as ConversationHistoryServiceOptions);
    const result = await history.forkConversation(conversationId, { targetMessageId: msg.id });
    assert.equal(result.forkStrategy, 'native-latest');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].harness, 'claude-code');
    assert.equal(epochs.getActiveEpoch(result.conversation.id, 'lead')?.harness, 'claude-code');
    assert.equal(epochs.getActiveEpoch(result.conversation.id, 'lead')?.externalSessionId, 'forked-cc');
  });
}

test('resolveSingleMemberEffectiveForkHarness respects live > persisted > runtimeConfig > member priority', t => {
  const { store, conversationId } = database(t, 'agy');
  const source = store.getConversation(conversationId)!;
  const emptyPool = { listConversationSessions: () => [] } as unknown as ConversationHistoryServiceOptions['sessionPool'];
  assert.equal(resolveSingleMemberEffectiveForkHarness({ source, threadId: null, store, sessionPool: emptyPool }), 'agy');
  store.upsertConversationRuntimeConfig(conversationId, { harness: 'claude-code' });
  assert.equal(resolveSingleMemberEffectiveForkHarness({ source, threadId: null, store, sessionPool: emptyPool }), 'claude-code');
  store.upsertPartnerScopeSession({
    scopeKey: buildScopeKey(conversationId, null, 'lead'), conversationId, threadId: null, partnerId: 'lead',
    harness: 'agy', daemonSessionId: 'd1', externalSessionId: 'ext-agy', agyAccountId: null,
    runtimeEpochSha256: '', updatedAt: new Date().toISOString(),
  });
  assert.equal(resolveSingleMemberEffectiveForkHarness({ source, threadId: null, store, sessionPool: emptyPool }), 'agy');
  const liveCcPool = {
    listConversationSessions: () => [{ partnerId: 'lead', threadId: null, harness: 'claude-code' }],
  } as unknown as ConversationHistoryServiceOptions['sessionPool'];
  assert.equal(resolveSingleMemberEffectiveForkHarness({ source, threadId: null, store, sessionPool: liveCcPool }), 'claude-code');
  assert.equal(resolveSingleMemberEffectiveForkHarness({
    source: { ...source, members: [...source.members, { ...source.members[0], partnerId: 'peer', position: 1 }] },
    threadId: null, store, sessionPool: liveCcPool,
  }), undefined);
});

test('trailing system message (epoch_rollover) after latest reply still allows native CC fork', async t => {
  const { store, conversationId } = database(t, 'claude-code');
  const board = new GroupBlackboardStore(store.db);
  const epochs = new EpochStore(store.db);
  const m1 = store.appendMessage({ conversationId, streamSeq: 1, senderId: 'lead', senderKind: 'partner', content: 'first' }).message;
  const m2 = store.appendMessage({ conversationId, streamSeq: 2, senderId: 'lead', senderKind: 'partner', content: 'latest visible' }).message;
  store.appendMessage({
    conversationId, streamSeq: 3, senderId: 'system', senderKind: 'system',
    content: 'Epoch rolled over', meta: { kind: 'epoch_rollover' },
  });
  const requests: unknown[] = [];
  const sessionPool = {
    orchestration: new PartnerOrchestrationHub(), blackboardStore: board,
    listConversationSessions: () => [{ partnerId: 'lead', threadId: null, harness: 'claude-code', handle: { externalSessionId: 'source' } }],
    async ensureScopeSession(input: unknown) {
      requests.push(input);
      return { harness: 'claude-code', handle: { externalSessionId: 'forked-after-sys' } };
    },
    async closeScopeSession() {}, clearScopeExternalSessionBinding() {},
  };
  const history = new ConversationHistoryService({ store, sessionPool, blackboard: { epochStore: epochs },
    snapshotStore: new TurnSnapshotStore(store.db), snapshotService: {}, emitStreamEvent() {},
  } as unknown as ConversationHistoryServiceOptions);
  const latestRes = await history.forkConversation(conversationId, { targetMessageId: m2.id });
  assert.equal(latestRes.forkStrategy, 'native-latest');
  assert.equal(requests.length, 1);
  assert.equal(epochs.getActiveEpoch(latestRes.conversation.id, 'lead')?.externalSessionId, 'forked-after-sys');
  const earlierRes = await history.forkConversation(conversationId, { targetMessageId: m1.id });
  assert.equal(earlierRes.forkStrategy, 'epoch-handoff');
  assert.equal(requests.length, 1);
});

for (const badState of ['errored', 'closed'] as const) {
  test(`CC forked handle with getState().state === ${badState} falls back to epoch-handoff and clears binding`, async t => {
    const { store, conversationId } = database(t, 'claude-code');
    const board = new GroupBlackboardStore(store.db);
    const epochs = new EpochStore(store.db);
    const msg = store.appendMessage({ conversationId, streamSeq: 1, senderId: 'lead', senderKind: 'partner', content: 'latest' }).message;
    const closed: string[] = [];
    const cleared: string[] = [];
    const sessionPool = {
      orchestration: new PartnerOrchestrationHub(), blackboardStore: board,
      listConversationSessions: () => [{ partnerId: 'lead', threadId: null, harness: 'claude-code', handle: { externalSessionId: 'source' } }],
      async ensureScopeSession() {
        return { harness: 'claude-code', handle: { externalSessionId: 'forked-dead', getState: () => ({ state: badState }) } };
      },
      async closeScopeSession(key: string) { closed.push(key); },
      clearScopeExternalSessionBinding(id: string) { cleared.push(id); },
    };
    const history = new ConversationHistoryService({ store, sessionPool, blackboard: { epochStore: epochs },
      snapshotStore: new TurnSnapshotStore(store.db), snapshotService: {}, emitStreamEvent() {},
    } as unknown as ConversationHistoryServiceOptions);
    const result = await history.forkConversation(conversationId, { targetMessageId: msg.id });
    assert.equal(result.forkStrategy, 'epoch-handoff');
    assert.equal(epochs.getActiveEpoch(result.conversation.id, 'lead')?.externalSessionId, null);
    assert.equal(closed.length, 1);
    assert.deepEqual(cleared, [result.conversation.id]);
  });
}

test('graceful shutdown (closing: true / closeAll) during recoverable turn_error does not mark run failed', async t => {
  const { store, cwd, conversationId } = database(t);
  const managedStore = new ManagedHarnessStore(store.db);
  const run: ManagedHarnessRunRecord = {
    runId: 'run-closing', parentConversationId: conversationId, parentThreadId: null, parentPartnerId: 'lead',
    daemonSessionId: 'sess-1', externalSessionId: 'ext-1', harness: 'claude-code', role: 'worker', title: 'closing test',
    cwd, requestedModel: 'route:team', resolvedModel: 'claude-one', modelSource: 'explicit', effortLevel: 'high',
    permissionMode: 'bypass', status: 'running', brokerManaged: true, prompt: 'work', thinkingBuffer: '', textBuffer: '',
    toolCalls: [], finalOutput: null, errorMessage: null, contextTokens: 0, startedAt: 'now', updatedAt: 'now',
    completedAt: null, durationMs: null, notifyOnComplete: false, completionNotifiedAt: null, affairKey: null,
    providerId: 'cpa', agyAccountId: null, geminiDir: null, modelResolutionKind: 'routed', routeId: 'team',
    routeSourceKey: 'claude-code:cpa:claude-one',
  };
  const persisted: ManagedHarnessRunRecord[] = [];
  const cleanups: Array<{ runId: string; closeSession: boolean }> = [];
  const failoverStates = new Map();
  registerManagedAgyFailoverContext(failoverStates, run, { parentConversationId: conversationId, prompt: 'work', routeId: 'team' }, {
    modelInfo: { harness: 'claude-code', requestedModel: 'route:team', resolvedModel: 'claude-one', modelSource: 'explicit', routeId: 'team', routeSourceKey: 'claude-code:cpa:claude-one' },
    partnerDef: null, extraDirs: [],
  });
  const handled = handleManagedAgyTurnEventFailover({
    runId: run.runId, run,
    event: { kind: 'turn_error', seq: 1, sessionId: 'sess-1', partnerId: 'worker', turnId: 't1', timestamp: 'now', code: '429', message: 'HTTP 429' },
    nowIso: 'now', closing: true, failoverStates, activeRuns: new Map(), scoutUnbinds: new Map(),
    getRun: () => run, isClosing: () => true,
    persistAndEmit: r => persisted.push(r),
    cleanupActiveRun: (runId, closeSession) => cleanups.push({ runId, closeSession }),
    openAndStartRun: async () => { throw new Error('must not retry while closing'); },
    handleAsyncPromptFailure: () => { throw new Error('unexpected'); },
  });
  assert.equal(handled, true);
  assert.equal(persisted.length, 0);
  assert.deepEqual(cleanups, [{ runId: run.runId, closeSession: false }]);

  // Also verify via ManagedHarnessManager.closeAll() emitting a late turn_error before unsubscribe settles
  const route: SmartRouteRecord = { id: 'team', name: 'Team', strategy: 'ordered', sources: [ccA, ccB], updatedAt: 'now' };
  let sendEvent: (event: NormalizedTurnEvent) => void = () => {};
  let sessionId = '';
  const broker = { async openSession(request: OpenPartnerSessionRequest) {
    sessionId = request.daemonSessionId!;
    return {
      sessionId, externalSessionId: 'ext-live', async close() {},
      subscribe(fn: typeof sendEvent) {
        sendEvent = fn;
        return () => {
          sendEvent({ kind: 'turn_error', seq: 2, sessionId, partnerId: 'worker', turnId: 't1', timestamp: 'now', code: '429', message: 'HTTP 429' });
        };
      },
      async sendPrompt() { return { turnId: 't1' }; },
    };
  } } as unknown as SessionRunnerBrokerClient;
  const manager = new ManagedHarnessManager({
    managedStore, sqliteStore: store, workspaceRoot: cwd, getSmartRoutes: () => [route],
    getBrokerClient: async () => broker,
    emitStreamEvent(ev) { return { seq: 1, timestamp: new Date().toISOString(), ...ev }; },
  });
  const spawned = await manager.spawnManagedHarness({
    parentConversationId: conversationId, parentPartnerId: 'lead', prompt: 'stay running on closeAll', routeId: 'team', wait: false,
  });
  await manager.closeAll();
  assert.equal(managedStore.getRun(spawned.runId)?.status, 'running');
});

function makeAgyToken(id: string): StoredAntigravityToken {
  return {
    auth_method: 'consumer', id_token_email: `${id}@example.com`,
    token: { access_token: `ya29.${id}`, token_type: 'Bearer', refresh_token: `1//0${id}`, expiry: '1970-01-01T00:00:00Z' },
  };
}

function createTwoAccountEngineService(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-route-pool-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, '.mbot');
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho "1.5.22"\n', { mode: 0o755 });
  const engineService = new EngineService({ stateDir, workspaceRoot: tmp, binaryOptions: { env: { PATH: binDir } } });
  engineService.configStore.upsertClaudeProvider({
    id: 'colab', name: 'Colab', providerKind: 'custom', source: 'manual',
    baseUrl: 'https://colab.example.test', apiKey: 'sk-test-colab', updatedAt: new Date().toISOString(),
  });
  const pool = engineService.agyAccountPool;
  for (const [id, isDefault] of [['acct-a', true], ['acct-b', false]] as const) {
    pool.upsertImportedAccount({ accountId: id, token: makeAgyToken(id), subscriptionTier: 'Google AI Pro' }, { setDefault: isDefault });
  }
  pool.updatePoolStrategy('order');
  return engineService;
}

test('routed AGY run rotates to healthy AGY Account B before failing over to CC, then falls over to CC once pool is exhausted', async t => {
  const engine1 = createTwoAccountEngineService(t);
  const rotated = await routeFixture(t, ['429', 'ok'], [agy, ccB], { engineService: engine1 });
  assert.equal(rotated.run.status, 'completed');
  assert.equal(rotated.run.harness, 'agy');
  assert.equal(rotated.run.agyAccountId, 'acct-b');
  assert.equal(rotated.run.routeSourceKey, 'agy::gemini-fast');
  assert.deepEqual(rotated.opens.map(o => o.artifact.harness), ['agy', 'agy']);
  assert.notEqual(rotated.opens[0].geminiDir, rotated.opens[1].geminiDir);
  assert.equal(engine1.agyAccountPool.getActiveLeases('acct-a'), 0);
  assert.equal(engine1.agyAccountPool.getActiveLeases('acct-b'), 0);

  const engine2 = createTwoAccountEngineService(t);
  const crossSource = await routeFixture(t, ['429', '429', 'ok'], [agy, ccB], { engineService: engine2 });
  assert.equal(crossSource.run.status, 'completed');
  assert.equal(crossSource.run.harness, 'claude-code');
  assert.equal(crossSource.run.providerId, 'colab');
  assert.equal(crossSource.run.agyAccountId, null);
  assert.equal(crossSource.run.geminiDir, null);
  assert.equal(crossSource.run.routeSourceKey, 'claude-code:colab:claude-two');
  assert.deepEqual(crossSource.opens.map(o => o.artifact.harness), ['agy', 'agy', 'claude-code']);
  assert.equal(engine2.agyAccountPool.getActiveLeases('acct-a'), 0);
  assert.equal(engine2.agyAccountPool.getActiveLeases('acct-b'), 0);
});

test('cross-source Smart Route failover applies target source effortLevel and respects explicit input.effort', async t => {
  const sources: SmartRouteRecord['sources'] = [
    { ...ccA, effortLevel: 'low' },
    { ...ccB, effortLevel: 'max' },
    agy,
  ];
  const unpinned = await routeFixture(t, ['429', '429', 'ok'], sources);
  assert.equal(unpinned.run.status, 'completed');
  assert.deepEqual(unpinned.opens.map(o => o.effortLevel), ['low', 'max', 'high']);
  assert.equal(unpinned.run.effortLevel, 'high');

  const toLow = await routeFixture(t, ['429', 'ok'], [ccA, { ...ccB, effortLevel: 'low' }]);
  assert.equal(toLow.run.status, 'completed');
  assert.deepEqual(toLow.opens.map(o => o.effortLevel), ['high', 'low']);
  assert.equal(toLow.run.effortLevel, 'low');

  const pinned = await routeFixture(t, ['429', 'ok'], sources, { effort: 'medium' });
  assert.equal(pinned.run.status, 'completed');
  assert.deepEqual(pinned.opens.map(o => o.effortLevel), ['medium', 'medium']);
  assert.equal(pinned.run.effortLevel, 'medium');
});
