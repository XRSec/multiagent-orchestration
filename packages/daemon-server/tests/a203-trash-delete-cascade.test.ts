/**
 * Purpose: Regression suite for A-203 conversation move-to-trash, restore, permanent-delete/empty-trash, and routine delete/disable cascades.
 * Context: Verifies runtime teardown, companion/subagent/dispatch/verify-lock cleanup, SQLite cascades, workspace dir cleanup, and routine abort safety.
 * Exports/Usage: Run via `node --test --test-timeout=60000 packages/daemon-server/tests/a203-trash-delete-cascade.test.ts`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`), @multiagent/agent-bridge/contracts, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter, HarnessSessionHandle, NormalizedTurnEvent, OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import { createMbotDaemon, type ConversationRecord, type DaemonStreamEnvelope } from '../src/index.ts';
import { BrokerCompanionSessionRunner } from '../src/blackboard/companion-session-runner.ts';
import { CompanionDistillerService } from '../src/blackboard/companion-distiller.ts';
import { CompanionSessionStore } from '../src/blackboard/companion-session-store.ts';
import { DispatchJobStore } from '../src/blackboard/dispatch-job-store.ts';
import { threadScopeKey } from '../src/blackboard/thread-scope-helpers.ts';
import { PartnerMemoryStore } from '../src/blackboard/partner-memory-store.ts';
import { CallbackStore } from '../src/callbacks/callback-store.ts';
import { FederationStore } from '../src/federation/federation-store.ts';
import { PendingQueueStore } from '../src/db/pending-queue-store.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await Promise.resolve(cleanups.pop()?.());
});

function createSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a203-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnersRootDir, { recursive: true });
  return { root, stateDir, partnersRootDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createHangingAdapter(harness: 'agy' | 'claude-code') {
  const closedSessionIds: string[] = [];
  const abortedSessionIds: string[] = [];
  const openedRequests: OpenPartnerSessionRequest[] = [];
  let seqSeed = 0;
  const adapter: HarnessAdapter = {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      openedRequests.push(request);
      const sessionId = `hang_${harness}_${++seqSeed}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      let state: 'idle' | 'running' | 'closed' = 'idle';
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: request.artifact.partnerId, harness, cwd: request.cwd, state, latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId }) {
          const tid = turnId ?? 'turn_1';
          state = 'running';
          const ts = new Date().toISOString();
          for (const fn of [...listeners]) {
            fn({ kind: 'turn_started', sessionId, turnId: tid, partnerId: request.artifact.partnerId, timestamp: ts, promptText: 'hi', seq: ++seq } as NormalizedTurnEvent);
          }
          return { turnId: tid };
        },
        async steer() { return { outcome: 'fallback_queued', reason: 'INPUT_BOUNDARY_BUSY' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { state = 'idle'; abortedSessionIds.push(sessionId); },
        async close() { state = 'closed'; closedSessionIds.push(sessionId); listeners.clear(); },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      };
    },
  };
  return { adapter, closedSessionIds, abortedSessionIds, openedRequests };
}

function makeFakeBrokerClient(closedIds: string[]) {
  let seed = 0;
  const handles = new Map<string, { state: 'idle' | 'running' | 'closed'; listeners: Set<(ev: NormalizedTurnEvent) => void> }>();
  return {
    async openSession(req: { artifact: { partnerId: string; harness: 'agy' | 'claude-code'; snapshot: OpenPartnerSessionRequest['artifact']['snapshot'] }; cwd: string }) {
      const sessionId = `brk_${++seed}`;
      const entry: { state: 'idle' | 'running' | 'closed'; listeners: Set<(ev: NormalizedTurnEvent) => void> } = {
        state: 'idle', listeners: new Set<(ev: NormalizedTurnEvent) => void>(),
      };
      handles.set(sessionId, entry);
      let seq = 0;
      const emit = (ev: Omit<NormalizedTurnEvent, 'seq'>) => {
        const stamped = { ...ev, seq: ++seq } as NormalizedTurnEvent;
        for (const l of [...entry.listeners]) l(stamped);
      };
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: req.artifact.partnerId,
        harness: req.artifact.harness,
        snapshot: req.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: req.artifact.partnerId, harness: req.artifact.harness, cwd: req.cwd,
          state: entry.state, latestSeq: seq, runtimeEpochSha256: req.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId }: { turnId?: string; text: string }) {
          const tid = turnId ?? `t_${seq + 1}`;
          (entry as { state: 'idle' | 'running' | 'closed' }).state = 'running';
          queueMicrotask(() => {
            if (entry.state === 'closed') return;
            const ts = new Date().toISOString();
            emit({ kind: 'turn_started', sessionId, turnId: tid, partnerId: req.artifact.partnerId, timestamp: ts, promptText: 'p' } as NormalizedTurnEvent);
            emit({ kind: 'text_delta', sessionId, turnId: tid, partnerId: req.artifact.partnerId, timestamp: ts, delta: '{"fact":"ok","intent":"run","anchors":[]}' } as NormalizedTurnEvent);
            (entry as { state: 'idle' | 'running' | 'closed' }).state = 'idle';
            emit({ kind: 'turn_completed', sessionId, turnId: tid, partnerId: req.artifact.partnerId, timestamp: ts, stopReason: 'end_turn' } as NormalizedTurnEvent);
          });
          return { turnId: tid };
        },
        async steer() { return { outcome: 'injected' as const }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() { (entry as { state: 'idle' | 'running' | 'closed' }).state = 'idle'; },
        async close() { (entry as { state: 'idle' | 'running' | 'closed' }).state = 'closed'; closedIds.push(sessionId); entry.listeners.clear(); },
        subscribe(listener: (ev: NormalizedTurnEvent) => void) { entry.listeners.add(listener); return () => entry.listeners.delete(listener); },
      } as unknown as HarnessSessionHandle;
    },
    async listSessions() { return []; },
    async request() { return {}; },
    async attachSession() { throw new Error('not found'); },
  };
}

describe('A-203: Conversation & Routine Trash/Delete Cascades', () => {
  it('closes companion handles (root + thread-scoped) and forces GET /companion active=false on trashed convs', async () => {
    const sb = createSandbox();
    const closedCompanionIds: string[] = [];
    const fakeBroker = makeFakeBrokerClient(closedCompanionIds);
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir, seedOptionalBundled: false,
      adapters: { agy: createHangingAdapter('agy').adapter, 'claude-code': createHangingAdapter('claude-code').adapter },
      brokerMode: 'in-process', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    cleanups.push(() => daemon.stop({ shutdownSessions: true }));
    const addr = await daemon.start();

    const conv = await daemon.service.createConversation({
      id: 'conv_comp', kind: 'dm', title: 'Companion Conv', cwd: sb.root, agentMode: 'main-agent', defaultHarness: 'claude-code',
    });
    const sessionStore = new CompanionSessionStore(daemon.service.store.db);
    const runner = new BrokerCompanionSessionRunner({
      getBrokerClient: async () => fakeBroker as never,
      workspaceRoot: sb.root, stateDir: sb.stateDir, sessionStore,
    });
    const distiller = new CompanionDistillerService({ runner, sessionStore });

    // Open root + topic-encoded thread + :: legacy-style companion handles
    await runner.runTurn({ conversationId: conv.id, companionSessionId: null, prompt: 'root' });
    await runner.runTurn({ conversationId: threadScopeKey(conv.id, 'thr_1'), companionSessionId: null, prompt: 'thr1' });
    await runner.runTurn({ conversationId: `${conv.id}::thr_2`, companionSessionId: null, prompt: 'thr2' });
    assert.equal(runner.listLiveDaemonSessionIds().length, 3);

    // Confirm active before trash
    const beforeSnap = await (await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/companion`)).json() as { data: { active: boolean } };
    assert.equal(beforeSnap.data.active, true);

    await distiller.closeConversation(conv.id);
    assert.equal(runner.listLiveDaemonSessionIds().length, 0);
    assert.equal(closedCompanionIds.length, 3);

    // Re-open via direct runner call then trash conversation via facade (verifying GET /companion returns active=false)
    await runner.runTurn({ conversationId: conv.id, companionSessionId: null, prompt: 'again' });
    await daemon.service.updateConversation(conv.id, { trashed: true });
    const afterTrashSnap = await (await fetch(`${addr.baseUrl}/api/conversations/${conv.id}/companion`)).json() as { data: { active: boolean } };
    assert.equal(afterTrashSnap.data.active, false);

    // Verify permanent delete wipes root, ::, AND topic_ companion_sessions rows
    const cascadeRes = daemon.service.store.deleteConversationCascade(conv.id);
    assert.equal(cascadeRes.mode, 'permanent');
    assert.equal(sessionStore.listAll().length, 0);
  });

  it('aborts active/idle managed harnesses, cancels dispatch jobs/leases/questions, cascades sourceGroupId & disables bound routines on move-to-trash + restores children', async () => {
    const sb = createSandbox();
    const rigAgy = createHangingAdapter('agy');
    const rigClaude = createHangingAdapter('claude-code');
    const brokerClosedIds: string[] = [];
    const fakeBroker = makeFakeBrokerClient(brokerClosedIds);

    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir, seedOptionalBundled: false,
      adapters: { agy: rigAgy.adapter, 'claude-code': rigClaude.adapter },
      brokerMode: 'in-process', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    cleanups.push(() => daemon.stop({ shutdownSessions: true }));

    // Wire fake broker for managedHarnessManager
    (daemon.service.sessionPool as unknown as { ensureBrokerClient: () => Promise<unknown> }).ensureBrokerClient = async () => fakeBroker;
    // Actually use hanging adapter via fake broker that stays running for active run test
    const hangingBroker = {
      ...fakeBroker,
      async openSession(req: OpenPartnerSessionRequest) {
        return rigClaude.adapter.openSession(req);
      },
    };
    (daemon.service.sessionPool as unknown as { ensureBrokerClient: () => Promise<unknown> }).ensureBrokerClient = async () => hangingBroker;

    for (const id of ['lead', 'coder']) {
      const dir = path.join(sb.partnersRootDir, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
        id, name: id, description: id, defaultHarness: 'claude-code', modelTier: 'inherit', nativeTools: [], skills: [], mcpServers: [],
      }));
      fs.writeFileSync(path.join(dir, 'SOUL.md'), `# ${id}\n`);
    }
    await daemon.service.reloadPartners();

    const parentGroup = await daemon.service.createConversation({
      id: 'conv_group_parent', kind: 'group', title: 'Parent Group', cwd: sb.root,
      members: [{ partnerId: 'lead', role: 'lead' }, { partnerId: 'coder', role: 'specialist' }],
    });
    const hiddenChild = await daemon.service.createConversation({
      id: 'conv_hidden_child', kind: 'dm', title: 'Hidden Child', cwd: sb.root,
      members: [{ partnerId: 'coder', role: 'lead' }],
      meta: { sourceGroupId: parentGroup.id, hiddenInSidebar: true },
    });
    const otherConv = await daemon.service.createConversation({
      id: 'conv_other_active', kind: 'group', title: 'Other Group', cwd: sb.root,
      members: [{ partnerId: 'lead', role: 'lead' }, { partnerId: 'coder', role: 'specialist' }],
    });

    // Bind a routine to parentGroup AND point a persistent routine's autoConversationId to parentGroup
    const boundRoutine = daemon.service.createRoutine({
      id: 'rtn_bound_parent', name: 'Bound Routine', partnerId: 'lead', conversationId: parentGroup.id,
      prompt: 'Ping', scheduleKind: 'interval', intervalMs: 60_000, enabled: true,
    });
    const persistentRoutine = daemon.service.createRoutine({
      id: 'rtn_pers_parent', name: 'Persistent Routine', partnerId: 'lead', conversationId: '',
      runMode: 'persistent', prompt: 'Ping', scheduleKind: 'interval', intervalMs: 60_000, enabled: true,
    });
    daemon.service.updateRoutine(persistentRoutine.id, { autoConversationId: parentGroup.id });

    // Create active dispatch job on parentGroup holding write-lease on 'src/app.ts' + pending worker question + verify lock
    const bridgeParent = daemon.service.dispatchQueueService.createToolBridge({
      conversationId: parentGroup.id, threadId: null, partnerId: 'lead',
    });
    const bridgeOther = daemon.service.dispatchQueueService.createToolBridge({
      conversationId: otherConv.id, threadId: null, partnerId: 'lead',
    });

    const dispatchedParent = await bridgeParent.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['src/app.ts'], title: 'Edit app', brief: 'Update src/app.ts',
    });
    const parentJobId = String(dispatchedParent.jobId);
    const parentRunId = String(dispatchedParent.runId);
    await bridgeParent.askLead({ jobId: parentJobId, question: 'Need confirm?' });
    const lockRes = await bridgeParent.acquireVerifyLock({ label: 'parent-verify' });
    assert.equal(lockRes.acquired, true);

    // Other conversation attempts overlapping write on same cwd & path -> blocked_by_conflict!
    const dispatchedOther = await bridgeOther.dispatchJob({
      target: 'lead-code', mode: 'write', writePaths: ['src/app.ts'], title: 'Other Edit', brief: 'Blocked until parent trashed',
    });
    assert.equal(dispatchedOther.status, 'blocked_by_conflict');

    // Enqueue pending queue item + wake session on hidden child
    const pendingQueue = new PendingQueueStore(daemon.service.store.db);
    const childScope = `${hiddenChild.id}::main::coder`;
    pendingQueue.replaceScopeQueue(childScope, [{
      messageId: 'qm_1', senderId: 'user', recipientId: childScope, text: 'hello', deliveryMode: 'queue',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }]);

    const events: DaemonStreamEnvelope[] = [];
    const unsub = daemon.service.subscribeStream((env) => events.push(env));

    // Move parentGroup to trash!
    const trashResult = await daemon.service.deleteConversation(parentGroup.id, { permanent: false });
    assert.equal(trashResult.mode, 'trashed');

    // 1. Managed harness aborted & SSE emitted
    const abortedRun = daemon.service.getManagedHarness(parentRunId);
    assert.equal(abortedRun?.status, 'aborted');
    assert.ok(events.some((e) => e.payload.type === 'managed_harness_updated' && e.payload.run.runId === parentRunId && e.payload.run.status === 'aborted'));

    // 2. Dispatch job cancelled, worker question dismissed, verify lock released, and otherConv job unblocked!
    const jobStore = new DispatchJobStore(daemon.service.store.db);
    assert.equal(jobStore.getJob(parentJobId)?.status, 'cancelled');
    assert.equal(jobStore.listQuestions(parentGroup.id, 'pending').length, 0);
    assert.equal(jobStore.listActiveJobsByCwd(sb.root).some((j) => j.conversationId === parentGroup.id), false);
    assert.equal(daemon.service.getConversationDispatchJobs(otherConv.id).verifyLock?.locked, false);
    assert.equal(jobStore.getJob(String(dispatchedOther.jobId))?.status, 'running');

    // 3. Guard prevents spawning new managed harness on trashed conversation
    await assert.rejects(
      () => daemon.service.spawnManagedHarness({ parentConversationId: parentGroup.id, parentPartnerId: 'lead', role: 'worker', prompt: 'blocked' }),
      /trashed/i,
    );

    // 4. Bound routine disabled immediately & persistent autoConversationId cleared
    const updatedBound = daemon.service.listRoutines().find((r) => r.id === boundRoutine.id);
    const updatedPers = daemon.service.listRoutines().find((r) => r.id === persistentRoutine.id);
    assert.equal(updatedBound?.enabled, false);
    assert.equal(updatedBound?.nextRunAt, undefined);
    assert.equal(updatedPers?.autoConversationId, null);

    // 5. Hidden sourceGroupId child was cascade-trashed & pending queue cleared
    assert.ok(daemon.service.getConversation(hiddenChild.id)?.trashedAt);
    assert.equal(pendingQueue.listScope(childScope).length, 0);

    // 6. Restore parentGroup -> hiddenChild also restored!
    await daemon.service.updateConversation(parentGroup.id, { trashed: false });
    assert.equal(daemon.service.getConversation(parentGroup.id)?.trashedAt, null);
    assert.equal(daemon.service.getConversation(hiddenChild.id)?.trashedAt, null);
    unsub();
  });

  it('permanent-delete & empty-trash cascade sourceGroupId children, clean callbacks/federation/memories, and safely remove workspace & empty groups dirs', async () => {
    const sb = createSandbox();
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir, seedOptionalBundled: false,
      adapters: { agy: createHangingAdapter('agy').adapter, 'claude-code': createHangingAdapter('claude-code').adapter },
      brokerMode: 'in-process', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    cleanups.push(() => daemon.stop({ shutdownSessions: true }));

    const parent = await daemon.service.createConversation({
      id: 'conv_perm_group', kind: 'group', title: 'Perm Group', cwd: sb.root,
      members: [{ partnerId: 'default', role: 'lead' }],
    });
    const child = await daemon.service.createConversation({
      id: 'conv_perm_child', kind: 'dm', title: 'Perm Child', cwd: sb.root,
      members: [{ partnerId: 'default', role: 'lead' }],
      meta: { sourceGroupId: parent.id, hiddenInSidebar: true },
    });

    // Dedicated workspace dir + groups dir for parent, plus an outside sentinel dir that MUST survive
    const groupWsDir = path.join(sb.stateDir, 'workspaces', 'groups', parent.id);
    fs.mkdirSync(groupWsDir, { recursive: true });
    fs.writeFileSync(path.join(groupWsDir, 'scratch.txt'), 'temp', 'utf8');
    const groupMemDir = path.join(sb.stateDir, 'groups', parent.id);
    fs.mkdirSync(groupMemDir, { recursive: true });
    const outsideSentinel = path.join(sb.stateDir, 'workspaces', 'outside-keep');
    fs.mkdirSync(outsideSentinel, { recursive: true });

    // Seed task_callbacks, federated_rooms/peers/agents/invites, partner_memories
    const cbStore = new CallbackStore(daemon.service.store.db);
    cbStore.createCallback({
      targetKind: 'conversation', conversationId: parent.id, threadId: null, runId: null,
      triggerMessageId: 'm1', partnerIds: ['default'], channelId: 'ch1', channelKind: 'feishu', options: { channel: 'feishu:ch1' }, label: null,
    });
    const fedStore = new FederationStore({ db: daemon.service.store.db });
    const room = fedStore.ensureHostRoom({
      roomId: 'room_1', conversationId: parent.id, hostNodeId: 'node_1', hostPublicKeyPem: 'pem',
    });
    fedStore.upsertPeer({ roomId: room.roomId, peerNodeId: 'peer_1', displayName: 'Peer', nodeAlias: 'p1', publicKeyPem: 'pem2' });
    fedStore.upsertMountedAgents(room.roomId, 'peer_1', [{ partnerId: 'p_remote', name: 'Remote' }]);
    fedStore.createInvite({ roomId: room.roomId, conversationId: parent.id });

    const memStore = new PartnerMemoryStore(daemon.service.store.db);
    const dmMemory = memStore.upsertMemory({
      partnerId: 'default', scopeKind: 'dm', category: 'fact', keySlug: 'user-pref',
      content: 'Prefers concise diffs', sourceConversationId: parent.id,
    });

    await daemon.service.deleteConversation(parent.id, { permanent: true });

    assert.equal(daemon.service.getConversation(parent.id), undefined);
    assert.equal(daemon.service.getConversation(child.id), undefined);
    assert.equal(fs.existsSync(groupWsDir), false);
    assert.equal(fs.existsSync(groupMemDir), false);
    assert.equal(fs.existsSync(outsideSentinel), true);
    assert.equal(fedStore.getRoomByConversationId(parent.id), undefined);
    assert.equal(fedStore.listPeers(room.roomId, { includeKicked: true }).length, 0);
    assert.equal(fedStore.listMountedAgents(room.roomId).length, 0);
    assert.equal(fedStore.listInvites(room.roomId).length, 0);
    const cbCount = (daemon.service.store.db.prepare('SELECT COUNT(*) AS cnt FROM task_callbacks WHERE conversation_id = ?').get(parent.id) as { cnt: number }).cnt;
    assert.equal(cbCount, 0);

    // Partner memory preserved with sourceConversationId cleared to null
    const preservedMem = memStore.getById(dmMemory.id);
    assert.ok(preservedMem);
    assert.equal(preservedMem.sourceConversationId, null);

    // Empty Trash when parent & child are both in trash must not throw
    const p2 = await daemon.service.createConversation({
      id: 'conv_trash_p2', kind: 'group', title: 'Trash P2', cwd: sb.root,
      members: [{ partnerId: 'default', role: 'lead' }],
    });
    const c2 = await daemon.service.createConversation({
      id: 'conv_trash_c2', kind: 'dm', title: 'Trash C2', cwd: sb.root,
      members: [{ partnerId: 'default', role: 'lead' }],
      meta: { sourceGroupId: p2.id, hiddenInSidebar: true },
    });
    await daemon.service.deleteConversation(p2.id, { permanent: false });
    const emptied = await daemon.service.emptyConversationTrash();
    assert.equal(emptied.purgedCount, 2);
    assert.deepEqual([...emptied.purgedIds].sort(), [c2.id, p2.id].sort());
  });

  it('deleteRoutine aborts in-flight script without throwing Routine not found and trashes only routine-owned conversations', async () => {
    const sb = createSandbox();
    const daemon = createMbotDaemon({
      host: '127.0.0.1', port: 0, dbPath: sb.dbPath, stateDir: sb.stateDir,
      workspaceRoot: sb.root, partnersRootDir: sb.partnersRootDir, seedOptionalBundled: false,
      adapters: { agy: createHangingAdapter('agy').adapter, 'claude-code': createHangingAdapter('claude-code').adapter },
      brokerMode: 'in-process', autoStartScheduler: false, sseKeepaliveMs: 0,
    });
    cleanups.push(() => daemon.stop({ shutdownSessions: true }));
    const addr = await daemon.start();

    const userGroup = await daemon.service.createConversation({
      id: 'conv_user_owned', kind: 'group', title: 'User Group', cwd: sb.root,
      members: [{ partnerId: 'default', role: 'lead' }],
    });
    const routineOwned = await daemon.service.createConversation({
      id: 'conv_rtn_owned', kind: 'dm', title: 'Routine DM', cwd: sb.root,
      members: [{ partnerId: 'default', role: 'lead' }],
      origin: 'routine', initiatorId: 'rtn_del_script',
    });

    const scriptRoutine = daemon.service.createRoutine({
      id: 'rtn_del_script', name: 'Slow Script', partnerId: 'default', conversationId: userGroup.id,
      executionMode: 'script', scriptConfig: { command: 'sleep 5', timeoutMs: 10_000, escalateOnNonZero: true },
      prompt: 'Alert', scheduleKind: 'interval', intervalMs: 60_000, enabled: true,
    });
    daemon.service.updateRoutine(scriptRoutine.id, { autoConversationId: routineOwned.id });

    // Start script in background, then delete routine via HTTP DELETE /api/routines/:id
    const runPromise = daemon.service.triggerRoutineNow(scriptRoutine.id);
    await new Promise((r) => setTimeout(r, 40));

    const delRes = await fetch(`${addr.baseUrl}/api/routines/${scriptRoutine.id}`, { method: 'DELETE' });
    const delBody = await delRes.text();
    assert.equal(delRes.status, 200, `Unexpected status ${delRes.status}: ${delBody}`);
    assert.deepEqual((JSON.parse(delBody) as { data: { deleted: boolean } }).data, { deleted: true });

    // In-flight triggerRoutineNow must settle cleanly without throwing "Routine not found"
    const settled = await runPromise;
    assert.equal(settled.suppressedIdle, false);

    // Routine-owned conversation soft-trashed; user-owned bound conversation untouched!
    assert.ok(daemon.service.getConversation(routineOwned.id)?.trashedAt);
    assert.equal(daemon.service.getConversation(userGroup.id)?.trashedAt, null);

    // Disable while in-flight also aborts cleanly
    const disableRoutine = daemon.service.createRoutine({
      id: 'rtn_disable_script', name: 'Disable Script', partnerId: 'default', conversationId: userGroup.id,
      executionMode: 'script', scriptConfig: { command: 'sleep 5', timeoutMs: 10_000, escalateOnNonZero: true },
      prompt: 'Alert', scheduleKind: 'interval', intervalMs: 60_000, enabled: true,
    });
    const disableRunPromise = daemon.service.triggerRoutineNow(disableRoutine.id);
    await new Promise((r) => setTimeout(r, 40));
    daemon.service.updateRoutine(disableRoutine.id, { enabled: false });
    const disableSettled = await disableRunPromise;
    assert.equal(disableSettled.suppressedIdle, false);
    assert.equal(daemon.service.listRoutines().find((r) => r.id === disableRoutine.id)?.enabled, false);
  });
});
