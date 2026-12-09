/**
 * Purpose: Closed-loop verification suite for Track T35 Blackboard affairs OCC, role guards, workflow verdicts, compaction, L1.5 handoff, and delta injection.
 * Context: Tests T35 Pillars 1-4 across GroupAffairsStore, GroupWorkflowStore, compactAndLearn, handoff-packet, affair-handoff-helper, and perception-distiller.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t35-blackboard-closed-loop.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite, node:test, and node:assert/strict.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAffairsPromptBlock,
  buildL15HandoffLines,
} from '../src/blackboard/affair-handoff-helper.ts';
import {
  AffairRevisionConflictError,
  AffairRoleForbiddenError,
} from '../src/blackboard/affair-occ-merge.ts';
import { MAX_SPLIT_ITEMS, parseBeat2MultiItems } from '../src/blackboard/companion-multi-item.ts';
import { GroupWorkflowStore } from '../src/blackboard/group-workflow-store.ts';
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
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';

describe('T35 Closed Loop: OCC CAS, 3-Way Merge, Role Ownership & Overflow Consolidation', () => {
  it('supports OCC CAS, 3-way orthogonal merge, and fails closed with 409 REVISION_CONFLICT on same-field clash', () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    const affairs = new GroupAffairsStore(sqlite.db);
    affairs.applyAffairPatches('conv-occ', [
      { action: 'ADD', title: 'Implement CAS', status: 'todo', owner: 'user' },
    ]);
    const rev1 = affairs.getAffairByKey('conv-occ', 'A-1')!;
    assert.equal(rev1.revision, 1);

    // Lead updates stage & assignee -> revision 2
    affairs.applyAffairPatches('conv-occ', [
      {
        action: 'UPDATE',
        affairKey: 'A-1',
        actorRole: 'lead',
        expectedRevision: 1,
        status: 'in_progress',
        stage: 'implement',
        assignee: 'worker-1',
      },
    ]);
    const rev2 = affairs.getAffairByKey('conv-occ', 'A-1')!;
    assert.equal(rev2.revision, 2);

    // Companion holds stale expectedRevision=1, touches orthogonal field (fromEntries) -> 3-way merge succeeds
    affairs.applyAffairPatches('conv-occ', [
      {
        action: 'UPDATE',
        affairKey: 'A-1',
        actorRole: 'companion',
        expectedRevision: 1,
        fromEntries: ['E-7'],
        files: ['src/occ.ts'],
      },
    ]);
    const rev3 = affairs.getAffairByKey('conv-occ', 'A-1')!;
    assert.equal(rev3.revision, 3);
    assert.equal(rev3.stage, 'implement');
    assert.deepEqual(rev3.fromEntries, ['E-7']);

    // Stale expectedRevision=1 mutating same scalar field (`stage`) -> 409 REVISION_CONFLICT
    assert.throws(
      () => {
        affairs.applyAffairPatches('conv-occ', [
          {
            action: 'UPDATE',
            affairKey: 'A-1',
            actorRole: 'lead',
            expectedRevision: 1,
            stage: 'verify',
          },
        ]);
      },
      (err: unknown) =>
        err instanceof AffairRevisionConflictError &&
        err.status === 409 &&
        err.code === 'REVISION_CONFLICT' &&
        err.conflictField === 'stage' &&
        err.latestRecord.revision === 3,
    );
    sqlite.close();
  });

  it('prevents companion from clobbering active affairs and blocks worker from done/verdict/evidence', () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    const affairs = new GroupAffairsStore(sqlite.db);
    affairs.applyAffairPatches('conv-role', [
      {
        action: 'ADD',
        title: 'Active task',
        status: 'in_progress',
        assignee: 'worker-1',
        stage: 'implement',
        workflowRunId: 'run-1',
      },
    ]);

    // Companion tries to clobber status/stage/assignee/verdict -> stripped silently, preserves Lead fields
    affairs.applyAffairPatches('conv-role', [
      {
        action: 'DONE',
        affairKey: 'A-1',
        actorRole: 'companion',
        status: 'todo',
        stage: 'other',
        assignee: 'someone-else',
        workflowRunId: 'run-other',
        verdict: 'passed',
        outcome: 'Companion note',
        fromEntries: ['E-2'],
      },
    ]);
    const afterCompanion = affairs.getAffairByKey('conv-role', 'A-1')!;
    assert.equal(afterCompanion.status, 'in_progress');
    assert.equal(afterCompanion.stage, 'implement');
    assert.equal(afterCompanion.assignee, 'worker-1');
    assert.equal(afterCompanion.workflowRunId, 'run-1');
    assert.equal(afterCompanion.verdict, 'pending');
    assert.equal(afterCompanion.outcome, 'Companion note');
    assert.deepEqual(afterCompanion.fromEntries, ['E-2']);

    // Worker forbidden from DONE, status='done', verdict, or evidence
    for (const badPatch of [
      { action: 'DONE' as const, affairKey: 'A-1', actorRole: 'worker' as const },
      { action: 'UPDATE' as const, affairKey: 'A-1', actorRole: 'worker' as const, status: 'done' as const },
      { action: 'UPDATE' as const, affairKey: 'A-1', actorRole: 'worker' as const, verdict: 'passed' as const },
      {
        action: 'UPDATE' as const,
        affairKey: 'A-1',
        actorRole: 'worker' as const,
        evidence: { verifierId: 'w', verdict: 'passed' as const, summary: 'fake', checks: [], recordedAt: new Date().toISOString() },
      },
    ]) {
      assert.throws(
        () => affairs.applyAffairPatches('conv-role', [badPatch]),
        (err: unknown) => err instanceof AffairRoleForbiddenError && err.code === 'AFFAIR_ROLE_FORBIDDEN',
      );
    }

    // Worker CAN submit deliverable and move to awaiting_verify
    const updated = affairs.appendDeliverableReceipt(
      'conv-role',
      'A-1',
      {
        actorId: 'worker-1',
        summary: 'Implemented core module',
        files: ['src/core.ts'],
        checks: ['npm test'],
        recordedAt: '2026-12-07T18:10:00.000Z',
      },
      { advanceToAwaitingVerify: true },
    );
    assert.equal(updated?.status, 'awaiting_verify');
    assert.equal(updated?.deliverables.length, 1);
    sqlite.close();
  });

  it('caps Beat 2 split items at MAX_SPLIT_ITEMS = 5 and consolidates overflow into the 5th item checklist', () => {
    assert.equal(MAX_SPLIT_ITEMS, 5);
    const parsed = parseBeat2MultiItems({
      items: Array.from({ length: 7 }, (_, i) => ({
        topic: `Topic ${i + 1}`,
        fact: `Fact ${i + 1}`,
        bot_summary: `Summary ${i + 1}`,
        affair_patch: { action: 'ADD', title: `Affair ${i + 1}` },
      })),
    });
    assert.equal(parsed.items.length, 5);
    assert.equal(parsed.affairPatches.length, 5);
    assert.match(parsed.items[4]!.fact, /\[Overflow Checklist\]/);
    assert.match(parsed.items[4]!.fact, /Affair 6/);
    assert.match(parsed.items[4]!.fact, /Affair 7/);
    assert.match(parsed.items[4]!.affairPatch?.outcome ?? '', /Affair 6/);
    assert.match(parsed.items[4]!.affairPatch?.outcome ?? '', /Affair 7/);
  });
});

describe('T35 Closed Loop: Orthogonal Workflow Verdict, Affair-Aware Compaction, L1.5 & Delta Push', () => {
  it('rewinds workflow stage on failed verdict while keeping affair in_progress, then closes as done on passed verdict', () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    const affairs = new GroupAffairsStore(sqlite.db);
    const wf = new GroupWorkflowStore(sqlite.db, { affairsStore: affairs });

    affairs.applyAffairPatches('conv-wf', [{ action: 'ADD', title: 'Ship feature', status: 'in_progress' }]);
    const { run } = wf.activateWorkflow('conv-wf', {
      name: 'Build & Verify',
      affairId: 'A-1',
      stages: [
        { id: 'implement', label: 'Implement' },
        { id: 'verify', label: 'Verify' },
      ],
    });
    assert.equal(run.currentStageId, 'implement');

    // Advance implement -> verify
    const toVerify = wf.advanceWorkflow('conv-wf', { runId: run.runId, stageId: 'implement', status: 'completed' });
    assert.equal(toVerify.run.currentStageId, 'verify');

    // Verifier fails verify stage -> workflow rewinds to implement & stays running; affair gets verdict=failed & status=in_progress
    const failedRes = wf.advanceWorkflow('conv-wf', {
      runId: run.runId,
      stageId: 'verify',
      status: 'failed',
      verdict: 'failed',
      verifierId: 'lo-verifier',
      evidenceSummary: 'Missing edge-case test',
      failedCriteria: ['edge-case test missing'],
    });
    assert.equal(failedRes.run.status, 'running');
    assert.equal(failedRes.run.currentStageId, 'implement');
    const midAffair = affairs.getAffairByKey('conv-wf', 'A-1')!;
    assert.equal(midAffair.status, 'in_progress');
    assert.equal(midAffair.verdict, 'failed');
    assert.equal(midAffair.stage, 'implement');
    assert.equal(midAffair.evidence[0]?.failedCriteria?.[0], 'edge-case test missing');

    // Re-implement and pass verification -> workflow completes & affair moves to done with verdict=passed
    wf.advanceWorkflow('conv-wf', { runId: run.runId, stageId: 'implement', status: 'completed' });
    const passedRes = wf.advanceWorkflow('conv-wf', {
      runId: run.runId,
      stageId: 'verify',
      status: 'completed',
      verdict: 'passed',
      verifierId: 'lo-verifier',
      evidenceSummary: 'All tests passed',
    });
    assert.equal(passedRes.run.status, 'completed');
    const finalAffair = affairs.getAffairByKey('conv-wf', 'A-1')!;
    assert.equal(finalAffair.status, 'done');
    assert.equal(finalAffair.verdict, 'passed');
    assert.equal(finalAffair.evidence.length, 2);
    sqlite.close();
  });

  it('exempts protectedEntrySeqs in compactAndLearn and returns clean no-op when fewer than needed are eligible', async () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    const bb = new GroupBlackboardStore(sqlite.db);
    for (let i = 1; i <= BLACKBOARD_HIGH_WATERMARK; i += 1) {
      recordPostTurnEntry(bb, {
        conversationId: 'conv-compact',
        actorId: 'coder',
        summary: `Turn ${i}`,
        rawBytes: 32,
      });
    }

    // When 30 entries are protected, only 6 (< BLACKBOARD_FOLD_COUNT=20) are eligible with !force -> clean no-op
    const tooManyProtected = new Set(Array.from({ length: 30 }, (_, i) => i + 1));
    const noopRes = await compactAndLearn({
      conversationId: 'conv-compact',
      store: bb,
      protectedEntrySeqs: tooManyProtected,
    });
    assert.equal(noopRes.compacted, false);
    assert.equal(noopRes.foldedCount, 0);
    assert.equal(noopRes.newLeaseEpoch, 0);

    // Protect E-1..E-4 -> 32 eligible >= 20 -> folds E-5..E-24, keeping E-1..E-4 unarchived!
    const protectedSet = new Set([1, 2, 3, 4]);
    const compacted = await compactAndLearn({
      conversationId: 'conv-compact',
      store: bb,
      protectedEntrySeqs: protectedSet,
    });
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.foldedCount, 20);
    const remainingSeqs = bb.listEntries('conv-compact', { archived: false, order: 'asc' }).map((e) => e.entrySeq);
    assert.deepEqual(remainingSeqs.slice(0, 4), [1, 2, 3, 4]);
    assert.equal(remainingSeqs.length, 16);
    sqlite.close();
  });

  it('builds L1.5 handoff section between L1 and L2, filters worker_brief/verifier_audit presets, and emits delta/snapshot affairs blocks', () => {
    const affairs = {
      done: [],
      awaitingVerify: [
        {
          id: 'a-2',
          conversationId: 'conv-1',
          affairKey: 'A-2',
          status: 'awaiting_verify' as const,
          title: 'Audit auth patch',
          outcome: null,
          owner: 'lead',
          assignee: 'verifier',
          workflowRunId: 'run-1',
          stage: 'verify',
          dependsOn: [],
          fromEntries: ['E-2'],
          files: ['src/auth.ts'],
          revision: 2,
          verdict: 'pending' as const,
          deliverables: [],
          evidence: [],
          updatedAt: '2026-12-07T18:10:00.000Z',
          createdAt: '2026-12-07T18:00:00.000Z',
        },
      ],
      inProgress: [
        {
          id: 'a-1',
          conversationId: 'conv-1',
          affairKey: 'A-1',
          status: 'in_progress' as const,
          title: 'Implement delta push',
          outcome: null,
          owner: 'lead',
          assignee: 'worker-1',
          workflowRunId: 'run-1',
          stage: 'implement',
          dependsOn: [],
          fromEntries: ['E-1'],
          files: ['src/perception-distiller.ts'],
          revision: 3,
          verdict: 'pending' as const,
          deliverables: [],
          evidence: [],
          updatedAt: '2026-12-07T18:20:00.000Z',
          createdAt: '2026-12-07T18:00:00.000Z',
        },
      ],
      todo: [],
      dropped: [],
    };
    const workflow = {
      definition: null,
      activeRun: {
        runId: 'run-1',
        conversationId: 'conv-1',
        workflowId: 'wf-1',
        workflowName: 'Standard Loop',
        status: 'running' as const,
        currentStageId: 'implement',
        affairId: 'A-1',
        stages: [{ id: 'implement', label: 'Implement' }],
        stageStates: { implement: { status: 'running' as const } },
        activatedBy: 'lead',
        startedAt: '2026-12-07T18:00:00.000Z',
        updatedAt: '2026-12-07T18:20:00.000Z',
      },
      recentRuns: [],
    };

    // L1.5 handoff formatting
    const l15 = buildL15HandoffLines(affairs, workflow);
    assert.equal(l15.l15ActiveAffairs.length, 2);
    assert.match(l15.l15ActiveWorkflow ?? '', /run=run-1/);
    const packet = buildEpochHandoffPacket({
      epochNo: 2,
      l1VerbatimPins: ['G-1: Strict ESM'],
      affairs,
      workflow,
      l2Milestones: ['E-1 [lead] Setup'],
      recentTurns: [],
    });
    const prompt = formatEpochHandoffPrompt(packet);
    const l1Idx = prompt.indexOf('## L1 Verbatim Pin');
    const l15Idx = prompt.indexOf('## L1.5 Active Affairs & Workflow Run');
    const l2Idx = prompt.indexOf('## L2 Distilled Milestones');
    assert.ok(l1Idx >= 0 && l15Idx > l1Idx && l2Idx > l15Idx);

    // Empty L1.5 omitted cleanly
    const emptyPrompt = formatEpochHandoffPrompt(
      buildEpochHandoffPacket({ epochNo: 2, l1VerbatimPins: ['G-1: Strict ESM'], l2Milestones: [] }),
    );
    assert.equal(emptyPrompt.includes('## L1.5'), false);

    // Delta & snapshot prompt block emission
    const afterAllUpdated = Date.parse('2026-12-07T18:25:00.000Z');
    assert.equal(buildAffairsPromptBlock({ mode: 'delta', affairs, workflow, afterMs: afterAllUpdated }), '');
    const beforeLatest = Date.parse('2026-12-07T18:15:00.000Z');
    const deltaBlock = buildAffairsPromptBlock({ mode: 'delta', affairs, workflow, afterMs: beforeLatest });
    assert.match(deltaBlock, /^<group_affairs_delta>[\s\S]*A-1[\s\S]*<\/group_affairs_delta>$/);
    assert.equal(deltaBlock.includes('A-2'), false);
    const snapBlock = buildAffairsPromptBlock({ mode: 'snapshot', affairs, workflow });
    assert.match(snapBlock, /^<group_affairs>[\s\S]*A-1[\s\S]*A-2[\s\S]*<\/group_affairs>$/);
    assert.equal(buildAffairsPromptBlock({ mode: 'snapshot', affairs: { done: [], awaitingVerify: [], inProgress: [], todo: [] }, workflow: null }), '');

    // Wire into assembleBlackboardOutboundPrompt
    const sqlite = new DaemonSqliteStore(':memory:');
    const bb = new GroupBlackboardStore(sqlite.db);
    const e1 = recordPostTurnEntry(bb, { conversationId: 'conv-1', actorId: 'lead', summary: 'Started', rawBytes: 20 });
    bb.upsertCursor({ conversationId: 'conv-1', partnerId: 'worker-1', lastSeenEntrySeq: e1.entrySeq, lastTurnAtMs: beforeLatest });
    const outboundDelta = assembleBlackboardOutboundPrompt({
      userText: 'Continue',
      conversationId: 'conv-1',
      partnerId: 'worker-1',
      store: bb,
      hasActiveEngineSession: true,
      affairs,
      workflow,
    });
    assert.equal(outboundDelta.mode, 'delta');
    assert.match(outboundDelta.prompt, /<group_affairs_delta>/);
    sqlite.close();

    // worker_brief and verifier_audit presets
    const sample = {
      conversationId: 'conv-1',
      digests: { global: [{ keyId: 'G-1' }], workspace: [{ keyId: 'W-1' }], group: [{ keyId: 'S-1' }] },
      affairs,
      entries: [
        buildProjectedEntry({
          id: 'e-1',
          conversationId: 'conv-1',
          entrySeq: 1,
          actorId: 'lead',
          summary: 'Summary',
          rawMessageId: 'm-1',
          rawBytes: 10,
          touchedFiles: ['src/auth.ts'],
          archived: false,
          createdAt: '2026-12-07T18:00:00.000Z',
          topic: 'Auth',
          affairId: 'A-1',
          payload: {
            userRequest: { raw: 'Verbatim user text', messageId: 'm-1' },
            companionUnderstanding: { inferredIntent: 'Fix auth' },
            botReply: { summary: 'Verbose bot reply' },
          },
        }),
      ],
    };
    const wb = projectBlackboardPayload(sample, { preset: 'worker_brief' });
    assert.deepEqual(Object.keys((wb.entries as Array<Record<string, unknown>>)[0]!).sort(), [
      'affairId',
      'companionUnderstanding',
      'entrySeq',
      'topic',
      'touchedFiles',
    ]);
    const va = projectBlackboardPayload(sample, { preset: 'verifier_audit' });
    assert.deepEqual(Object.keys((va.entries as Array<Record<string, unknown>>)[0]!).sort(), [
      'affairId',
      'entrySeq',
      'topic',
      'touchedFiles',
      'userRequest',
    ]);
  });
});
