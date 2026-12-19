/**
 * Purpose: Unit & integration tests for Track T177 (A-128) blackboard guards, source-session parent sync, and scoped callbacks.
 * Context: Verifies affair-hygiene-guard, GroupAffairsStore anti-overwrite/dedupe, WorkflowBlackboardService/Facade parent sync, and CallbackService scoped gates.
 * Exports/Usage: Executed via `node --test --test-timeout=60000 packages/daemon-server/tests/t177-blackboard-hygiene-and-scoped-callbacks.test.ts`.
 * Prerequisites: Node >= 22.18.0 (node:test, node:assert/strict, node:sqlite, node:http).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import type {
  HarnessAdapter,
  HarnessId,
  HarnessSessionHandle,
  NormalizedTurnEvent,
  OpenPartnerSessionRequest,
} from '@multiagent/agent-bridge/contracts';
import {
  findDuplicateOpenAffair,
  findMatchingParentOpenAffair,
  isUnrelatedDoneTitleOverwrite,
  normalizeAffairTitle,
} from '../src/blackboard/affair-hygiene-guard.ts';
import { DispatchJobStore } from '../src/blackboard/dispatch-job-store.ts';
import { GroupAffairsStore } from '../src/blackboard/group-affairs-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import type { BlackboardAffairRecord } from '../src/blackboard/workflow-types.ts';
import { isScopedCallbackReady } from '../src/callbacks/callback-scope-guard.ts';
import { CallbackStore } from '../src/callbacks/callback-store.ts';
import { TaskCallbackRequestSchema } from '../src/contracts-callbacks.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { MbotDaemonService } from '../src/orchestrator/index.ts';
import { createWorkflowBlackboardFacade } from '../src/orchestrator/workflow-blackboard-facade.ts';
import { WorkflowBlackboardService } from '../src/orchestrator/workflow-blackboard-service.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn()).catch(() => {});
  }
});

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeAffairRecord(overrides: Partial<BlackboardAffairRecord>): BlackboardAffairRecord {
  const now = '2026-12-16T00:00:00.000Z';
  return {
    id: 'bb_a_test',
    conversationId: 'conv-1',
    affairKey: 'A-1',
    status: 'todo',
    title: 'Default title',
    outcome: null,
    owner: null,
    assignee: null,
    workflowRunId: null,
    stage: null,
    dependsOn: [],
    fromEntries: [],
    files: [],
    revision: 1,
    verdict: 'pending',
    deliverables: [],
    evidence: [],
    updatedAt: now,
    createdAt: now,
    ...overrides,
  };
}

function writePartner(partnersRootDir: string, id: string): void {
  const dir = path.join(partnersRootDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      id,
      name: id,
      description: `Partner ${id}`,
      defaultHarness: 'agy',
      modelTier: 'flash',
      nativeTools: ['read_file'],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(dir, 'SOUL.md'), `You are ${id}.\n`);
}

function createFakeAdapter(harness: HarnessId): HarnessAdapter {
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = request.daemonSessionId ?? `sess-${harness}-${Math.random().toString(16).slice(2, 8)}`;
      const listeners = new Set<(ev: NormalizedTurnEvent) => void>();
      let seq = 0;
      const emit = (partial: Record<string, unknown>) => {
        seq += 1;
        const ev = {
          ...partial,
          seq,
          sessionId,
          partnerId: request.artifact.partnerId,
          timestamp: new Date().toISOString(),
        } as NormalizedTurnEvent;
        for (const fn of [...listeners]) fn(ev);
      };
      return {
        sessionId,
        externalSessionId: `ext-${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId,
          partnerId: request.artifact.partnerId,
          harness,
          cwd: request.cwd,
          state: 'idle',
          latestSeq: seq,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256,
          driftDetected: false,
          updatedAt: new Date().toISOString(),
        }),
        async sendPrompt(input) {
          const turnId = input.turnId ?? `turn-${seq + 1}`;
          emit({ kind: 'turn_started', turnId, promptText: input.text });
          emit({ kind: 'text_delta', turnId, delta: 'done' });
          emit({ kind: 'turn_completed', turnId, stopReason: 'end_turn', usage: { totalContextTokens: 64 } });
          return { turnId };
        },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() { listeners.clear(); },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    },
  };
}

async function startWebhookReceiver() {
  const deliveries: Array<{ body: Record<string, unknown>; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    deliveries.push({ body, headers: req.headers });
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${addr.port}/hook`, deliveries };
}

describe('Track T177 (A-128): Blackboard guards, parent sync & scoped callbacks', () => {
  it('normalizes Latin/CJK titles and detects unrelated done-affair overwrites accurately', () => {
    assert.equal(normalizeAffairTitle('  Fix:  Screen Remote — (A-2)! '), 'fix screen remote a 2');
    assert.equal(normalizeAffairTitle('修复：黑板（A-2）保护！'), '修复 黑板 a 2 保护');

    assert.equal(isUnrelatedDoneTitleOverwrite('Screen Remote', 'T178 retrospective CLI'), true);
    assert.equal(isUnrelatedDoneTitleOverwrite('Screen Remote audio setup', 'Deploy billing webhook'), true);
    assert.equal(isUnrelatedDoneTitleOverwrite('修复登录态超时', '重构支付回调队列'), true);
    assert.equal(isUnrelatedDoneTitleOverwrite('A-2: Screen Remote', 'A-2: Quant Backtest'), true);

    assert.equal(isUnrelatedDoneTitleOverwrite('Screen Remote', 'screen remote!'), false);
    assert.equal(isUnrelatedDoneTitleOverwrite('Screen Remote', 'Screen Remote (verified)'), false);
    assert.equal(isUnrelatedDoneTitleOverwrite('Screen Remote', 'Remote Control'), false);
    assert.equal(isUnrelatedDoneTitleOverwrite('修复黑板防覆盖', '修复黑板防覆盖与去重'), false);
  });

  it('finds duplicate open affairs and uniquely matches parent open affairs without ambiguity', () => {
    const openAffairs = [
      makeAffairRecord({ affairKey: 'A-1', status: 'done', title: 'Track T177 guards' }),
      makeAffairRecord({ affairKey: 'A-2', status: 'in_progress', title: 'Fix: Auth Timeout!' }),
      makeAffairRecord({ affairKey: 'A-3', status: 'todo', title: 'Track T178 Retro CLI' }),
    ];

    assert.equal(findDuplicateOpenAffair(openAffairs, 'Track T177 guards'), undefined);
    assert.equal(findDuplicateOpenAffair(openAffairs, 'fix auth timeout')?.affairKey, 'A-2');

    const parentOpen = [
      makeAffairRecord({ affairKey: 'A-10', status: 'in_progress', title: 'Track T177: Blackboard guards & scoped callbacks' }),
      makeAffairRecord({ affairKey: 'A-11', status: 'todo', title: 'T999 part one' }),
      makeAffairRecord({ affairKey: 'A-12', status: 'todo', title: 'T999 part two' }),
      makeAffairRecord({ affairKey: 'A-13', status: 'awaiting_verify', title: 'Fix webhook retry backoff calculation' }),
    ];

    assert.equal(
      findMatchingParentOpenAffair(parentOpen, makeAffairRecord({ title: 'unrelated' }), 'a-13')?.affairKey,
      'A-13',
    );
    assert.equal(
      findMatchingParentOpenAffair(parentOpen, makeAffairRecord({ title: 'Implement T177 guards' }))?.affairKey,
      'A-10',
    );
    assert.equal(
      findMatchingParentOpenAffair(parentOpen, makeAffairRecord({ title: 'Complete A-13 retry logic' }))?.affairKey,
      'A-13',
    );
    assert.equal(
      findMatchingParentOpenAffair(parentOpen, makeAffairRecord({ title: 'Fix webhook retry backoff' }))?.affairKey,
      'A-13',
    );
    assert.equal(
      findMatchingParentOpenAffair(parentOpen, makeAffairRecord({ title: 'T999 work' })),
      undefined,
    );
  });

  it('preserves historical done affairs on unrelated overwrite and deduplicates open ADDs in GroupAffairsStore', () => {
    const db = new DatabaseSync(':memory:');
    cleanups.push(() => db.close());
    const store = new GroupAffairsStore(db);

    store.applyAffairPatches('conv-1', [
      { action: 'ADD', affairKey: 'A-2', status: 'done', title: 'Screen Remote', outcome: 'Verified remote stream' },
      { action: 'ADD', affairKey: 'A-4', status: 'todo', title: 'Implement: Blackboard Guard', files: ['a.ts'], fromEntries: ['E-1'] },
    ]);

    const overwriteRes = store.applyAffairPatches('conv-1', [
      {
        action: 'DONE',
        affairKey: 'A-2',
        title: 'Retrospective CLI fixes',
        outcome: 'Corrupted historical card',
        files: ['retro.mjs'],
      },
      {
        action: 'UPDATE',
        affairKey: 'A-2',
        status: 'in_progress',
        title: 'Completely unrelated task',
        outcome: 'Should not reopen or overwrite',
      },
    ]);

    const a2AfterOverwrite = overwriteRes.affairs.done.find((a) => a.affairKey === 'A-2');
    assert.ok(a2AfterOverwrite);
    assert.equal(a2AfterOverwrite.title, 'Screen Remote');
    assert.equal(a2AfterOverwrite.status, 'done');
    assert.equal(a2AfterOverwrite.outcome, 'Verified remote stream');
    assert.equal(overwriteRes.affairs.inProgress.length, 0);

    store.applyAffairPatches('conv-1', [
      { action: 'UPDATE', affairKey: 'A-2', title: 'Screen Remote (verified)', outcome: 'Verified remote stream v2' },
    ]);
    assert.equal(store.getAffairByKey('conv-1', 'A-2')?.title, 'Screen Remote (verified)');

    const dedupeRes = store.applyAffairPatches('conv-1', [
      {
        action: 'ADD',
        status: 'in_progress',
        title: 'implement blackboard guard!',
        outcome: 'Added hygiene helper',
        files: ['b.ts'],
        fromEntries: ['E-2'],
        dependsOn: ['A-2'],
        assignee: 'worker-1',
        stage: 'impl',
      },
      {
        action: 'ADD',
        status: 'todo',
        title: 'Implement Blackboard Guard',
        files: ['c.ts'],
      },
    ]);

    assert.deepEqual(dedupeRes.touchedKeys, ['A-4', 'A-4']);
    assert.equal(dedupeRes.affairs.todo.length, 0);
    assert.equal(dedupeRes.affairs.inProgress.length, 1);
    const mergedA4 = dedupeRes.affairs.inProgress[0]!;
    assert.equal(mergedA4.affairKey, 'A-4');
    assert.equal(mergedA4.status, 'in_progress');
    assert.equal(mergedA4.outcome, 'Added hygiene helper');
    assert.equal(mergedA4.assignee, 'worker-1');
    assert.equal(mergedA4.stage, 'impl');
    assert.deepEqual(mergedA4.files, ['a.ts', 'b.ts', 'c.ts']);
    assert.deepEqual(mergedA4.fromEntries, ['E-1', 'E-2']);
    assert.deepEqual(mergedA4.dependsOn, ['A-2']);
  });

  it('auto-syncs newly completed source-session DM affairs to matching parent group affairs without throwing on trashed/missing parents', async () => {
    const workspaceRoot = mkTempDir('mbot-t177-sync-');
    const mbotDir = path.join(workspaceRoot, '.mbot');
    const db = new DaemonSqliteStore(':memory:');
    cleanups.push(() => db.close());
    const blackboardStore = new GroupBlackboardStore(db.db, { mbotDir });
    const wfService = new WorkflowBlackboardService({ store: db, blackboardStore });
    const now = new Date().toISOString();

    db.createConversation({
      id: 'conv_group_parent',
      kind: 'group',
      title: 'Parent Group',
      replyMode: 'mentioned',
      cwd: workspaceRoot,
      keepAlive: true,
      members: [{ conversationId: 'conv_group_parent', partnerId: 'default', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now,
      updatedAt: now,
    });
    db.createConversation({
      id: 'conv_dm_source',
      kind: 'dm',
      title: 'Source DM',
      replyMode: 'mentioned',
      cwd: workspaceRoot,
      keepAlive: true,
      members: [{ conversationId: 'conv_dm_source', partnerId: 'worker1', harness: 'agy', role: 'specialist', position: 0, lastSeenSeq: 0 }],
      meta: { sourceGroupId: 'conv_group_parent' },
      createdAt: now,
      updatedAt: now,
    });
    db.createConversation({
      id: 'conv_dm_orphan',
      kind: 'dm',
      title: 'Orphan DM',
      replyMode: 'mentioned',
      cwd: workspaceRoot,
      keepAlive: true,
      members: [{ conversationId: 'conv_dm_orphan', partnerId: 'worker1', harness: 'agy', role: 'specialist', position: 0, lastSeenSeq: 0 }],
      meta: { sourceGroupId: 'conv_missing_parent' },
      createdAt: now,
      updatedAt: now,
    });

    wfService.patchConversationAffairs('conv_group_parent', [
      { action: 'ADD', affairKey: 'A-1', status: 'in_progress', title: 'Track T177: Blackboard guards & callbacks' },
      { action: 'ADD', affairKey: 'A-2', status: 'todo', title: 'T999 ambiguous task alpha' },
      { action: 'ADD', affairKey: 'A-3', status: 'todo', title: 'T999 ambiguous task beta' },
    ]);
    wfService.patchConversationAffairs('conv_dm_source', [
      { action: 'ADD', affairKey: 'A-1', status: 'in_progress', title: 'Implement T177 guards' },
      { action: 'ADD', affairKey: 'A-2', status: 'todo', title: 'T999 work' },
    ]);

    wfService.patchConversationAffairs('conv_dm_source', [
      { action: 'DONE', affairKey: 'A-1', outcome: 'Landed hygiene guard and tests' },
      { action: 'DONE', affairKey: 'A-2', outcome: 'Finished ambiguous piece' },
    ]);

    const parentAffairs = wfService.getConversationAffairs('conv_group_parent');
    const syncedA1 = parentAffairs.done.find((a) => a.affairKey === 'A-1');
    assert.ok(syncedA1);
    assert.equal(syncedA1.outcome, 'Closed via source-session conv_dm_source A-1: Landed hygiene guard and tests');
    assert.equal(parentAffairs.todo.length, 2);

    const projectedParent = JSON.parse(
      fs.readFileSync(path.join(mbotDir, 'groups', 'conv_group_parent', 'blackboard.json'), 'utf8'),
    ) as { affairs: { done: Array<{ affairKey: string }> } };
    assert.ok(projectedParent.affairs.done.some((a) => a.affairKey === 'A-1'));

    // Also verify facade parity and non-fatal missing/trashed parent handling
    const facade = createWorkflowBlackboardFacade({
      store: db,
      blackboardStore,
      affairsStore: wfService.affairsStore,
      workflowStore: wfService.workflowStore,
    });
    facade.patchConversationAffairs('conv_dm_orphan', [
      { action: 'ADD', affairKey: 'A-1', status: 'done', title: 'Should not throw' },
    ]);
    assert.equal(facade.getConversationAffairs('conv_dm_orphan').done.length, 1);

    db.updateConversation('conv_group_parent', { trashed: true });
    facade.patchConversationAffairs('conv_dm_source', [
      { action: 'ADD', affairKey: 'A-3', status: 'done', title: 'Track T999 follow-up' },
    ]);
    assert.equal(facade.getConversationAffairs('conv_dm_source').done.length, 3);
  });

  it('validates TaskCallbackRequestSchema and performs idempotent SQLite migration in CallbackStore', () => {
    const parsed = TaskCallbackRequestSchema.parse({
      channel: 'webhook_1',
      affairKey: '  A-128  ',
      waveId: '  wave-20  ',
    });
    assert.equal(parsed.affairKey, 'A-128');
    assert.equal(parsed.waveId, 'wave-20');
    assert.throws(() => TaskCallbackRequestSchema.parse({ channel: 'wh', affairKey: '   ' }));
    assert.throws(() => TaskCallbackRequestSchema.parse({ channel: 'wh', affairKey: 'A'.repeat(65) }));
    assert.throws(() => TaskCallbackRequestSchema.parse({ channel: 'wh', waveId: 'W'.repeat(129) }));

    // Simulate legacy database without affair_key / wave_id columns
    const db = new DatabaseSync(':memory:');
    cleanups.push(() => db.close());
    db.exec(`
      CREATE TABLE task_callbacks (
        id TEXT PRIMARY KEY,
        target_kind TEXT NOT NULL,
        conversation_id TEXT,
        thread_id TEXT,
        run_id TEXT,
        trigger_message_id TEXT,
        partner_ids_json TEXT,
        channel_id TEXT NOT NULL,
        channel_kind TEXT NOT NULL,
        options_json TEXT NOT NULL,
        label TEXT,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        fired_at TEXT,
        updated_at TEXT NOT NULL
      );
    `);

    const store1 = new CallbackStore(db);
    const store2 = new CallbackStore(db); // idempotent second init
    const created = store2.createCallback({
      targetKind: 'conversation',
      conversationId: 'conv-1',
      threadId: null,
      runId: null,
      triggerMessageId: 'msg-1',
      partnerIds: ['worker1'],
      channelId: 'wh',
      channelKind: 'webhook',
      options: { channel: 'wh', affairKey: 'A-10', waveId: 'w-2' },
      label: 'Scoped',
    });
    assert.equal(created.affairKey, 'A-10');
    assert.equal(created.waveId, 'w-2');
    assert.equal(store1.getCallback(created.id)?.affairKey, 'A-10');
    assert.equal(store1.getCallback(created.id)?.waveId, 'w-2');
  });

  it('enforces affairKey, waveId, and combined callback scopes end-to-end without premature consumption', async () => {
    const workspaceRoot = mkTempDir('mbot-t177-cb-');
    const partnersRootDir = path.join(workspaceRoot, 'partners');
    const stateDir = path.join(workspaceRoot, '.mbot');
    writePartner(partnersRootDir, 'worker1');
    const hook = await startWebhookReceiver();

    const adapter = createFakeAdapter('agy');
    const service = new MbotDaemonService({
      partnersRootDir,
      workspaceRoot,
      stateDir,
      adapters: { agy: adapter, 'claude-code': adapter },
      enforceClaudeAvailability: false,
      callbackRetryDelaysMs: [10, 20],
      callbackSettleDebounceMs: 20,
    });
    cleanups.push(() => service.close({ killSessions: true }));
    await service.reloadPartners();

    service.updateSettings({
      callbacks: {
        enabled: true,
        defaultScope: 'api_mcp_only',
        castor: { enabled: false, mcpUrl: 'http://127.0.0.1:18961/mcp', autoFallbackOnApiMcp: false },
        channels: [{ id: 'hook1', name: 'Hook 1', kind: 'webhook', enabled: true, url: hook.url }],
      },
    });

    const conv = await service.createConversation({
      id: 'conv_scoped_cb',
      kind: 'group',
      title: 'Scoped Callback Group',
      cwd: workspaceRoot,
      partnerIds: ['worker1'],
    });

    // Seed an open affair A-1 and two wave dispatch jobs (wave-1 finished, wave-2 queued)
    service.workflowBlackboard.patchConversationAffairs(conv.id, [
      { action: 'ADD', affairKey: 'A-1', status: 'in_progress', title: 'Wave 2 Deliverable' },
    ]);

    const jobStore = new DispatchJobStore(service.store.db);
    const wave1Job = jobStore.createJob({
      conversationId: conv.id,
      cwd: workspaceRoot,
      parentPartnerId: 'worker1',
      targetPartnerId: 'worker1',
      targetKind: 'partner',
      mode: 'read_only',
      delivery: 'queue',
      status: 'queued',
      title: 'Wave 1 task',
      brief: 'First wave',
      waveId: 'wave-1',
    });
    jobStore.updateJob(wave1Job.id, {
      status: 'completed',
      resultSummary: 'wave-1 done',
      completedAt: new Date().toISOString(),
    });

    const wave2Job = jobStore.createJob({
      conversationId: conv.id,
      cwd: workspaceRoot,
      parentPartnerId: 'worker1',
      targetPartnerId: 'worker1',
      targetKind: 'partner',
      mode: 'read_only',
      delivery: 'queue',
      status: 'queued',
      title: 'Wave 2 task',
      brief: 'Second wave',
      waveId: 'wave-2',
    });

    // Verify pure guard helper for combined scope
    const pendingCbSample = {
      id: 'cb_sample',
      targetKind: 'conversation' as const,
      conversationId: conv.id,
      threadId: null,
      runId: null,
      triggerMessageId: null,
      partnerIds: [],
      channelId: 'hook1',
      channelKind: 'webhook',
      options: { channel: 'hook1', affairKey: 'A-1', waveId: 'wave-2' },
      label: null,
      affairKey: 'A-1',
      waveId: 'wave-2',
      status: 'pending' as const,
      attempts: 0,
      lastError: null,
      createdAt: new Date().toISOString(),
      firedAt: null,
      updatedAt: new Date().toISOString(),
    };
    assert.equal(
      isScopedCallbackReady(pendingCbSample, {
        affairs: service.workflowBlackboard.getConversationAffairs(conv.id),
        dispatchSnapshot: service.dispatchQueueService.getSnapshot(conv.id),
      }),
      false,
    );

    // Register 4 callbacks via postMessage:
    // 1. unscoped
    // 2. wave-1 scoped (wave-1 already has 0 active jobs, wait until wave-2 job completes for conversation settlement)
    // 3. wave-2 scoped
    // 4. affairKey A-1 + wave-2 combined scoped
    const postUnscoped = await service.postMessage({
      conversationId: conv.id,
      content: 'Unscoped turn',
      callerKind: 'mcp',
      callback: { channel: 'hook1', label: 'unscoped' },
    });
    const postWave1 = await service.postMessage({
      conversationId: conv.id,
      content: 'Wave 1 turn',
      callerKind: 'mcp',
      callback: { channel: 'hook1', label: 'wave-1-only', waveId: 'wave-1' },
    });
    const postWave2 = await service.postMessage({
      conversationId: conv.id,
      content: 'Wave 2 turn',
      callerKind: 'mcp',
      callback: { channel: 'hook1', label: 'wave-2-only', waveId: 'wave-2' },
    });
    const postCombined = await service.postMessage({
      conversationId: conv.id,
      content: 'Combined turn',
      callerKind: 'mcp',
      callback: { channel: 'hook1', label: 'combined-a1-w2', affairKey: 'A-1', waveId: 'wave-2' },
    });

    assert.equal(postUnscoped.callbackRegistration?.callbackRegistered, true);
    assert.equal(postWave1.callbackRegistration?.callbackRegistered, true);
    assert.equal(postWave2.callbackRegistration?.callbackRegistered, true);
    assert.equal(postCombined.callbackRegistration?.callbackRegistered, true);

    // Wait past settlement debounce; wave-2 job is still queued, so NONE should fire yet
    await sleep(120);
    assert.equal(hook.deliveries.length, 0);

    // Complete wave-2 job and emit dispatch_jobs_updated via stream:
    // Now conversation settles; unscoped, wave-1-only, and wave-2-only should fire,
    // while combined-a1-w2 MUST remain pending because A-1 is still in_progress!
    jobStore.updateJob(wave2Job.id, {
      status: 'completed',
      resultSummary: 'wave-2 done',
      completedAt: new Date().toISOString(),
    });
    service.coordinator.emitStreamEvent({
      conversationId: conv.id,
      payload: {
        type: 'dispatch_jobs_updated',
        conversationId: conv.id,
        snapshot: service.dispatchQueueService.getSnapshot(conv.id),
      },
    });

    const callbacks = new CallbackStore(service.store.db);
    const readyIds = [postUnscoped, postWave1, postWave2].map((post) => post.callbackRegistration!.callbackId!);
    const combinedId = postCombined.callbackRegistration!.callbackId!;
    await waitFor(() => readyIds.every((id) => callbacks.getCallback(id)?.status === 'delivered'), 4000, 'three ready callbacks settled');
    assert.equal(hook.deliveries.length, 1);
    const { label, summary } = hook.deliveries[0].body;
    assert.equal(label, 'wave-2-only');
    assert.ok(String(summary).includes(`Coalesced: 3 callbacks (${readyIds.join(', ')})`));
    assert.ok(!String(summary).includes(combinedId));
    assert.equal(callbacks.getCallback(combinedId)?.status, 'pending');

    // Now mark A-1 done -> workflow_updated fires -> combined-a1-w2 callback claims & delivers!
    service.workflowBlackboard.patchConversationAffairs(conv.id, [
      { action: 'DONE', affairKey: 'A-1', outcome: 'Wave 2 deliverable verified' },
    ]);

    await waitFor(() => callbacks.getCallback(combinedId)?.status === 'delivered', 4000, 'combined scoped callback delivered');
    assert.equal(hook.deliveries.length, 2);
    assert.equal(hook.deliveries[1]?.body.label, 'combined-a1-w2');
    assert.doesNotMatch(String(hook.deliveries[1]?.body.summary), /Coalesced:/);
  });
});
