/**
 * Purpose: Unit tests for GroupAffairsStore, Beat 1/Beat 2 multi-item distillation, rich atomic entries, and blackboard.json projection.
 * Context: Verifies Track T34 Pillar 1 SQLite persistence, atomic transactions, affair linkage, and projection output.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/blackboard-affairs-and-multi-item.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite, node:test, and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  CompanionDistillerService,
  GroupAffairsStore,
  GroupBlackboardStore,
  parseBeat2MultiItems,
  parseCompanionOutput,
  persistBeat2RichEntries,
  type CompanionSessionRunner,
} from '../src/blackboard/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('T34 Pillar 1: GroupAffairsStore CRUD, Patches & Atomic Rollback', () => {
  it('supports ADD auto-numbering, upsert on existing key, UPDATE, DONE, DROP, workflow linking, and sorted snapshot', () => {
    const dir = makeTempDir('mbot-affairs-');
    const sqlite = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    const affairs = new GroupAffairsStore(sqlite.db);

    const addRes = affairs.applyAffairPatches('conv-a', [
      { action: 'ADD', title: 'Implement schema', status: 'in_progress', owner: 'user', files: ['src/schema.ts'] },
      { action: 'ADD', title: 'Write unit tests', dependsOn: ['A-1'], fromEntries: ['E-1'] },
    ]);
    assert.equal(addRes.applied, 2);
    assert.deepEqual(addRes.touchedKeys, ['A-1', 'A-2']);
    assert.equal(addRes.affairs.inProgress.length, 1);
    assert.equal(addRes.affairs.todo.length, 1);
    assert.equal(addRes.affairs.todo[0]?.affairKey, 'A-2');

    // Upsert existing explicit key A-1 instead of crashing
    affairs.applyAffairPatches('conv-a', [
      { action: 'ADD', affairKey: 'A-1', title: 'Implement schema v2', files: ['src/schema.ts', 'src/types.ts'] },
      { action: 'UPDATE', affairKey: 'A-2', assignee: 'partner:qa', fromEntries: ['E-1', 'E-2'] },
      { action: 'DONE', affairKey: 'A-1', outcome: 'Merged cleanly', stage: 'verify', files: ['src/index.ts'] },
    ]);

    const a1 = affairs.getAffairByKey('conv-a', 'a-1');
    assert.ok(a1);
    assert.equal(a1.status, 'done');
    assert.equal(a1.title, 'Implement schema v2');
    assert.equal(a1.outcome, 'Merged cleanly');
    assert.deepEqual(a1.files, ['src/schema.ts', 'src/types.ts', 'src/index.ts']);

    const linked = affairs.linkWorkflowToAffair('conv-a', 'A-2', 'run-1', 'implement');
    assert.ok(linked);
    assert.equal(linked.status, 'in_progress');
    assert.equal(linked.workflowRunId, 'run-1');
    assert.equal(linked.stage, 'implement');
    assert.equal(affairs.linkWorkflowToAffair('conv-a', 'A-99', 'run-x', 's1'), null);

    const dropRes = affairs.applyAffairPatches('conv-a', [
      { action: 'DROP', affairKey: 'A-2', outcome: 'Superseded by A-3' },
    ]);
    assert.equal(dropRes.affairs.done.length, 1);
    assert.equal(dropRes.affairs.inProgress.length, 0);
    assert.equal(dropRes.affairs.dropped?.length, 1);
    assert.equal(dropRes.affairs.dropped?.[0]?.outcome, 'Superseded by A-3');

    // Separate conversation has independent numbering starting at A-1
    const convB = affairs.applyAffairPatches('conv-b', [{ action: 'ADD', title: 'Conv B affair' }]);
    assert.deepEqual(convB.touchedKeys, ['A-1']);
    sqlite.close();
  });

  it('rolls back entire transaction when any patch in a batch fails', () => {
    const dir = makeTempDir('mbot-affairs-tx-');
    const sqlite = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    const affairs = new GroupAffairsStore(sqlite.db);

    affairs.applyAffairPatches('conv-tx', [{ action: 'ADD', title: 'Initial stable affair' }]);
    assert.throws(() => {
      affairs.applyAffairPatches('conv-tx', [
        { action: 'ADD', title: 'Should roll back' },
        { action: 'UPDATE', affairKey: 'A-404', title: 'Missing key' },
      ]);
    }, /Affair not found: A-404/);

    const snap = affairs.listAffairs('conv-tx');
    assert.equal(snap.todo.length, 1);
    assert.equal(snap.todo[0]?.affairKey, 'A-1');
    assert.equal(affairs.getAffairByKey('conv-tx', 'A-2'), null);
    sqlite.close();
  });
});

describe('T34 Pillar 1: Beat 1 Understanding, Beat 2 Multi-Item Splitting & Projection', () => {
  it('parses Beat 1 normalized/corrections and passes them through CompanionDistillerService', async () => {
    const runner: CompanionSessionRunner = {
      async runTurn() {
        return {
          companionSessionId: 'comp-b1',
          outputText: JSON.stringify({
            _think: 'User corrected target file path.',
            fact: 'User clarified parser target is companion-multi-item.ts.',
            inferred_intent: '目标: 使用新解析模块',
            anchors: ['companion-multi-item.ts'],
            brief: 'Use companion-multi-item.ts instead of old parser.',
            normalized: 'Parse multi-item Beat 2 responses in companion-multi-item.ts.',
            corrections: ['Target file is companion-multi-item.ts, not legacy-parser.ts'],
          }),
        };
      },
    };
    const distiller = new CompanionDistillerService({ runner });
    const brief = await distiller.runBeat1PreTurn({
      conversationId: 'conv-b1',
      userText: 'Wait, put it in companion-multi-item.ts instead of that old file.',
    });
    assert.ok(brief);
    assert.equal(brief.normalized, 'Parse multi-item Beat 2 responses in companion-multi-item.ts.');
    assert.deepEqual(brief.corrections, ['Target file is companion-multi-item.ts, not legacy-parser.ts']);
  });

  it('splits compound Beat 2 output into atomic sub_index entries linked to auto-assigned affairs and projects blackboard.json', async () => {
    const dir = makeTempDir('mbot-multi-item-');
    const mbotDir = path.join(dir, '.mbot');
    const sqlite = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    const bb = new GroupBlackboardStore(sqlite.db, { mbotDir });
    const affairsStore = new GroupAffairsStore(sqlite.db);

    const rawCompanionJson = JSON.stringify({
      _think: 'User asked for two unrelated tasks: auth bugfix and README update.',
      fact: 'Fixed auth bug and updated README docs.',
      inferred_intent: '目标: 同步完成认证修复与文档更新',
      anchors: ['src/auth.ts', 'README.md'],
      items: [
        {
          topic: 'Auth Bugfix',
          fact: 'Fixed token expiry check in auth.ts.',
          inferred_intent: '目标: 修复过期校验',
          user_request: 'Fix token expiry bug in auth.ts',
          bot_summary: 'Updated verifyToken expiry comparison.',
          deliverables: ['src/auth.ts'],
          affair_patch: { action: 'ADD', status: 'done', title: 'Fix token expiry', outcome: 'Fixed and verified', files: ['src/auth.ts'] },
        },
        {
          topic: 'Docs Refresh',
          fact: 'Queued README deployment section update.',
          inferred_intent: '目标: 更新部署文档',
          user_request: 'Also update README deployment steps',
          bot_summary: 'Outlined deployment section TODO.',
          deliverables: ['README.md'],
          affair_patch: { action: 'ADD', status: 'todo', title: 'Update README deployment steps', files: ['README.md'] },
        },
      ],
    });

    const parsed = parseCompanionOutput(rawCompanionJson, 'fallback');
    assert.equal(parsed.items?.length, 2);
    assert.equal(parsed.affairPatches?.length, 2);

    const persisted = persistBeat2RichEntries({
      store: bb,
      affairsStore,
      conversationId: 'conv-multi',
      actorId: 'partner:lead',
      fact: parsed.fact,
      inferredIntent: parsed.inferredIntent,
      anchors: parsed.anchors,
      normalized: 'Normalized compound turn',
      corrections: ['Keep auth and docs separate'],
      userText: 'Fix token expiry bug in auth.ts and update README deployment steps',
      rawMessageId: 'msg-compound-1',
      touchedFiles: ['src/auth.ts', 'README.md'],
      items: parsed.items,
      affairPatches: parsed.affairPatches,
    });

    assert.equal(persisted.entries.length, 2);
    assert.equal(persisted.entries[0]?.entrySeq, 1);
    assert.equal(persisted.entries[0]?.subIndex, 0);
    assert.equal(persisted.entries[0]?.topic, 'Auth Bugfix');
    assert.equal(persisted.entries[0]?.affairId, 'A-1');
    assert.equal(persisted.entries[0]?.payload?.botReply?.summary, 'Updated verifyToken expiry comparison.');
    assert.deepEqual(persisted.entries[0]?.payload?.botReply?.deliverables, ['src/auth.ts']);

    assert.equal(persisted.entries[1]?.entrySeq, 2);
    assert.equal(persisted.entries[1]?.subIndex, 1);
    assert.equal(persisted.entries[1]?.topic, 'Docs Refresh');
    assert.equal(persisted.entries[1]?.affairId, 'A-2');

    assert.deepEqual(persisted.touchedAffairKeys, ['A-1', 'A-2']);
    assert.deepEqual(persisted.affairs.done[0]?.fromEntries, ['E-1']);
    assert.deepEqual(persisted.affairs.todo[0]?.fromEntries, ['E-2']);

    // Search matches topic, affairId, and payload_json
    const searchTopic = bb.searchBlackboard('Docs Refresh', { conversationId: 'conv-multi' });
    assert.equal(searchTopic.entries.length, 1);
    assert.equal(searchTopic.entries[0]?.entrySeq, 2);

    // Verify blackboard.json projection includes rich entries & affairs
    bb.setProjectionExtrasProvider((cid) =>
      cid === 'conv-multi'
        ? { workflow: { definition: null, activeRun: null, recentRuns: [] } }
        : undefined,
    );
    const outPath = bb.projectBlackboardJson('conv-multi');
    assert.ok(outPath && fs.existsSync(outPath));
    const projected = JSON.parse(fs.readFileSync(outPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
      affairs: { done: unknown[]; todo: unknown[] };
      workflow?: { definition: null; activeRun: null; recentRuns: unknown[] };
    };
    assert.equal(projected.entries.length, 2);
    assert.equal(projected.entries[0]?.topic, 'Auth Bugfix');
    assert.equal(projected.entries[0]?.affairId, 'A-1');
    assert.equal(projected.entries[0]?.subIndex, 0);
    assert.ok(projected.entries[0]?.userRequest);
    assert.ok(projected.entries[0]?.companionUnderstanding);
    assert.ok(projected.entries[0]?.botReply);
    assert.equal(projected.affairs.done.length, 1);
    assert.equal(projected.affairs.todo.length, 1);
    assert.deepEqual(projected.workflow, { definition: null, activeRun: null, recentRuns: [] });
    sqlite.close();
  });

  it('handles single-item fallback, legacy NULL payload rows, and caps items/patches cleanly', () => {
    const dir = makeTempDir('mbot-single-fallback-');
    const sqlite = new DaemonSqliteStore(path.join(dir, 'daemon.sqlite'));
    const bb = new GroupBlackboardStore(sqlite.db, { mbotDir: path.join(dir, '.mbot') });

    // Legacy row with NULL payload_json
    const legacy = bb.appendEntry({
      conversationId: 'conv-single',
      actorId: 'user',
      summary: 'Legacy summary',
      fact: 'Legacy fact',
    });
    assert.equal(legacy.payload, null);
    assert.equal(legacy.affairId, null);
    assert.equal(legacy.subIndex, 0);

    // Single-item Beat 2 without items[]
    const single = persistBeat2RichEntries({
      store: bb,
      conversationId: 'conv-single',
      actorId: 'partner:dev',
      fact: 'Implemented single feature.',
      inferredIntent: '目标: 完成单任务',
      userText: 'Build feature X',
      assistantReply: 'Built feature X and ran tests.',
      affairPatches: [{ action: 'ADD', title: 'Build feature X', status: 'in_progress' }],
    });
    assert.equal(single.entries.length, 1);
    assert.equal(single.entries[0]?.subIndex, 0);
    assert.equal(single.entries[0]?.affairId, 'A-1');
    assert.equal(single.entries[0]?.payload?.userRequest?.raw, 'Build feature X');
    assert.deepEqual(single.affairs.inProgress[0]?.fromEntries, ['E-2']);

    // Capping check on parseBeat2MultiItems
    const many = parseBeat2MultiItems({
      items: Array.from({ length: 12 }, (_, i) => ({
        topic: `T${i}`,
        fact: `Fact ${i}`,
        affair_patch: { action: 'ADD', title: `Affair ${i}` },
      })),
      affair_patches: Array.from({ length: 10 }, (_, i) => ({ action: 'ADD', title: `Top ${i}` })),
    });
    assert.equal(many.items.length, 5);
    assert.match(many.items[4]?.fact ?? '', /\[Overflow Checklist\]/);
    assert.match(many.items[4]?.affairPatch?.outcome ?? '', /Affair 5/);
    assert.equal(many.affairPatches.length, 12);
    sqlite.close();
  });
});
