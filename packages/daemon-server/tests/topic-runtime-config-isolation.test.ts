/** Purpose: Verify topic overrides against live local HTTP and in-process adapter doubles.
 * Context: One group, two topics and three independently reusable engine sessions.
 * Usage: node --test tests/topic-runtime-config-isolation.test.ts */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HarnessAdapter, HarnessId, HarnessSessionHandle, NormalizedTurnEvent,
  OpenPartnerSessionRequest, SessionRuntimeConfigPatch } from '@multiagent/agent-bridge/contracts';
import { createMbotDaemon, type TopicThreadRecord } from '../src/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { getThreadRuntimeConfig, resolveScopedRuntimeConfig } from '../src/db/thread-runtime-config-store.ts';

interface RecordedSession {
  readonly sessionId: string;
  readonly partnerId: string;
  readonly request: OpenPartnerSessionRequest;
  readonly patches: SessionRuntimeConfigPatch[];
  readonly prompts: string[];
  readonly steers: string[];
  state: 'idle' | 'running' | 'closed';
  completeLast?: (reply: string) => void;
}

function createRig(options?: { holdPartner?: (partnerId: string) => boolean }) {
  const sessions: RecordedSession[] = [];
  let seq = 0;

  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `sess_${harness}_${++seq}`;
      const rec: RecordedSession = {
        sessionId,
        partnerId: request.artifact.partnerId,
        request, patches: [],
        prompts: [],
        steers: [],
        state: 'idle',
      };
      sessions.push(rec);
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      const emit = (ev: Record<string, unknown>) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: rec.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: rec.partnerId, harness, cwd: request.cwd,
          state: rec.state, latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId, text }) {
          const tid = turnId ?? `turn_${++turnSeq}`;
          rec.prompts.push(text);
          rec.state = 'running';
          const finish = (reply: string) => {
            if (rec.state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: rec.partnerId, timestamp: ts, delta: reply });
            rec.state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: rec.partnerId, timestamp: ts, stopReason: 'end_turn' });
          };
          rec.completeLast = finish;
          queueMicrotask(() => {
            if (rec.state === 'closed') return;
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: rec.partnerId, timestamp: new Date().toISOString(), promptText: text });
            if (options?.holdPartner?.(rec.partnerId)) return;
            finish(`[${rec.partnerId}] ok`);
          });
          return { turnId: tid };
        },
        async steer({ text }) {
          if (rec.state !== 'running') return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' };
          rec.steers.push(text);
          return { outcome: 'injected' };
        },
        async respondPermission() {},
        async updateSessionConfig(patch) { rec.patches.push(patch); },
        async abort() { rec.state = 'idle'; },
        async close() { rec.state = 'closed'; listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  });

  return { sessions, adapters: { agy: makeAdapter('agy'), 'claude-code': makeAdapter('claude-code') } };
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const main = { harness: 'agy', modelOverride: 'gemini-4-neon', effortLevel: 'high', permissionMode: 'default' } as const;
const cc = { harness: 'claude-code', modelOverride: 'claude-sonnet-4-6[1m]', effortLevel: 'medium', ultracode: true } as const;

async function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'topic-model-'));
  const stateDir = path.join(root, 'state');
  const partnersRootDir = path.join(root, 'partners');
  const dbPath = path.join(stateDir, 'daemon.sqlite');
  fs.mkdirSync(partnersRootDir, { recursive: true });
  const rig = createRig();
  const daemon = createMbotDaemon({ host: '127.0.0.1', port: 0, dbPath, stateDir, workspaceRoot: root,
    partnersRootDir, adapters: rig.adapters, brokerMode: 'in-process', autoStartScheduler: false, sseKeepaliveMs: 0 });
  t.after(async () => { await daemon.stop({ shutdownSessions: true }); fs.rmSync(root, { recursive: true, force: true }); });
  const { baseUrl } = await daemon.start();
  const { service } = daemon;
  const { store, sessionPool } = service;
  await service.createConversation({ id: 'group', kind: 'group', title: 'Topics', cwd: root, replyMode: 'lead',
    members: [{ partnerId: 'default', role: 'lead', harness: 'agy' }], ...main });
  const rootMessage = service.coordinator.appendChatMessage({ conversationId: 'group', senderKind: 'user', senderId: 'human', content: 'root' }).message;
  for (const id of ['a', 'b']) service.createThread({ id, conversationId: 'group', threadRootId: rootMessage.id, title: id });
  const patch = async (body: unknown, topic = 'a', group = 'group') => {
    const res = await fetch(`${baseUrl}/api/conversations/${group}/threads/${topic}/runtime-config`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json() as { data?: TopicThreadRecord }).data };
  };
  const post = async (threadId: string | null, overrides = {}) => {
    await service.postMessage({ conversationId: 'group', threadId, content: 'hello', ...overrides });
    await waitUntil(() => !sessionPool.listActiveTurnSnapshots('group').length, 'turn settled');
  };
  const live = (threadId: string | null) => sessionPool.listConversationSessions('group').find(s => s.threadId === threadId);
  const epoch = (threadId: string | null) => service.coordinator.blackboard.epochStore.getActiveEpoch('group', 'default', threadId);
  return { rig, service, patch, post, live, epoch, store, dbPath };
}

