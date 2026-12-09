/**
 * Purpose: Unit tests for T35 Pillar 1 (schema migration, OCC/3-way merge, role write-ownership, MAX_SPLIT_ITEMS=5) and Pillar 2 (orthogonal verdict rewind & close).
 * Context: Verifies affair-occ-merge.ts, group-affairs-store.ts, companion-multi-item.ts, blackboard-schema.ts, and group-workflow-store.ts.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t35-occ-and-verdict.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite, node:test, and node:assert/strict.
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  AffairRevisionConflictError,
  AffairRoleForbiddenError,
} from '../src/blackboard/affair-occ-merge.ts';
import {
  MAX_SPLIT_ITEMS,
  parseBeat2MultiItems,
  persistBeat2RichEntries,
} from '../src/blackboard/companion-multi-item.ts';
import { GroupAffairsStore } from '../src/blackboard/group-affairs-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { GroupWorkflowStore } from '../src/blackboard/group-workflow-store.ts';
import { initializeBlackboardSchema } from '../src/db/blackboard-schema.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';

describe('T35 Pillar 1: Legacy Migration, OCC 3-Way Merge, Role Ownership & Split Cap', () => {
  it('idempotently migrates legacy group_blackboard_affairs without OCC/verdict columns', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE group_blackboard_affairs (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        affair_key TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        outcome TEXT,
        owner TEXT,
        assignee TEXT,
        workflow_run_id TEXT,
        stage TEXT,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        from_entries_json TEXT NOT NULL DEFAULT '[]',
        files_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(conversation_id, affair_key)
      );
      INSERT INTO group_blackboard_affairs
        (id, conversation_id, affair_key, status, title, updated_at, created_at)
      VALUES ('legacy-1', 'conv-mig', 'A-1', 'in_progress', 'Legacy affair', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');
    `);

    initializeBlackboardSchema(db);
    initializeBlackboardSchema(db);

    const cols = (db.prepare('PRAGMA table_info(group_blackboard_affairs)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    for (const expected of ['revision', 'verdict', 'deliverables_json', 'evidence_json']) {
      assert.ok(cols.includes(expected), `missing migrated column ${expected}`);
    }

    const affairs = new GroupAffairsStore(db);
    const rec = affairs.getAffairByKey('conv-mig', 'A-1');
    assert.ok(rec);
    assert.equal(rec.revision, 1);
    assert.equal(rec.verdict, 'pending');
    assert.deepEqual(rec.deliverables, []);
    assert.deepEqual(rec.evidence, []);
    db.close();
  });

  it('supports OCC exact match, 3-way orthogonal merge (stage vs deliverable/files/fromEntries & assignee), and 409 clash', () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    const affairs = new GroupAffairsStore(sqlite.db);
    affairs.applyAffairPatches('conv-occ', [{ action: 'ADD', title: 'Concurrent task', status: 'in_progress' }]);
    assert.equal(affairs.getAffairByKey('conv-occ', 'A-1')?.revision, 1);

    // Exact match increments revision -> 2
    affairs.applyAffairPatches('conv-occ', [{
      action: 'UPDATE',
      affairKey: 'A-1',
      actorRole: 'lead',
      expectedRevision: 1,
      stage: 'implement',
    }]);
    assert.equal(affairs.getAffairByKey('conv-occ', 'A-1')?.revision, 2);

    // Stale expectedRevision=1 touching orthogonal deliverable/files/fromEntries -> auto-merges -> 3
    affairs.applyAffairPatches('conv-occ', [{
      action: 'UPDATE',
      affairKey: 'A-1',
      actorRole: 'worker',
      expectedRevision: 1,
      fromEntries: ['E-3'],
      files: ['src/feature.ts'],
      deliverable: {
        actorId: 'worker-1',
        summary: 'Implemented feature',
        files: ['src/feature.ts'],
        checks: ['npm test'],
        recordedAt: '2026-12-07T18:00:00.000Z',
      },
    }]);
    const rev3 = affairs.getAffairByKey('conv-occ', 'A-1')!;
    assert.equal(rev3.revision, 3);
    assert.equal(rev3.stage, 'implement');
    assert.deepEqual(rev3.fromEntries, ['E-3']);
    assert.deepEqual(rev3.files, ['src/feature.ts']);
    assert.equal(rev3.deliverables.length, 1);

    // Stale expectedRevision=1 touching orthogonal scalar field `assignee` -> auto-merges -> 4
    affairs.applyAffairPatches('conv-occ', [{
      action: 'UPDATE',
      affairKey: 'A-1',
      actorRole: 'lead',
      expectedRevision: 1,
      assignee: 'lo-worker',
    }]);
    const rev4 = affairs.getAffairByKey('conv-occ', 'A-1')!;
    assert.equal(rev4.revision, 4);
    assert.equal(rev4.stage, 'implement');
    assert.equal(rev4.assignee, 'lo-worker');

    // Stale expectedRevision=1 colliding on same scalar field (`stage` and `status`) -> 409 REVISION_CONFLICT
    assert.throws(
      () => affairs.applyAffairPatches('conv-occ', [{
        action: 'UPDATE',
        affairKey: 'A-1',
        actorRole: 'lead',
        expectedRevision: 1,
        stage: 'verify',
      }]),
      (err: unknown) =>
        err instanceof AffairRevisionConflictError &&
        err.status === 409 &&
        err.code === 'REVISION_CONFLICT' &&
        err.conflictField === 'stage' &&
        err.latestRecord.revision === 4,
    );

    // Lead updates status at rev 4 -> 5; stale expectedRevision=4 colliding on `status` -> 409
    affairs.applyAffairPatches('conv-occ', [{
      action: 'UPDATE',
      affairKey: 'A-1',
      actorRole: 'lead',
      expectedRevision: 4,
      status: 'awaiting_verify',
    }]);
    assert.throws(
      () => affairs.applyAffairPatches('conv-occ', [{
        action: 'UPDATE',
        affairKey: 'A-1',
        actorRole: 'lead',
        expectedRevision: 4,
        status: 'done',
      }]),
      (err: unknown) =>
        err instanceof AffairRevisionConflictError &&
        err.status === 409 &&
        err.code === 'REVISION_CONFLICT' &&
        err.conflictField === 'status' &&
        err.latestRecord.revision === 5,
    );
    sqlite.close();
  });

  it('enforces role write-ownership for companion, worker, and verifier', () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    const affairs = new GroupAffairsStore(sqlite.db);
    affairs.applyAffairPatches('conv-roles', [{
      action: 'ADD',
      title: 'Role guarded task',
      status: 'in_progress',
      assignee: 'worker-a',
      workflowRunId: 'wf-1',
      stage: 'implement',
    }]);

    // Companion cannot overwrite Lead-owned fields on in_progress or awaiting_verify, but appends fromEntries/files
    affairs.applyAffairPatches('conv-roles', [{
      action: 'DONE',
      affairKey: 'A-1',
      actorRole: 'companion',
      status: 'todo',
      stage: 'other',
      assignee: 'hijacked',
      workflowRunId: 'wf-other',
      verdict: 'passed',
      fromEntries: ['E-5'],
      files: ['a.ts'],
    }]);
    const afterCompanion1 = affairs.getAffairByKey('conv-roles', 'A-1')!;
    assert.equal(afterCompanion1.status, 'in_progress');
    assert.equal(afterCompanion1.stage, 'implement');
    assert.equal(afterCompanion1.assignee, 'worker-a');
    assert.equal(afterCompanion1.workflowRunId, 'wf-1');
    assert.equal(afterCompanion1.verdict, 'pending');
    assert.deepEqual(afterCompanion1.fromEntries, ['E-5']);
    assert.deepEqual(afterCompanion1.files, ['a.ts']);

    // Worker cannot mark status='done' or verdict='passed'
    for (const forbidden of [
      { action: 'UPDATE' as const, affairKey: 'A-1', actorRole: 'worker' as const, status: 'done' as const },
      { action: 'UPDATE' as const, affairKey: 'A-1', actorRole: 'worker' as const, verdict: 'passed' as const },
      { action: 'DONE' as const, affairKey: 'A-1', actorRole: 'worker' as const },
    ]) {
      assert.throws(
        () => affairs.applyAffairPatches('conv-roles', [forbidden]),
        (err: unknown) => err instanceof AffairRoleForbiddenError && err.code === 'AFFAIR_ROLE_FORBIDDEN',
      );
    }

    // Worker CAN append deliverable & transition in_progress -> awaiting_verify
    affairs.applyAffairPatches('conv-roles', [{
      action: 'UPDATE',
      affairKey: 'A-1',
      actorRole: 'worker',
      status: 'awaiting_verify',
      deliverable: {
        actorId: 'worker-a',
        summary: 'Ready for audit',
        files: ['b.ts'],
        checks: ['tsc'],
        recordedAt: '2026-12-07T18:05:00.000Z',
      },
    }]);
    const awaiting = affairs.getAffairByKey('conv-roles', 'A-1')!;
    assert.equal(awaiting.status, 'awaiting_verify');
    assert.equal(awaiting.deliverables.length, 1);

    // Companion also cannot clobber awaiting_verify Lead fields, while appending files/fromEntries
    affairs.applyAffairPatches('conv-roles', [{
      action: 'DROP',
      affairKey: 'A-1',
      actorRole: 'companion',
      status: 'dropped',
      verdict: 'failed',
      fromEntries: ['E-6'],
      files: ['c.ts'],
    }]);
    const stillAwaiting = affairs.getAffairByKey('conv-roles', 'A-1')!;
    assert.equal(stillAwaiting.status, 'awaiting_verify');
    assert.equal(stillAwaiting.verdict, 'pending');
    assert.deepEqual(stillAwaiting.fromEntries, ['E-5', 'E-6']);

    // Verifier CAN append evidence and set verdict 'failed' then 'passed'
    affairs.applyAffairPatches('conv-roles', [{
      action: 'UPDATE',
      affairKey: 'A-1',
      actorRole: 'verifier',
      verdict: 'failed',
      evidence: {
        verifierId: 'lo-verifier',
        verdict: 'failed',
        summary: 'Missing boundary check',
        checks: ['unit'],
        failedCriteria: ['boundary check'],
        recordedAt: '2026-12-07T18:06:00.000Z',
      },
    }]);
    affairs.applyAffairPatches('conv-roles', [{
      action: 'UPDATE',
      affairKey: 'A-1',
      actorRole: 'verifier',
      verdict: 'passed',
      evidence: {
        verifierId: 'lo-verifier',
        verdict: 'passed',
        summary: 'Boundary check fixed',
        checks: ['unit'],
        recordedAt: '2026-12-07T18:07:00.000Z',
      },
    }]);
    const verified = affairs.getAffairByKey('conv-roles', 'A-1')!;
    assert.equal(verified.verdict, 'passed');
    assert.equal(verified.evidence.length, 2);
    sqlite.close();
  });

  it('caps Beat 2 split at MAX_SPLIT_ITEMS=5 (subIndex 0..4) with overflow consolidated in item 4', () => {
    assert.equal(MAX_SPLIT_ITEMS, 5);
    const sqlite = new DaemonSqliteStore(':memory:');
    const bb = new GroupBlackboardStore(sqlite.db);
    const affairs = new GroupAffairsStore(sqlite.db);

    const parsed = parseBeat2MultiItems({
      items: Array.from({ length: 7 }, (_, i) => ({
        topic: `Topic-${i}`,
        fact: `Fact-${i}`,
        bot_summary: `Reply-${i}`,
        affair_patch: { action: 'ADD', title: `Task-${i}` },
      })),
    });

    assert.equal(parsed.items.length, 5);
    assert.match(parsed.items[4]!.fact, /\[Overflow Checklist\]/);
    assert.match(parsed.items[4]!.fact, /Task-5/);
    assert.match(parsed.items[4]!.fact, /Task-6/);

    const persisted = persistBeat2RichEntries({
      store: bb,
      affairsStore: affairs,
      conversationId: 'conv-split',
      actorId: 'partner:lead',
      fact: 'Seven tasks',
      items: parsed.items,
      affairPatches: parsed.affairPatches,
    });
    assert.equal(persisted.entries.length, 5);
    assert.deepEqual(persisted.entries.map((e) => e.subIndex), [0, 1, 2, 3, 4]);
    assert.match(persisted.entries[4]!.fact ?? '', /\[Overflow Checklist\]/);
    assert.match(persisted.entries[4]!.fact ?? '', /Task-5/);
    assert.match(persisted.entries[4]!.fact ?? '', /Task-6/);
    sqlite.close();
  });
});

describe('T35 Pillar 2: GroupWorkflowStore Orthogonal Verdict Rewind & Closure', () => {
  it('rewinds currentStageId on failed verdict while keeping run running, then closes on passed verdict', () => {
    const sqlite = new DaemonSqliteStore(':memory:');
    const affairs = new GroupAffairsStore(sqlite.db);
    const wf = new GroupWorkflowStore(sqlite.db, { affairsStore: affairs });

    affairs.applyAffairPatches('conv-verdict', [{ action: 'ADD', title: 'Implement OCC', status: 'in_progress' }]);
    const { run } = wf.activateWorkflow('conv-verdict', {
      name: 'OCC Delivery',
      affairId: 'A-1',
      stages: [
        { id: 'design', label: 'Design' },
        { id: 'implement', label: 'Implement' },
        { id: 'verify', label: 'Verify' },
      ],
    });
    wf.advanceWorkflow('conv-verdict', { runId: run.runId, stageId: 'design', status: 'completed' });
    wf.advanceWorkflow('conv-verdict', { runId: run.runId, stageId: 'implement', status: 'completed' });

    const failed = wf.advanceWorkflow('conv-verdict', {
      runId: run.runId,
      stageId: 'verify',
      status: 'failed',
      verdict: 'failed',
      verifierId: 'lo-verifier',
      evidenceSummary: 'Missing 409 test',
      failedCriteria: ['409 test missing', 'stale rev merge unchecked'],
    });
    assert.equal(failed.run.status, 'running');
    assert.equal(failed.run.currentStageId, 'implement');

    const failedAffair = affairs.getAffairByKey('conv-verdict', 'A-1')!;
    assert.equal(failedAffair.verdict, 'failed');
    assert.equal(failedAffair.status, 'in_progress');
    assert.equal(failedAffair.evidence.length, 1);
    assert.deepEqual(failedAffair.evidence[0]?.failedCriteria, ['409 test missing', 'stale rev merge unchecked']);

    wf.advanceWorkflow('conv-verdict', { runId: run.runId, stageId: 'implement', status: 'completed' });
    const passed = wf.advanceWorkflow('conv-verdict', {
      runId: run.runId,
      stageId: 'verify',
      status: 'completed',
      verdict: 'passed',
      verifierId: 'lo-verifier',
      evidenceSummary: 'All criteria verified',
    });
    assert.equal(passed.run.status, 'completed');
    assert.equal(passed.run.currentStageId, null);

    const doneAffair = affairs.getAffairByKey('conv-verdict', 'A-1')!;
    assert.equal(doneAffair.status, 'done');
    assert.equal(doneAffair.verdict, 'passed');
    assert.equal(doneAffair.evidence.length, 2);
    sqlite.close();
  });
});
