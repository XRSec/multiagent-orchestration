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
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { TurnSnapshotStore } from '../src/db/turn-snapshot-store.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { ConversationHistoryService, type ConversationHistoryServiceOptions } from '../src/orchestrator/conversation-history-service.ts';
import { ManagedHarnessManager } from '../src/orchestrator/managed-harness-manager.ts';
import type { ManagedHarnessRunRecord, SmartRouteRecord } from '../src/contracts.ts';

function database(t: TestContext) {
  const store = new DaemonSqliteStore(':memory:');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-route-'));
  t.after(() => { store.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  const now = new Date().toISOString();
  const conversationId = 'parent';
  store.createConversation({ id: conversationId, title: 'Parent', kind: 'dm', cwd, keepAlive: false, replyMode: 'all',
    members: [{ conversationId, partnerId: 'lead', role: 'lead', harness: 'claude-code', position: 0, lastSeenSeq: 0 }],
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

async function routeFixture(t: TestContext, outcomes: string[], sources: SmartRouteRecord['sources'] = [ccA, ccB, agy]) {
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
    getBrokerClient: async () => broker, onRunSettled: run => settled.push(run),
    emitStreamEvent(ev) {
      if (ev.payload.type === 'managed_harness_updated') updates.push(ev.payload.run);
      return { seq: 1, timestamp: new Date().toISOString(), ...ev };
    } });
  t.after(() => manager.closeAll({ shutdownSessions: true }));
  const run = await manager.spawnManagedHarness({ parentConversationId: conversationId, parentPartnerId: 'lead',
    prompt: 'keep this prompt', routeId: route.id, wait: true, timeoutMs: 2000 });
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