test('PATCH persists sparse topic overrides, checks ownership and cleans up on deletion', async t => {
  const { patch, store, dbPath, service } = await fixture(t);
  const result = await patch(cc);
  assert.equal(result.status, 200);
  assert.equal(result.data?.runtimeConfig?.modelOverride, cc.modelOverride);
  assert.equal(result.data?.runtimeConfig?.permissionMode, undefined);
  assert.equal(resolveScopedRuntimeConfig(store, 'group', 'a')?.permissionMode, main.permissionMode);
  assert.deepEqual(service.listThreads('group').find(row => row.id === 'a'), result.data);
  const reopened = new DaemonSqliteStore(dbPath);
  try { assert.deepEqual(reopened.getThread('a'), result.data); } finally { reopened.close(); }
  await service.createConversation({ id: 'other', kind: 'group', title: 'Other', members: [{ partnerId: 'default', role: 'lead' }], cwd: store.getConversation('group')!.cwd });
  assert.equal((await patch(main, 'a', 'other')).status, 404);
  assert.equal((await patch(main, 'unknown')).status, 404);
  assert.equal((await patch(main, 'a', 'missing')).status, 404);
  assert.equal((await patch({ effortLevel: 'bogus' })).status, 400);
  assert.deepEqual(store.getThread('a'), result.data);
  store.deleteConversationCascade('group');
  assert.equal(getThreadRuntimeConfig(store.db, 'a'), undefined);
});

test('switch and reset affect only topic A sessions, external bindings, epochs and model controls', async t => {
  const { rig, post, patch, live, epoch, store } = await fixture(t);
  for (const id of [null, 'b', 'a']) await post(id);
  const mainSession = live(null)!;
  const sibling = live('b')!;
  assert.ok(mainSession && sibling && live('a'));
  const peers = [null, 'b'].map(id => store.getPartnerScopeSession('group', id, 'default'));
  const epochs = [epoch(null), epoch('b')];
  const original = store.getConversation('group')!;
  const previousA = epoch('a')!;
  assert.equal((await patch(cc)).status, 200);
  assert.equal(live('a'), undefined);
  assert.equal(epoch('a')!.epochNo, previousA.epochNo + 1);
  assert.deepEqual([epoch(null), epoch('b')], epochs);
  assert.deepEqual([null, 'b'].map(id => store.getPartnerScopeSession('group', id, 'default')), peers);
  assert.equal(store.getThread('b')?.runtimeConfig, undefined);
  assert.deepEqual(store.getConversationRuntimeConfig('group'), original.runtimeConfig);
  assert.deepEqual(store.getConversation('group')!.members.map(m => m.harness), ['agy']);
  await post('a');
  const current = live('a')!;
  assert.equal(current.harness, 'claude-code');
  const recorded = rig.sessions.find(s => s.sessionId === current.handle.sessionId)!;
  assert.equal(recorded.request.modelOverride, cc.modelOverride);
  assert.equal(recorded.request.effortLevel, 'medium');
  assert.equal(recorded.request.ultracode, true);
  assert.equal((await patch({ effortLevel: 'high', ultracode: false })).status, 200);
  assert.deepEqual(recorded.patches.at(-1), { effortLevel: 'high', ultracode: false });
  await post(null);
  await post('b');
  assert.equal(live('a'), current);
  assert.equal(live(null), mainSession);
  assert.equal(live('b'), sibling);
  assert.equal((await patch({ modelOverride: null })).data?.runtimeConfig, undefined);
  assert.deepEqual(resolveScopedRuntimeConfig(store, 'group', 'a'), original.runtimeConfig);
  await post('a');
  assert.equal(live('a')?.harness, 'agy');
  assert.equal(live('a')?.modelOverride, main.modelOverride);
  assert.equal(live(null), mainSession);
  assert.equal(live('b'), sibling);
  assert.ok(rig.sessions.slice(0, 2).every(s => !s.patches.length && s.state === 'idle'));
});

test('postMessage applies an inline model only in its topic and rejects invalid threads before writing', async t => {
  const { post, live, store, patch } = await fixture(t);
  const original = store.getConversationRuntimeConfig('group');
  await post('a', { modelOverride: cc.modelOverride });
  assert.equal(live('a')?.harness, 'claude-code');
  assert.equal(store.getThread('a')?.runtimeConfig?.modelOverride, cc.modelOverride);
  assert.equal(store.getThread('b')?.runtimeConfig, undefined);
  await assert.rejects(post('missing', main), /not found/i);
  assert.deepEqual(store.getConversationRuntimeConfig('group'), original);
  assert.equal((await patch({ effortLevel: 'low' }, 'b')).status, 200);
  assert.equal(store.getThread('b')?.runtimeConfig?.modelOverride, undefined);
  assert.equal(resolveScopedRuntimeConfig(store, 'group', 'b')?.modelOverride, main.modelOverride);
});


test('main updates flow to followers but leave an independently pinned topic running', async t => {
  const { patch, service, live, post, store, rig } = await fixture(t);
  await patch(cc);
  await post('a');
  await post('b');
  const pinned = live('a')!;
  const follower = live('b')!;
  await service.updateConversationRuntimeConfig('group', { modelOverride: 'gemini-4-neon-high', effortLevel: 'low' });
  assert.equal(live('a'), pinned);
  assert.equal(rig.sessions.find(s => s.sessionId === pinned.handle.sessionId)?.patches.length, 0);
  assert.equal(resolveScopedRuntimeConfig(store, 'group', 'b')?.modelOverride, 'gemini-4-neon-high');
  assert.equal(rig.sessions.find(s => s.sessionId === follower.handle.sessionId)?.patches.at(-1)?.effortLevel, 'low');
  assert.equal(store.getThread('b')?.runtimeConfig, undefined);
});
