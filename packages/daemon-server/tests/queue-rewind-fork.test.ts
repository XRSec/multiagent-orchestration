/**
 * Purpose: Integration tests for Track T12 Queue Controls, Pre-Turn Workspace Snapshots, Dual-Option Rewind, and Conversation Fork.
 * Context: Exercises MbotDaemonService + createDaemonHttpServer + SSE stream against temp Git workspaces and controllable mock HarnessAdapters.
 * Exports/Usage: Executed via `node --test tests/queue-rewind-fork.test.ts`.
 * Prerequisites: Node >= 22.18.0, git CLI, @multiagent/agent-bridge/contracts, and ../src/index.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
  SteerFallbackReason,
} from '@multiagent/agent-bridge/contracts';
import {
  MbotDaemonService,
  createDaemonHttpServer,
  type ConversationQueueItem,
  type DaemonStreamEnvelope,
  type RewindCommitResult,
  type RewindPreviewResult,
} from '../src/index.ts';

type TurnEventInput<T = NormalizedTurnEvent> = T extends unknown ? Omit<T, 'seq'> : never;

interface PendingTurnControl {
  sessionId: string;
  partnerId: string;
  promptText: string;
  finish(replyText: string): void;
}

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSandbox(options: { withGit?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-t12-test-'));
  tempDirs.push(root);
  const partnersRootDir = path.join(root, 'partners');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  for (const spec of [
    { id: 'lead', name: 'Lead Partner' },
    { id: 'helper', name: 'Helper Partner' },
  ]) {
    const dir = path.join(partnersRootDir, spec.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        id: spec.id,
        name: spec.name,
        description: `${spec.name} desc`,
        modelTier: 'flash',
        nativeTools: ['read_file'],
        skills: [],
        mcpServers: [],
      }),
    );
    fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${spec.name}.\n`);
  }
  if (options.withGit) {
    execFileSync('git', ['init'], { cwd: workspaceDir });
    execFileSync('git', ['config', 'user.email', 'test@mbot.local'], { cwd: workspaceDir });
    execFileSync('git', ['config', 'user.name', 'MBot Test'], { cwd: workspaceDir });
    fs.writeFileSync(path.join(workspaceDir, 'tracked.txt'), 'initial-content\n');
    fs.writeFileSync(path.join(workspaceDir, 'to-delete.txt'), 'keep-me\n');
    fs.writeFileSync(path.join(workspaceDir, 'pre-dirty.txt'), 'clean-base\n');
    execFileSync('git', ['add', '.'], { cwd: workspaceDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: workspaceDir });
    // Unrelated pre-existing dirty and untracked files before any conversation turn
    fs.writeFileSync(path.join(workspaceDir, 'pre-dirty.txt'), 'user-unsaved-edit\n');
    fs.writeFileSync(path.join(workspaceDir, 'pre-untracked.txt'), 'user-notes\n');
  }
  return { root, partnersRootDir, workspaceDir };
}

function createRig(options: { steerOutcome?: 'injected' | 'fallback_queued'; steerReason?: SteerFallbackReason } = {}) {
  const pendingTurns: PendingTurnControl[] = [];
  const turnWaiters: Array<(t: PendingTurnControl) => void> = [];
  const steers: string[] = [];
  const closedSessionIds: string[] = [];
  const abortedSessionIds: string[] = [];
  let seq = 0;

  const makeAdapter = (harness: HarnessId): HarnessAdapter => ({
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      seq += 1;
      const sessionId = `sess_${harness}_${seq}`;
      const partnerId = request.artifact.partnerId;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let evSeq = 0;
      let turnSeq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      const emit = (ev: TurnEventInput) => {
        const full = { ...ev, seq: ++evSeq } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(full);
      };

      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId,
          harness,
          cwd: request.cwd,
          state,
          latestSeq: evSeq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async sendPrompt(input) {
          turnSeq += 1;
          const turnId = input.turnId ?? `turn_${sessionId}_${turnSeq}`;
          state = 'running';
          emit({ sessionId, turnId, partnerId, timestamp: new Date().toISOString(), kind: 'turn_started', promptText: input.text });
          const ctrl: PendingTurnControl = {
            sessionId,
            partnerId,
            promptText: input.text,
            finish(replyText: string) {
              if (state === 'closed') return;
              emit({ sessionId, turnId, partnerId, timestamp: new Date().toISOString(), kind: 'text_delta', delta: replyText });
              state = 'idle';
              emit({ sessionId, turnId, partnerId, timestamp: new Date().toISOString(), kind: 'turn_completed', stopReason: 'end_turn' });
            },
          };
          const waiter = turnWaiters.shift();
          if (waiter) waiter(ctrl);
          else pendingTurns.push(ctrl);
          return { turnId };
        },
        async steer(input) {
          steers.push(input.text);
          const outcome = options.steerOutcome ?? 'injected';
          if (outcome === 'fallback_queued') {
            return { outcome, reason: options.steerReason ?? 'INPUT_BOUNDARY_BUSY' };
          }
          return { outcome: 'injected' };
        },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {
          abortedSessionIds.push(sessionId);
          state = 'idle';
          emit({
            sessionId,
            turnId: `turn_${sessionId}_${turnSeq}`,
            partnerId,
            timestamp: new Date().toISOString(),
            kind: 'turn_error',
            code: 'ABORTED',
            message: 'Aborted by rewind',
          });
        },
        async close() {
          closedSessionIds.push(sessionId);
          state = 'closed';
          listeners.clear();
        },
      };
    },
  });

  return {
    adapters: { agy: makeAdapter('agy') },
    steers,
    closedSessionIds,
    abortedSessionIds,
    pendingTurns,
    nextTurn: (): Promise<PendingTurnControl> => {
      const ready = pendingTurns.shift();
      if (ready) return Promise.resolve(ready);
      return new Promise((resolve) => turnWaiters.push(resolve));
    },
  };
}

async function createTestServer(options: { withGit?: boolean; steerOutcome?: 'injected' | 'fallback_queued' } = {}) {
  const sandbox = createSandbox({ withGit: options.withGit });
  const rig = createRig({ steerOutcome: options.steerOutcome });
  const service = new MbotDaemonService({
    partnersRootDir: sandbox.partnersRootDir,
    workspaceRoot: sandbox.workspaceDir,
    stateDir: path.join(sandbox.root, '.mbot'),
    registerAgentsJson: 'none',
    adapters: rig.adapters,
    brokerMode: 'in-process',
  });
  const server = createDaemonHttpServer(service, { port: 0, closeFacadeOnStop: true });
  const addr = await server.start();
  cleanups.push(() => server.stop());
  const events: DaemonStreamEnvelope[] = [];
  const unsub = service.subscribeStream((env) => events.push(env));
  cleanups.push(async () => unsub());

  const api = async <T>(method: string, routePath: string, body?: unknown): Promise<{ status: number; json: { ok: boolean; data?: T; error?: { code: string; message: string } } }> => {
    const res = await fetch(`${addr.baseUrl}${routePath}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as { ok: boolean; data?: T; error?: { code: string; message: string } };
    return { status: res.status, json };
  };

  return { sandbox, rig, service, addr, events, api };
}

describe('Track T12 backend: Queue controls, Rewind & Fork', () => {
  it('supports queue list, edit, move, promote (inject & fallback), cancel, and emits queue_updated on enqueue/mutate/drain', async () => {
    const { sandbox, rig, service, events, api } = await createTestServer({ withGit: false, steerOutcome: 'injected' });
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Queue Test',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'lead', role: 'lead' }],
    });

    // Turn 1 starts and stays active
    await service.postMessage({ conversationId: conv.id, content: 'turn 1' });
    const turn1 = await rig.nextTurn();

    // Enqueue 3 messages while turn 1 is active
    await service.postMessage({ conversationId: conv.id, content: 'q-first' });
    await service.postMessage({ conversationId: conv.id, content: 'q-second' });
    await service.postMessage({ conversationId: conv.id, content: 'q-third' });

    const listRes = await api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${conv.id}/queue`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.data?.items.length, 3);
    assert.deepEqual(
      listRes.json.data?.items.map((i) => [i.recipientId, i.position, i.text]),
      [
        ['lead', 0, 'q-first'],
        ['lead', 1, 'q-second'],
        ['lead', 2, 'q-third'],
      ],
    );

    const [item1, item2, item3] = listRes.json.data!.items;

    // PATCH edit queued item 2
    const patchRes = await api<{ item: ConversationQueueItem; items: ConversationQueueItem[] }>(
      'PATCH',
      `/api/conversations/${conv.id}/queue/${item2.messageId}`,
      { recipientId: 'lead', text: 'q-second-edited' },
    );
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.data?.item.text, 'q-second-edited');
    assert.equal(patchRes.json.data?.items[1].text, 'q-second-edited');

    // MOVE item 3 to index 0
    const moveRes = await api<{ items: ConversationQueueItem[] }>(
      'POST',
      `/api/conversations/${conv.id}/queue/${item3.messageId}/move`,
      { recipientId: 'lead', newIndex: 0 },
    );
    assert.equal(moveRes.status, 200);
    assert.deepEqual(
      moveRes.json.data?.items.map((i) => i.text),
      ['q-third', 'q-first', 'q-second-edited'],
    );

    // PROMOTE item 3 to steer -> injected & removed from queue
    const promoteRes = await api<{ outcome: string; items: ConversationQueueItem[] }>(
      'POST',
      `/api/conversations/${conv.id}/queue/${item3.messageId}/promote`,
      { recipientId: 'lead' },
    );
    assert.equal(promoteRes.status, 200);
    assert.equal(promoteRes.json.data?.outcome, 'injected');
    assert.equal(rig.steers.length, 1);
    assert.match(rig.steers[0], /^q-third/);
    assert.deepEqual(promoteRes.json.data?.items.map((i) => i.text), ['q-first', 'q-second-edited']);

    // DELETE item 1
    const delRes = await api<{ cancelled: boolean; items: ConversationQueueItem[] }>(
      'DELETE',
      `/api/conversations/${conv.id}/queue/${item1.messageId}?recipientId=lead`,
    );
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.data?.cancelled, true);
    assert.deepEqual(delRes.json.data?.items.map((i) => i.text), ['q-second-edited']);

    // Finish turn 1 -> drains item 2 and emits queue_updated with empty items
    turn1.finish('reply 1');
    const turn2 = await rig.nextTurn();
    assert.match(turn2.promptText, /q-second-edited/);
    turn2.finish('reply 2');

    const queueEvents = events.filter((e) => e.payload.type === 'queue_updated');
    assert.ok(queueEvents.length >= 6, `Expected queue_updated events, got ${queueEvents.length}`);
    const lastQueueEvent = queueEvents[queueEvents.length - 1];
    assert.equal(lastQueueEvent.payload.type, 'queue_updated');
    if (lastQueueEvent.payload.type === 'queue_updated') {
      assert.equal(lastQueueEvent.payload.items.length, 0);
    }
  });

  it('captures pre-turn snapshots, enforces 409 SESSION_RUNNING, previews & restores files safely while preserving unrelated dirty files', async () => {
    const { sandbox, rig, service, events, api } = await createTestServer({ withGit: true });
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Rewind Test',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'lead', role: 'lead' }],
    });

    // Turn 1: edits tracked.txt and adds turn1-new.txt
    const post1 = await service.postMessage({ conversationId: conv.id, content: 'turn 1 prompt' });
    const turn1 = await rig.nextTurn();
    fs.writeFileSync(path.join(sandbox.workspaceDir, 'tracked.txt'), 'after-turn-1\n');
    fs.writeFileSync(path.join(sandbox.workspaceDir, 'turn1-new.txt'), 'turn-1-artifact\n');
    turn1.finish('turn 1 reply');
    await new Promise((r) => setTimeout(r, 20));

    // Turn 2: edits tracked.txt again, adds turn2-new.txt, deletes to-delete.txt
    const post2 = await service.postMessage({ conversationId: conv.id, content: 'turn 2 prompt' });
    const turn2 = await rig.nextTurn();
    fs.writeFileSync(path.join(sandbox.workspaceDir, 'tracked.txt'), 'after-turn-2\n');
    fs.writeFileSync(path.join(sandbox.workspaceDir, 'turn2-new.txt'), 'turn-2-artifact\n');
    fs.rmSync(path.join(sandbox.workspaceDir, 'to-delete.txt'), { force: true });

    // While turn 2 is still running, commitRewind without abortActive must return 409 SESSION_RUNNING
    const conflictRes = await api('POST', `/api/conversations/${conv.id}/rewind`, {
      targetMessageId: post2.userMessage.id,
      includeTarget: true,
      restoreFiles: true,
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.error?.code, 'SESSION_RUNNING');

    // Finish turn 2 cleanly
    turn2.finish('turn 2 reply');
    await new Promise((r) => setTimeout(r, 20));

    // Preview rewind to Turn 2 (includeTarget: true)
    const previewRes = await api<RewindPreviewResult>('POST', `/api/conversations/${conv.id}/rewind/preview`, {
      targetMessageId: post2.userMessage.id,
      includeTarget: true,
    });
    assert.equal(previewRes.status, 200);
    const preview = previewRes.json.data!;
    assert.equal(preview.canRestoreFiles, true);
    assert.equal(preview.messagesToRemove, 2); // post2 user + turn2 partner reply
    assert.equal(preview.draftText, 'turn 2 prompt');
    assert.deepEqual(preview.affectedFiles, [
      { path: 'to-delete.txt', status: 'deleted' },
      { path: 'tracked.txt', status: 'modified' },
      { path: 'turn2-new.txt', status: 'added' },
    ]);

    // First test chat-only rewind? Wait: let's test chat-only on a running turn 3 to also verify abortActive: true!
    const post3 = await service.postMessage({ conversationId: conv.id, content: 'turn 3 prompt' });
    await rig.nextTurn(); // turn 3 is actively running
    const chatOnlyRes = await api<RewindCommitResult>('POST', `/api/conversations/${conv.id}/rewind`, {
      targetMessageId: post3.userMessage.id,
      includeTarget: true,
      restoreFiles: false,
      abortActive: true,
    });
    assert.equal(chatOnlyRes.status, 200);
    assert.equal(chatOnlyRes.json.data?.removedCount, 2); // post3 + ABORTED error message
    assert.equal(service.listMessages({ conversationId: conv.id }).length, 4);
    assert.deepEqual(chatOnlyRes.json.data?.restoredFiles, []);
    // Files from turn 2 must still be on disk after chat-only rewind of turn 3
    assert.equal(fs.readFileSync(path.join(sandbox.workspaceDir, 'tracked.txt'), 'utf8'), 'after-turn-2\n');

    // Now test Chat + Restore Files rewind of Turn 2
    const beforeSessCount = rig.closedSessionIds.length;
    const restoreRes = await api<RewindCommitResult>('POST', `/api/conversations/${conv.id}/rewind`, {
      targetMessageId: post2.userMessage.id,
      includeTarget: true,
      restoreFiles: true,
    });
    assert.equal(restoreRes.status, 200);
    const committed = restoreRes.json.data!;
    assert.equal(committed.removedCount, 2);
    assert.equal(committed.draftText, 'turn 2 prompt');
    assert.deepEqual(committed.restoredFiles, ['to-delete.txt', 'tracked.txt', 'turn2-new.txt']);

    // Verify disk state: Turn 1 & unrelated dirty/untracked files preserved, Turn 2 edits reverted!
    assert.equal(fs.readFileSync(path.join(sandbox.workspaceDir, 'tracked.txt'), 'utf8'), 'after-turn-1\n');
    assert.equal(fs.readFileSync(path.join(sandbox.workspaceDir, 'to-delete.txt'), 'utf8'), 'keep-me\n');
    assert.equal(fs.existsSync(path.join(sandbox.workspaceDir, 'turn2-new.txt')), false);
    assert.equal(fs.readFileSync(path.join(sandbox.workspaceDir, 'turn1-new.txt'), 'utf8'), 'turn-1-artifact\n');
    assert.equal(fs.readFileSync(path.join(sandbox.workspaceDir, 'pre-dirty.txt'), 'utf8'), 'user-unsaved-edit\n');
    assert.equal(fs.readFileSync(path.join(sandbox.workspaceDir, 'pre-untracked.txt'), 'utf8'), 'user-notes\n');

    // Verify DB messages & physical session rotation
    const remainingMsgs = service.listMessages({ conversationId: conv.id });
    assert.equal(remainingMsgs.length, 2);
    assert.equal(remainingMsgs[0].id, post1.userMessage.id);
    assert.ok(rig.closedSessionIds.length >= beforeSessCount);
    assert.equal(service.store.getPartnerScopeSession(conv.id, null, 'lead')?.externalSessionId, undefined);

    // Verify SSE messages_rewound emitted
    const rewoundEv = events.find((e) => e.payload.type === 'messages_rewound' && e.payload.restoredFiles.length === 3);
    assert.ok(rewoundEv, 'Expected messages_rewound SSE event');
  });

  it('reports canRestoreFiles=false cleanly on non-Git workspace', async () => {
    const { sandbox, rig, service, api } = await createTestServer({ withGit: false });
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Non-Git',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'lead', role: 'lead' }],
    });
    const post1 = await service.postMessage({ conversationId: conv.id, content: 'hello' });
    const turn1 = await rig.nextTurn();
    turn1.finish('hi');
    await new Promise((r) => setTimeout(r, 20));

    const previewRes = await api<RewindPreviewResult>('POST', `/api/conversations/${conv.id}/rewind/preview`, {
      targetMessageId: post1.userMessage.id,
      includeTarget: true,
    });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.json.data?.canRestoreFiles, false);
    assert.ok(previewRes.json.data?.unavailableReason);
  });

  it('forks DM conversation up to targetMessageId copying messages, blackboard entries/digests, emitting conversation_upserted, and rejecting group forks', async () => {
    const { sandbox, rig, service, events, api } = await createTestServer({ withGit: true });
    const multiGroup = await service.createConversation({
      kind: 'group',
      title: 'Multi Group Disallowed',
      cwd: sandbox.workspaceDir,
      members: [
        { partnerId: 'lead', role: 'lead' },
        { partnerId: 'helper', role: 'specialist' },
      ],
    });
    const soloGroup = await service.createConversation({
      kind: 'group',
      title: 'Solo Group Disallowed',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'lead', role: 'lead' }],
    });
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Main Plan',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'lead', role: 'lead' }],
    });

    // Turn 1
    await service.postMessage({ conversationId: conv.id, content: 'step 1' });
    (await rig.nextTurn()).finish('step 1 done');
    await new Promise((r) => setTimeout(r, 20));

    // Turn 2
    await service.postMessage({ conversationId: conv.id, content: 'step 2' });
    (await rig.nextTurn()).finish('step 2 done');
    await new Promise((r) => setTimeout(r, 20));

    // Add a group digest
    service.createBlackboardDigest({ conversationId: conv.id, scopeType: 'group', content: 'Key architectural decision' });

    // Turn 3
    await service.postMessage({ conversationId: conv.id, content: 'step 3' });
    (await rig.nextTurn()).finish('step 3 done');
    await new Promise((r) => setTimeout(r, 20));

    await service.postMessage({ conversationId: multiGroup.id, content: '@lead ping' });
    (await rig.nextTurn()).finish('pong');
    const multiReject = await api<{ conversation: unknown }>('POST', `/api/conversations/${multiGroup.id}/fork`, {
      targetMessageId: service.listMessages({ conversationId: multiGroup.id })[0].id,
    });
    assert.equal(multiReject.status, 400);

    await service.postMessage({ conversationId: soloGroup.id, content: '@lead solo ping' });
    (await rig.nextTurn()).finish('solo pong');
    const soloReject = await api<{ conversation: unknown }>('POST', `/api/conversations/${soloGroup.id}/fork`, {
      targetMessageId: service.listMessages({ conversationId: soloGroup.id })[0].id,
    });
    assert.equal(soloReject.status, 400);

    const allMsgs = service.listMessages({ conversationId: conv.id });
    assert.equal(allMsgs.length, 6);
    const forkTarget = allMsgs[3]; // partner reply to step 2

    const forkRes = await api<{ conversation: { id: string; title: string; cwd: string; members: Array<{ partnerId: string }> } }>(
      'POST',
      `/api/conversations/${conv.id}/fork`,
      { targetMessageId: forkTarget.id },
    );
    assert.equal(forkRes.status, 201);
    const forked = forkRes.json.data!.conversation;
    assert.equal(forked.title, '分支 · Main Plan');
    assert.equal(forked.cwd, conv.cwd);
    assert.equal(forked.members.length, 1);

    const forkedMsgs = service.listMessages({ conversationId: forked.id });
    assert.equal(forkedMsgs.length, 4);
    assert.deepEqual(
      forkedMsgs.map((m) => m.content),
      ['step 1', 'step 1 done', 'step 2', 'step 2 done'],
    );

    const forkedBb = service.getConversationBlackboard(forked.id);
    assert.equal(forkedBb.digests.group.length, 1);
    assert.equal(forkedBb.digests.group[0].content, 'Key architectural decision');
    assert.equal(forkedBb.entries.length, 2);

    const upsertEv = events.find((e) => e.payload.type === 'conversation_upserted' && e.payload.conversation.id === forked.id);
    assert.ok(upsertEv, 'Expected conversation_upserted SSE event for forked conversation');
  });

  it('hydrates Turn-0 <epoch_handoff> on forked DM conversations (with and without distill entries) and excludes post-fork messages', async () => {
    const { sandbox, rig, service, api } = await createTestServer({ withGit: false });

    // 1) DM conversation with blackboard digests and entries: verify assembleOutboundPrompt on forked Turn 0
    const pinDm = await service.createConversation({
      kind: 'dm',
      title: 'Fork Handoff Pin DM',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'lead', role: 'lead' }],
    });
    await service.postMessage({ conversationId: pinDm.id, content: 'keep-alpha' });
    (await rig.nextTurn()).finish('reply-alpha');
    await new Promise((r) => setTimeout(r, 20));
    service.createBlackboardDigest({ conversationId: pinDm.id, scopeType: 'group', content: 'Pin: keep-alpha contract' });
    await service.postMessage({ conversationId: pinDm.id, content: 'drop-beta' });
    (await rig.nextTurn()).finish('reply-beta');
    await new Promise((r) => setTimeout(r, 20));

    const pinMsgs = service.listMessages({ conversationId: pinDm.id });
    const pinForkRes = await api<{ conversation: { id: string } }>('POST', `/api/conversations/${pinDm.id}/fork`, {
      targetMessageId: pinMsgs[1].id,
    });
    assert.equal(pinForkRes.status, 201);
    const forkedPinId = pinForkRes.json.data!.conversation.id;

    const pinTurn0Prompt = service.coordinator.blackboard.assembleOutboundPrompt({
      conversationId: forkedPinId,
      partnerId: 'lead',
      harness: 'agy',
      userText: 'continue from fork',
    });
    assert.match(pinTurn0Prompt, /<epoch_handoff\b[^>]*epoch_no="1"/);
    assert.match(pinTurn0Prompt, /keep-alpha/);
    assert.match(pinTurn0Prompt, /reply-alpha/);
    assert.match(pinTurn0Prompt, /Pin: keep-alpha contract/);
    assert.ok(!pinTurn0Prompt.includes('drop-beta'), 'Post-fork user message must not leak into forked handoff');
    assert.ok(!pinTurn0Prompt.includes('reply-beta'), 'Post-fork partner reply must not leak into forked handoff');

    // 2) Direct 1:1 conversation with distill_mode='off' (T82: always-on deterministic E-seq entries): verify real Turn 0 + Turn 1 delta
    const dmConv = await service.createConversation({
      kind: 'dm',
      title: 'Fork Handoff DM',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'lead', role: 'lead' }],
    });
    service.coordinator.sessionPool.blackboardStore.setConversationDistillMode(dmConv.id, 'off');
    await service.postMessage({ conversationId: dmConv.id, content: 'dm-surviving-question' });
    (await rig.nextTurn()).finish('dm-surviving-answer');
    await new Promise((r) => setTimeout(r, 20));
    await service.postMessage({ conversationId: dmConv.id, content: 'dm-excluded-future' });
    (await rig.nextTurn()).finish('dm-excluded-reply');
    await new Promise((r) => setTimeout(r, 20));

    const dmMsgs = service.listMessages({ conversationId: dmConv.id });
    assert.equal(service.getConversationBlackboard(dmConv.id).entries.length, 2);
    const dmForkRes = await api<{ conversation: { id: string } }>('POST', `/api/conversations/${dmConv.id}/fork`, {
      targetMessageId: dmMsgs[1].id,
    });
    assert.equal(dmForkRes.status, 201);
    const forkedDmId = dmForkRes.json.data!.conversation.id;

    await service.postMessage({ conversationId: forkedDmId, content: 'dm-fork-next-step' });
    const forkedTurn0 = await rig.nextTurn();
    assert.match(forkedTurn0.promptText, /<epoch_handoff\b[^>]*epoch_no="1"/);
    assert.match(forkedTurn0.promptText, /dm-surviving-question/);
    assert.match(forkedTurn0.promptText, /dm-surviving-answer/);
    assert.ok(!forkedTurn0.promptText.includes('dm-excluded-future'));
    assert.ok(!forkedTurn0.promptText.includes('dm-excluded-reply'));
    forkedTurn0.finish('dm-fork-reply-0');
    await new Promise((r) => setTimeout(r, 20));

    await service.postMessage({ conversationId: forkedDmId, content: 'dm-fork-turn-1' });
    const forkedTurn1 = await rig.nextTurn();
    assert.match(forkedTurn1.promptText, /<group_blackboard mode="delta"/);
    assert.ok(!forkedTurn1.promptText.includes('<epoch_handoff'), 'Turn 1 on fork must not repeat <epoch_handoff>');
    forkedTurn1.finish('dm-fork-reply-1');
  });

  it('re-hydrates Turn-0 <epoch_handoff> after rewind even with prior hydrated cursor and excludes truncated history', async () => {
    const { sandbox, rig, service, api } = await createTestServer({ withGit: false });
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Rewind Handoff Test',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'lead', role: 'lead' }],
    });

    await service.postMessage({ conversationId: conv.id, content: 'surviving-turn-1-msg' });
    (await rig.nextTurn()).finish('surviving-turn-1-reply');
    await new Promise((r) => setTimeout(r, 20));

    const post2 = await service.postMessage({ conversationId: conv.id, content: 'rewound-turn-2-msg' });
    (await rig.nextTurn()).finish('rewound-turn-2-reply');
    await new Promise((r) => setTimeout(r, 20));

    const bbStore = service.coordinator.sessionPool.blackboardStore;
    const preGroupEpoch = bbStore.getGroupLeaseEpoch(conv.id);
    // Simulate a hydrated cursor matching current group lease epoch with >0 tokens
    bbStore.upsertCursor({
      conversationId: conv.id,
      partnerId: 'lead',
      leaseEpoch: preGroupEpoch,
      estimatedTokens: 12_345,
      lastTurnAtMs: Date.now(),
    });

    const rewindRes = await api<RewindCommitResult>('POST', `/api/conversations/${conv.id}/rewind`, {
      targetMessageId: post2.userMessage.id,
      includeTarget: true,
      restoreFiles: false,
    });
    assert.equal(rewindRes.status, 200);
    assert.equal(rewindRes.json.data?.removedCount, 2);

    const postGroupEpoch = bbStore.getGroupLeaseEpoch(conv.id);
    const postCursor = bbStore.getCursor(conv.id, 'lead');
    assert.ok(postGroupEpoch > preGroupEpoch, 'Rewind must increment group lease epoch');
    assert.equal(postCursor?.estimatedTokens, 0, 'Rewind must reset cursor estimatedTokens to 0');
    assert.ok((postCursor?.leaseEpoch ?? 0) < postGroupEpoch, 'Cursor leaseEpoch must lag new group lease epoch');

    const nextPrompt = service.coordinator.blackboard.assembleOutboundPrompt({
      conversationId: conv.id,
      partnerId: 'lead',
      harness: 'agy',
      userText: 'post-rewind-retry',
    });
    assert.match(nextPrompt, /<epoch_handoff\b[^>]*epoch_no="1"/);
    assert.match(nextPrompt, /surviving-turn-1-msg/);
    assert.match(nextPrompt, /surviving-turn-1-reply/);
    assert.ok(!nextPrompt.includes('rewound-turn-2-msg'), 'Rewound user message must not appear in <epoch_handoff>');
    assert.ok(!nextPrompt.includes('rewound-turn-2-reply'), 'Rewound partner reply must not appear in <epoch_handoff>');

    // Also verify end-to-end physical session turn after another rewind receives <epoch_handoff>
    const post3 = await service.postMessage({ conversationId: conv.id, content: 'ephemeral-turn-msg' });
    (await rig.nextTurn()).finish('ephemeral-turn-reply');
    await new Promise((r) => setTimeout(r, 20));
    const rewind2Res = await api<RewindCommitResult>('POST', `/api/conversations/${conv.id}/rewind`, {
      targetMessageId: post3.userMessage.id,
      includeTarget: true,
      restoreFiles: false,
    });
    assert.equal(rewind2Res.status, 200);

    await service.postMessage({ conversationId: conv.id, content: 'fresh-session-after-rewind' });
    const freshTurn = await rig.nextTurn();
    assert.match(freshTurn.promptText, /<epoch_handoff\b[^>]*epoch_no="2"/);
    assert.match(freshTurn.promptText, /surviving-turn-1-msg/);
    assert.ok(!freshTurn.promptText.includes('ephemeral-turn-msg'));
    assert.ok(!freshTurn.promptText.includes('ephemeral-turn-reply'));
    freshTurn.finish('fresh-reply-ok');
  });

  it('supports promote fallback_queued when steer cannot inject and promoted when queue is paused without active turn', async () => {
    const { sandbox, rig, service, api } = await createTestServer({ withGit: false, steerOutcome: 'fallback_queued' });
    const conv = await service.createConversation({
      kind: 'dm',
      title: 'Promote Fallback',
      cwd: sandbox.workspaceDir,
      members: [{ partnerId: 'lead', role: 'lead' }],
    });
    await service.postMessage({ conversationId: conv.id, content: 'active turn' });
    const t1 = await rig.nextTurn();
    await service.postMessage({ conversationId: conv.id, content: 'queued-a' });
    await service.postMessage({ conversationId: conv.id, content: 'queued-b' });

    const q1 = (await api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${conv.id}/queue`)).json.data!.items;
    const promoteFallback = await api<{ outcome: string; items: ConversationQueueItem[] }>(
      'POST',
      `/api/conversations/${conv.id}/queue/${q1[1].messageId}/promote`,
      { recipientId: 'lead' },
    );
    assert.equal(promoteFallback.status, 200);
    assert.equal(promoteFallback.json.data?.outcome, 'fallback_queued');
    assert.equal(promoteFallback.json.data?.items[0].text, 'queued-b');
    assert.equal(promoteFallback.json.data?.items[0].deliveryMode, 'steer');

    t1.finish('done');
    const t2 = await rig.nextTurn();
    t2.finish('done2');
    const t3 = await rig.nextTurn();
    t3.finish('done3');

    // Now pause queue with no active turn and verify outcome === 'promoted'
    service.coordinator.sessionPool.orchestration.setQueuePaused(`${conv.id}::main::lead`, true);
    await service.postMessage({ conversationId: conv.id, content: 'paused-1' });
    await service.postMessage({ conversationId: conv.id, content: 'paused-2' });
    const qPaused = (await api<{ items: ConversationQueueItem[] }>('GET', `/api/conversations/${conv.id}/queue`)).json.data!.items;
    const promotePaused = await api<{ outcome: string; items: ConversationQueueItem[] }>(
      'POST',
      `/api/conversations/${conv.id}/queue/${qPaused[1].messageId}/promote`,
      { recipientId: 'lead' },
    );
    assert.equal(promotePaused.status, 200);
    assert.equal(promotePaused.json.data?.outcome, 'promoted');
    assert.equal(promotePaused.json.data?.items[0].text, 'paused-2');
    assert.equal(promotePaused.json.data?.items[0].deliveryMode, 'steer');
  });
});
