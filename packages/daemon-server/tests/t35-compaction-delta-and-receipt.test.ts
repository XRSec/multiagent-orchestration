/**
 * Purpose: Unit tests for T35 Pillar 3 (affair-aware compaction & L1.5 handoff), Pillar 4 (presets, cross-cwd guard, delta push), and Pillar 5 (affairKey & worker/verifier receipts).
 * Context: Verifies compact-learn.ts, handoff-packet.ts, blackboard-projection.ts, perception-distiller.ts, workflow-blackboard-service.ts, managed-harness-store.ts, and worker-receipt-bridge.ts.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t35-compaction-delta-and-receipt.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite, node:test, and node:assert/strict.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  BLACKBOARD_HIGH_WATERMARK,
  GroupAffairsStore,
  GroupBlackboardStore,
  assembleBlackboardOutboundPrompt,
  buildEpochHandoffPacket,
  buildProjectedEntry,
  compactAndLearn,
  formatEpochHandoffPrompt,
  projectBlackboardPayload,
  recordPostTurnEntry,
} from '../src/blackboard/index.ts';
import type { GroupAffairsSnapshot, GroupWorkflowSnapshot } from '../src/blackboard/workflow-types.ts';
import type { ManagedHarnessRunRecord } from '../src/contracts-managed-harness.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { recordWorkerReceiptFromRun } from '../src/orchestrator/worker-receipt-bridge.ts';
import {
  BoardCrossCwdForbiddenError,
  WorkflowBlackboardService,
  assertBoardReadScopeAllowed,
} from '../src/orchestrator/workflow-blackboard-service.ts';

function makeAffair(overrides: Partial<GroupAffairsSnapshot['inProgress'][number]> & { id: string; affairKey: string; status: 'in_progress' | 'awaiting_verify'; title: string }) {
  return {
    conversationId: 'conv-1', outcome: null, owner: 'lead', assignee: 'lo-worker',
    workflowRunId: 'run-1', stage: 'implement', dependsOn: [], fromEntries: [], files: [],
    revision: 1, verdict: 'pending' as const, deliverables: [], evidence: [],
    updatedAt: '2026-12-07T18:10:00.000Z', createdAt: '2026-12-07T18:00:00.000Z',
    ...overrides,
  };
}

function makeAffairsAndWorkflow(): { affairs: GroupAffairsSnapshot; workflow: GroupWorkflowSnapshot } {
  const affairs: GroupAffairsSnapshot = {
    done: [],
    awaitingVerify: [makeAffair({ id: 'a-2', affairKey: 'A-2', status: 'awaiting_verify', title: 'Audit worker receipt', assignee: 'lo-verifier', stage: 'verify', fromEntries: ['E-2'], files: ['src/worker-receipt-bridge.ts'], revision: 2 })],
    inProgress: [makeAffair({ id: 'a-1', affairKey: 'A-1', status: 'in_progress', title: 'Implement delta push', fromEntries: ['E-1'], files: ['src/perception-distiller.ts'], revision: 3, updatedAt: '2026-12-07T18:20:00.000Z' })],
    todo: [],
    dropped: [],
  };
  const workflow: GroupWorkflowSnapshot = {
    definition: null,
    activeRun: {
      runId: 'run-1', conversationId: 'conv-1', workflowId: 'wf-1', workflowName: 'Verify Loop',
      status: 'running', currentStageId: 'implement', affairId: 'A-1',
      stages: [{ id: 'implement', label: 'Implement' }], stageStates: { implement: { status: 'running' } },
      activatedBy: 'lead', startedAt: '2026-12-07T18:00:00.000Z', updatedAt: '2026-12-07T18:20:00.000Z',
    },
    recentRuns: [],
  };
  return { affairs, workflow };
}

function makeRun(overrides: Partial<ManagedHarnessRunRecord> = {}): ManagedHarnessRunRecord {
  return {
    runId: 'run-h1', parentConversationId: 'conv-rcpt', parentThreadId: null, parentPartnerId: 'lead',
    daemonSessionId: 'ds-1', externalSessionId: 'ext-1', harness: 'claude-code', role: 'worker',
    title: 'Worker run', cwd: '/tmp/ws', requestedModel: null, resolvedModel: 'auto/gemini-4-hydrogen',
    modelSource: 'harness-default', effortLevel: 'high', permissionMode: 'bypass', status: 'completed',
    brokerManaged: true, prompt: 'Implement task', thinkingBuffer: '', textBuffer: 'Completed implementation',
    toolCalls: [], finalOutput: 'Implemented task cleanly', errorMessage: null, contextTokens: 100,
    startedAt: '2026-12-07T18:00:00.000Z', updatedAt: '2026-12-07T18:05:00.000Z', completedAt: '2026-12-07T18:05:00.000Z',
    durationMs: 5000, affairKey: 'A-1',
    ...overrides,
  };
}

describe('T35 Pillar 3: Affair-Aware Compaction Exemption & L1.5 Handoff', () => {
  it('exempts entries referenced by active affairs (todo/in_progress/awaiting_verify) and folds done/unreferenced entries', async () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    const bb = new GroupBlackboardStore(sqlite.db);
    const affairs = new GroupAffairsStore(sqlite.db);

    for (let i = 1; i <= BLACKBOARD_HIGH_WATERMARK; i += 1) {
      recordPostTurnEntry(bb, {
        conversationId: 'conv-cmp',
        actorId: 'coder',
        summary: `Turn ${i}`,
        rawBytes: 40,
      });
    }

    affairs.applyAffairPatches('conv-cmp', [
      { action: 'ADD', title: 'Todo affair', status: 'todo', fromEntries: ['E-1'] },
      { action: 'ADD', title: 'InProgress affair', status: 'in_progress', fromEntries: ['E-2'] },
      { action: 'ADD', title: 'AwaitingVerify affair', status: 'awaiting_verify', fromEntries: ['E-3'] },
      { action: 'ADD', title: 'Done affair', status: 'done', fromEntries: ['E-4'] },
    ]);

    const res = await compactAndLearn({
      conversationId: 'conv-cmp',
      store: bb,
      affairsStore: affairs,
    });
    assert.equal(res.compacted, true);
    assert.equal(res.foldedCount, 20);

    const unarchivedSeqs = new Set(bb.listEntries('conv-cmp', { archived: false, order: 'asc' }).map((e) => e.entrySeq));
    assert.equal(unarchivedSeqs.has(1), true);
    assert.equal(unarchivedSeqs.has(2), true);
    assert.equal(unarchivedSeqs.has(3), true);
    assert.equal(unarchivedSeqs.has(4), false);
    assert.equal(unarchivedSeqs.has(5), false);
    sqlite.close();
  });

  it('places ## L1.5 Active Affairs & Workflow Run strictly between L1 and L2 in Epoch Handoff', () => {
    const { affairs, workflow } = makeAffairsAndWorkflow();
    const packet = buildEpochHandoffPacket({
      epochNo: 3,
      l1VerbatimPins: ['G-1: Keep ESM'],
      affairs,
      workflow,
      l2Milestones: ['E-1 [lead] Bootstrapped'],
      recentTurns: [{ role: 'user', actor: 'user', content: 'Continue', rawMessageId: 'msg-9' }],
    });
    const prompt = formatEpochHandoffPrompt(packet);

    const l1Pos = prompt.indexOf('## L1 Verbatim Pin');
    const l15Pos = prompt.indexOf('## L1.5 Active Affairs & Workflow Run');
    const l2Pos = prompt.indexOf('## L2 Distilled Milestones');
    assert.ok(l1Pos >= 0 && l15Pos > l1Pos && l2Pos > l15Pos);
    assert.match(prompt, /\[A-1\].*Implement delta push/);
    assert.match(prompt, /\[A-2\].*Audit worker receipt/);
    assert.match(prompt, /run=run-1.*Verify Loop.*stage=implement/);
  });
});

describe('T35 Pillar 4: Projection Presets, Cross-CWD Guard & Delta Push', () => {
  it('projects worker_brief, verifier_audit, and affairs_only with boardRevision', () => {
    const { affairs, workflow } = makeAffairsAndWorkflow();
    const payload = {
      conversationId: 'conv-1',
      leaseEpoch: 4,
      boardRevision: 11,
      updatedAt: '2026-12-07T18:20:00.000Z',
      digests: { global: [{ keyId: 'G-1' }], workspace: [{ keyId: 'W-1' }], group: [{ keyId: 'S-1' }] },
      affairs,
      workflow,
      entries: [buildProjectedEntry({
        id: 'e-1',
        conversationId: 'conv-1',
        entrySeq: 1,
        actorId: 'lead',
        summary: 'Summary',
        rawMessageId: 'm-1',
        rawBytes: 12,
        touchedFiles: ['src/a.ts'],
        archived: false,
        createdAt: '2026-12-07T18:00:00.000Z',
        topic: 'Delta',
        affairId: 'A-1',
        payload: {
          userRequest: { raw: 'User prompt', messageId: 'm-1' },
          companionUnderstanding: { inferredIntent: 'Add delta push' },
          botReply: { summary: 'Done' },
        },
      })],
    };

    const affairsOnly = projectBlackboardPayload(payload, { preset: 'affairs_only' });
    assert.equal(affairsOnly.boardRevision, 11);
    assert.deepEqual(Object.keys(affairsOnly).sort(), ['affairs', 'boardRevision', 'conversationId', 'leaseEpoch', 'updatedAt', 'workflow']);

    const workerBrief = projectBlackboardPayload(payload, { preset: 'worker_brief' });
    assert.deepEqual(Object.keys(workerBrief).sort(), ['affairs', 'conversationId', 'digests', 'entries']);
    assert.deepEqual(Object.keys(workerBrief.affairs as Record<string, unknown>), ['inProgress']);
    assert.deepEqual(Object.keys((workerBrief.entries as Array<Record<string, unknown>>)[0]!).sort(), [
      'affairId', 'companionUnderstanding', 'entrySeq', 'topic', 'touchedFiles',
    ]);

    const verifierAudit = projectBlackboardPayload(payload, { preset: 'verifier_audit' });
    assert.deepEqual(Object.keys(verifierAudit).sort(), ['affairs', 'conversationId', 'digests', 'entries']);
    assert.deepEqual(Object.keys(verifierAudit.affairs as Record<string, unknown>).sort(), ['awaitingVerify', 'inProgress']);
    assert.deepEqual(Object.keys((verifierAudit.entries as Array<Record<string, unknown>>)[0]!).sort(), [
      'affairId', 'entrySeq', 'topic', 'touchedFiles', 'userRequest',
    ]);
  });

  it('enforces assertBoardReadScopeAllowed and WorkflowBlackboardService.readBlackboardFiltered cross-cwd rules', () => {
    const cwdA = path.resolve('/tmp/mbot-t35-cwd-a');
    const cwdB = path.resolve('/tmp/mbot-t35-cwd-b');

    assert.doesNotThrow(() => assertBoardReadScopeAllowed({
      targetConversationId: 'c2',
      callerConversationId: 'c1',
      targetCwd: cwdA,
      callerCwd: cwdA,
    }));
    assert.throws(
      () => assertBoardReadScopeAllowed({
        targetConversationId: 'c3',
        callerConversationId: 'c1',
        targetCwd: cwdB,
        callerCwd: cwdA,
      }),
      (err: unknown) => err instanceof BoardCrossCwdForbiddenError && err.code === 'BOARD_CROSS_CWD_FORBIDDEN',
    );
    assert.doesNotThrow(() => assertBoardReadScopeAllowed({
      targetConversationId: 'c3',
      callerConversationId: 'c1',
      targetCwd: cwdB,
      callerCwd: cwdA,
      isMbotControlAuthorized: true,
    }));

    const sqlite = new DaemonSqliteStore(':memory:');
    const bb = new GroupBlackboardStore(sqlite.db);
    const service = new WorkflowBlackboardService({ store: sqlite, blackboardStore: bb });

    const baseConv = {
      kind: 'group' as const,
      replyMode: 'mentioned' as const,
      keepAlive: false,
      members: [],
      createdAt: '2026-12-07T18:00:00.000Z',
      updatedAt: '2026-12-07T18:00:00.000Z',
    };
    sqlite.createConversation({ ...baseConv, id: 'conv-a1', title: 'A1', cwd: cwdA });
    sqlite.createConversation({ ...baseConv, id: 'conv-a2', title: 'A2', cwd: cwdA });
    sqlite.createConversation({ ...baseConv, id: 'conv-b1', title: 'B1', cwd: cwdB });

    const sameCwd = service.readBlackboardFiltered({
      conversationId: 'conv-a2',
      callerConversationId: 'conv-a1',
      preset: 'affairs_only',
    });
    assert.equal(sameCwd.conversationId, 'conv-a2');

    assert.throws(
      () => service.readBlackboardFiltered({
        conversationId: 'conv-b1',
        callerConversationId: 'conv-a1',
        preset: 'affairs_only',
      }),
      /\[BOARD_CROSS_CWD_FORBIDDEN\]/,
    );

    const authorizedCrossCwd = service.readBlackboardFiltered({
      conversationId: 'conv-b1',
      callerConversationId: 'conv-a1',
      isMbotControlAuthorized: true,
      preset: 'affairs_only',
    });
    assert.equal(authorizedCrossCwd.conversationId, 'conv-b1');
    sqlite.close();
  });

  it('appends <group_affairs_delta> in delta mode only when updated after sinceMs, and <group_affairs> in snapshot mode', () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    const bb = new GroupBlackboardStore(sqlite.db);
    const { affairs, workflow } = makeAffairsAndWorkflow();
    const e1 = recordPostTurnEntry(bb, { conversationId: 'conv-delta', actorId: 'lead', summary: 'Init', rawBytes: 16 });
    bb.upsertCursor({
      conversationId: 'conv-delta',
      partnerId: 'worker-1',
      lastSeenEntrySeq: e1.entrySeq,
      lastTurnAtMs: Date.parse('2026-12-07T18:15:00.000Z'),
    });

    const unchangedDelta = assembleBlackboardOutboundPrompt({
      userText: 'Ping',
      conversationId: 'conv-delta',
      partnerId: 'worker-1',
      store: bb,
      hasActiveEngineSession: true,
      affairs,
      workflow,
      sinceMs: Date.parse('2026-12-07T18:25:00.000Z'),
    });
    assert.equal(unchangedDelta.mode, 'delta');
    assert.equal(unchangedDelta.prompt.includes('<group_affairs_delta>'), false);

    const updatedDelta = assembleBlackboardOutboundPrompt({
      userText: 'Ping',
      conversationId: 'conv-delta',
      partnerId: 'worker-1',
      store: bb,
      hasActiveEngineSession: true,
      affairs,
      workflow,
      sinceMs: Date.parse('2026-12-07T18:15:00.000Z'),
    });
    assert.equal(updatedDelta.mode, 'delta');
    assert.match(updatedDelta.prompt, /<group_affairs_delta>[\s\S]*A-1[\s\S]*<\/group_affairs_delta>/);
    assert.equal(updatedDelta.prompt.includes('A-2'), false);

    const snapshot = assembleBlackboardOutboundPrompt({
      userText: 'Fresh start',
      conversationId: 'conv-delta',
      partnerId: 'worker-1',
      store: bb,
      forceFresh: true,
      affairs,
      workflow,
    });
    assert.equal(snapshot.mode, 'snapshot');
    assert.match(snapshot.prompt, /<group_affairs>[\s\S]*A-1[\s\S]*A-2[\s\S]*<\/group_affairs>/);
    sqlite.close();
  });
});

describe('T35 Pillar 5: ManagedHarnessStore affairKey Migration & Worker/Verifier Receipts', () => {
  it('idempotently migrates managed_harness_runs.affair_key and mounts worker & verifier receipts', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE managed_harness_runs (
        run_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL,
        parent_thread_id TEXT,
        parent_partner_id TEXT NOT NULL,
        daemon_session_id TEXT NOT NULL,
        external_session_id TEXT,
        harness TEXT NOT NULL,
        role TEXT NOT NULL,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        requested_model TEXT,
        resolved_model TEXT NOT NULL,
        model_source TEXT NOT NULL,
        effort_level TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        broker_managed INTEGER NOT NULL DEFAULT 1,
        prompt TEXT NOT NULL,
        thinking_buffer TEXT NOT NULL DEFAULT '',
        text_buffer TEXT NOT NULL DEFAULT '',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        final_output TEXT,
        error_message TEXT,
        context_tokens INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        duration_ms INTEGER,
        launch_command_json TEXT
      );
    `);

    const harnessStore = new ManagedHarnessStore(db);
    new ManagedHarnessStore(db);
    const workerRun = makeRun({ runId: 'run-w1', affairKey: 'A-1' });
    harnessStore.upsertRun(workerRun);
    assert.equal(harnessStore.getRun('run-w1')?.affairKey, 'A-1');

    const affairsStore = new GroupAffairsStore(db);
    affairsStore.applyAffairPatches('conv-rcpt', [
      { action: 'ADD', affairKey: 'A-1', title: 'Ship receipt', status: 'in_progress', actorRole: 'lead' },
    ]);

    const afterWorker = recordWorkerReceiptFromRun({
      run: workerRun,
      affairsStore,
      touchedFiles: ['src/receipt.ts'],
    });
    assert.ok(afterWorker);
    assert.equal(afterWorker.status, 'awaiting_verify');
    assert.equal(afterWorker.verdict, 'pending');
    assert.equal(afterWorker.deliverables.length, 1);
    assert.deepEqual(afterWorker.deliverables[0]?.files, ['src/receipt.ts']);

    const verifierFail = makeRun({
      runId: 'run-v1',
      role: 'lo-verifier',
      affairKey: 'A-1',
      status: 'failed',
      finalOutput: null,
      errorMessage: 'missing unit test coverage',
    });
    const afterVerifyFail = recordWorkerReceiptFromRun({ run: verifierFail, affairsStore });
    assert.ok(afterVerifyFail);
    assert.equal(afterVerifyFail.verdict, 'failed');
    assert.equal(afterVerifyFail.status, 'awaiting_verify');
    assert.deepEqual(afterVerifyFail.evidence[0]?.failedCriteria, ['missing unit test coverage']);

    const verifierPass = makeRun({
      runId: 'run-v2',
      role: 'lo-verifier',
      affairKey: 'A-1',
      status: 'completed',
      finalOutput: 'All checks passed',
    });
    const afterVerifyPass = recordWorkerReceiptFromRun({ run: verifierPass, affairsStore });
    assert.ok(afterVerifyPass);
    assert.equal(afterVerifyPass.verdict, 'passed');
    assert.equal(afterVerifyPass.evidence.length, 2);
    db.close();
  });
});
