/**
 * Purpose: Comprehensive unit and integration tests for Track T179 Lane A (Three-Tier Memory, MEMORY.md projection, Byte-0 tail injection, and blackboard.json done-cap).
 * Context: Verifies PartnerMemoryStore idempotent migration and scope isolation, atomic Markdown mirrors, coordinator prompt tail injection, and MAX_DISK_DONE_AFFAIRS=20 cap.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t179-three-tier-memory-and-projection.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test, node:sqlite, and node:assert/strict.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import {
  GroupAffairsStore,
  GroupBlackboardStore,
  MAX_DISK_DONE_AFFAIRS,
  PartnerMemoryStore,
  appendScopedPartnerMemoryTail,
  cleanupConversationMemoryFiles,
  cleanupPartnerMemoryFiles,
  projectGroupSharedMemoryMarkdown,
  projectPartnerDmMemoryMarkdown,
  projectPartnerGroupPrivateMemoryMarkdown,
  trimDiskBlackboardAffairs,
  type BlackboardAffairRecord,
  type BlackboardJsonProjection,
  type GroupAffairsSnapshot,
} from '../src/blackboard/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore */ }
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTempDb(): DatabaseSync {
  const dir = makeTempDir('t179-db-');
  const db = new DatabaseSync(path.join(dir, 't179.sqlite'));
  cleanups.push(() => db.close());
  return db;
}

function makeAffair(index: number, status: BlackboardAffairRecord['status'], updatedAt: string): BlackboardAffairRecord {
  return {
    id: `aff_${index}`,
    conversationId: 'conv_cap',
    affairKey: `A-${index}`,
    status,
    title: `Affair ${index}`,
    outcome: status === 'done' ? `Done ${index}` : null,
    owner: 'user',
    assignee: 'alice',
    workflowRunId: null,
    stage: null,
    dependsOn: [],
    fromEntries: [],
    files: [],
    revision: 1,
    verdict: status === 'done' ? 'passed' : 'pending',
    deliverables: [],
    evidence: [],
    updatedAt,
    createdAt: '2026-12-01T00:00:00.000Z',
  };
}

describe('Track T179 Lane A: Three-Tier PartnerMemoryStore Migration & Strict Isolation', () => {
  it('idempotently migrates legacy partner_memories table, backfills scope_id, and preserves DM defaults', () => {
    const db = createTempDb();
    db.exec(`
      CREATE TABLE partner_memories (
        id TEXT PRIMARY KEY, partner_id TEXT NOT NULL, workspace_root TEXT NOT NULL DEFAULT '*',
        category TEXT NOT NULL, key_slug TEXT NOT NULL, content TEXT NOT NULL,
        source_conversation_id TEXT DEFAULT NULL, confidence REAL NOT NULL DEFAULT 0.8,
        status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO partner_memories (id, partner_id, workspace_root, category, key_slug, content, created_at, updated_at)
      VALUES ('legacy_1', 'alice', '/workspace/legacy-repo', 'preference', 'style', 'Concise bullets', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      INSERT INTO partner_memories (id, partner_id, workspace_root, category, key_slug, content, created_at, updated_at)
      VALUES ('legacy_2', 'alice', '*', 'workflow', 'tests', 'Run unit tests', '2026-12-01T01:00:00.000Z', '2026-12-01T01:00:00.000Z');
    `);

    const store1 = new PartnerMemoryStore(db);
    const store2 = new PartnerMemoryStore(db); // Idempotent second construction

    const cols = db.prepare('PRAGMA table_info(partner_memories)').all() as Array<{ name: string }>;
    assert.ok(cols.some((c) => c.name === 'scope_kind'));
    assert.ok(cols.some((c) => c.name === 'scope_id'));

    const legacy1 = store2.getById('legacy_1');
    assert.equal(legacy1?.scopeKind, 'dm');
    assert.equal(legacy1?.scopeId, '/workspace/legacy-repo');

    const legacy2 = store2.getById('legacy_2');
    assert.equal(legacy2?.scopeKind, 'dm');
    assert.equal(legacy2?.scopeId, '*');

    const dmListed = store1.listActiveMemories({ partnerId: 'alice', workspaceRoot: '/workspace/legacy-repo' });
    assert.deepEqual(dmListed.map((m) => m.id), ['legacy_2', 'legacy_1']);
  });

  it('strictly isolates dm vs group_private by (partnerId, scopeKind, scopeId) and supports cleanup helpers', () => {
    const db = createTempDb();
    const store = new PartnerMemoryStore(db);

    assert.throws(
      () => store.upsertMemory({
        partnerId: 'alice', scopeKind: 'group_private', scopeId: '   ',
        category: 'fact', keySlug: 'bad', content: 'Missing conversationId',
      }),
      /non-empty scopeId/,
    );

    const dmMem = store.upsertMemory({
      partnerId: 'alice', workspaceRoot: '/workspace/app', category: 'preference',
      keySlug: 'shared-slug', content: 'DM private preference', nowIso: '2026-12-10T01:00:00.000Z',
    });
    const gpAliceConv1 = store.upsertMemory({
      partnerId: 'alice', scopeKind: 'group_private', scopeId: 'conv_g1',
      category: 'preference', keySlug: 'shared-slug', content: 'Alice private note in group 1',
      nowIso: '2026-12-10T02:00:00.000Z',
    });
    const gpAliceConv2 = store.upsertMemory({
      partnerId: 'alice', scopeKind: 'group_private', scopeId: 'conv_g2',
      category: 'decision', keySlug: 'g2-note', content: 'Alice private note in group 2',
      nowIso: '2026-12-10T03:00:00.000Z',
    });
    const gpBobConv1 = store.upsertMemory({
      partnerId: 'bob', scopeKind: 'group_private', scopeId: 'conv_g1',
      category: 'fact', keySlug: 'bob-secret', content: 'Bob private note in group 1',
      nowIso: '2026-12-10T04:00:00.000Z',
    });

    // DM query never sees group_private; DM keySlug was not superseded by group_private upsert
    assert.equal(store.getById(dmMem.id)?.status, 'active');
    assert.deepEqual(
      store.listActiveMemories({ partnerId: 'alice', workspaceRoot: '/workspace/app' }).map((m) => m.id),
      [dmMem.id],
    );

    // Group private query never sees DM, other groups, or other partners
    assert.deepEqual(
      store.listActiveMemories({ partnerId: 'alice', scopeKind: 'group_private', scopeId: 'conv_g1' }).map((m) => m.id),
      [gpAliceConv1.id],
    );
    assert.deepEqual(
      store.listActiveMemories({ partnerId: 'bob', scopeKind: 'group_private', scopeId: 'conv_g1' }).map((m) => m.id),
      [gpBobConv1.id],
    );
    assert.deepEqual(store.listGroupPrivateConversationIds('alice'), ['conv_g1', 'conv_g2']);

    // Scoped prune only affects that (partnerId, group_private, scopeId)
    for (let i = 0; i < 3; i += 1) {
      store.upsertMemory({
        partnerId: 'alice', scopeKind: 'group_private', scopeId: 'conv_g1',
        category: 'fact', keySlug: `extra-${i}`, content: `Extra ${i}`,
        nowIso: `2026-12-10T05:0${i}:00.000Z`,
      });
    }
    const pruned = store.pruneExcessMemories('alice', null, 2, { scopeKind: 'group_private', scopeId: 'conv_g1' });
    assert.equal(pruned, 2);
    assert.equal(store.listActiveMemories({ partnerId: 'alice', scopeKind: 'group_private', scopeId: 'conv_g1' }).length, 2);
    assert.equal(store.listActiveMemories({ partnerId: 'alice', scopeKind: 'group_private', scopeId: 'conv_g2' }).length, 1);
    assert.equal(store.listActiveMemories({ partnerId: 'alice', workspaceRoot: '/workspace/app' }).length, 1);

    // Cleanup helpers
    assert.equal(store.deleteGroupPrivateMemoriesForConversation('conv_g1'), 5); // 4 alice (active+superseded) + 1 bob
    assert.deepEqual(store.listGroupPrivateConversationIds('alice'), ['conv_g2']);
    assert.equal(store.getById(gpAliceConv2.id)?.status, 'active');
    assert.equal(store.deleteMemoriesForPartner('alice'), 2); // dmMem + gpAliceConv2
    assert.equal(store.listActiveMemories({ partnerId: 'alice', workspaceRoot: '/workspace/app' }).length, 0);
  });
});

describe('Track T179 Lane A: Atomic MEMORY.md Projection & Cleanup', () => {
  it('writes DM, group-private, and group-shared MEMORY.md atomically, validates IDs, and cleans up files', () => {
    const stateDir = makeTempDir('t179-proj-');
    const db = createTempDb();
    const store = new PartnerMemoryStore(db);

    const dmRec = store.upsertMemory({
      partnerId: 'alice', workspaceRoot: '/workspace/core', category: 'preference',
      keySlug: 'ts-strict', content: 'Always keep erasableSyntaxOnly true',
    });
    const gpRec = store.upsertMemory({
      partnerId: 'alice', scopeKind: 'group_private', scopeId: 'conv_team',
      category: 'workflow', keySlug: 'review-first', content: 'Check PR tests before replying',
    });

    const dmPath = projectPartnerDmMemoryMarkdown({
      stateDir, partnerId: 'alice', partnerName: 'Alice', memories: [dmRec, gpRec],
    });
    assert.equal(dmPath, path.join(stateDir, 'partners', 'alice', 'MEMORY.md'));
    const dmMd = fs.readFileSync(dmPath, 'utf8');
    assert.match(dmMd, /ts-strict/);
    assert.doesNotMatch(dmMd, /review-first/);

    const gpPath = projectPartnerGroupPrivateMemoryMarkdown({
      stateDir, conversationId: 'conv_team', partnerId: 'alice', partnerName: 'Alice', groupTitle: 'Core Team', memories: [dmRec, gpRec],
    });
    assert.equal(gpPath, path.join(stateDir, 'groups', 'conv_team', 'partners', 'alice', 'MEMORY.md'));
    const gpMd = fs.readFileSync(gpPath, 'utf8');
    assert.match(gpMd, /review-first/);
    assert.doesNotMatch(gpMd, /ts-strict/);

    const sharedPath = projectGroupSharedMemoryMarkdown({
      stateDir,
      conversationId: 'conv_team',
      groupTitle: 'Core Team',
      digests: [
        { id: 'd1', scopeType: 'global', conversationId: null, keyId: 'G-1', content: 'Node >= 22.18 ESM', status: 'active', supersededBy: null, updatedAt: '2026-12-10T00:00:00.000Z' },
        { id: 'd2', scopeType: 'group', conversationId: 'conv_team', keyId: 'S-1', content: 'Freeze contracts before lane split', status: 'active', supersededBy: null, updatedAt: '2026-12-10T00:00:00.000Z' },
        { id: 'd3', scopeType: 'workspace', conversationId: 'conv_team', keyId: 'W-1', content: 'Repo uses SQLite WAL', status: 'active', supersededBy: null, updatedAt: '2026-12-10T00:00:00.000Z' },
        { id: 'd4', scopeType: 'group', conversationId: 'conv_team', keyId: 'U-1', content: 'Host prefers concise status diffs', status: 'active', supersededBy: null, updatedAt: '2026-12-10T00:00:00.000Z' },
        { id: 'd5', scopeType: 'group', conversationId: 'conv_team', keyId: 'S-2', content: 'Old revoked digest', status: 'revoked', supersededBy: null, updatedAt: '2026-12-10T00:00:00.000Z' },
      ],
    });
    assert.equal(sharedPath, path.join(stateDir, 'groups', 'conv_team', 'MEMORY.md'));
    const sharedMd = fs.readFileSync(sharedPath, 'utf8');
    assert.match(sharedMd, /## Global Rules & Conventions \(G-\*\)/);
    assert.match(sharedMd, /\*\*G-1\*\*: Node >= 22\.18 ESM/);
    assert.match(sharedMd, /\*\*S-1\*\*: Freeze contracts before lane split/);
    assert.match(sharedMd, /\*\*W-1\*\*: Repo uses SQLite WAL/);
    assert.match(sharedMd, /\*\*U-1\*\*: Host prefers concise status diffs/);
    assert.doesNotMatch(sharedMd, /Old revoked digest/);

    // Verify no leftover temp files
    assert.equal(fs.readdirSync(path.dirname(dmPath)).some((f) => f.includes('.tmp-')), false);

    // Path-traversal validation
    assert.throws(() => projectPartnerDmMemoryMarkdown({ stateDir, partnerId: '../escape', memories: [] }), /Invalid partnerId/);
    assert.throws(() => projectGroupSharedMemoryMarkdown({ stateDir, conversationId: 'a/b', digests: [] }), /Invalid conversationId/);

    // Cascade cleanup helpers
    assert.equal(cleanupPartnerMemoryFiles(stateDir, 'alice'), true);
    assert.equal(fs.existsSync(dmPath), false);
    assert.equal(fs.existsSync(gpPath), false);
    assert.equal(fs.existsSync(sharedPath), true);

    assert.equal(cleanupConversationMemoryFiles(stateDir, 'conv_team'), true);
    assert.equal(fs.existsSync(sharedPath), false);
  });
});

describe('Track T179 Lane A: Byte-0 Cache-Safe Tail Injection & Coordinator Wiring', () => {
  it('injects Tier 1 dm memory on DM turns and Tier 2 group_private memory on group turns at tail only', () => {
    const stateDir = makeTempDir('t179-inj-');
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const now = new Date().toISOString();
    const wsDir = path.join(stateDir, 'workspace');

    store.createConversation({
      id: 'conv_dm_alice', kind: 'dm', title: 'DM Alice', replyMode: 'all', cwd: wsDir, keepAlive: true,
      members: [{ conversationId: 'conv_dm_alice', partnerId: 'alice', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });
    store.createConversation({
      id: 'conv_grp', kind: 'group', title: 'Dev Group', replyMode: 'mentioned', cwd: wsDir, keepAlive: true,
      members: [
        { conversationId: 'conv_grp', partnerId: 'alice', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 },
        { conversationId: 'conv_grp', partnerId: 'bob', harness: 'agy', role: 'specialist', position: 1, lastSeenSeq: 0 },
      ],
      createdAt: now, updatedAt: now,
    });

    const bb = new GroupBlackboardStore(store.db, { mbotDir: stateDir });
    const coord = new BlackboardCoordinator({
      store, blackboardStore: bb, orchestration: new PartnerOrchestrationHub(), stateDir,
      appendChatMessage: () => { throw new Error('unused'); },
    });

    coord.partnerMemoryStore.upsertMemory({
      partnerId: 'alice', scopeKind: 'dm', workspaceRoot: wsDir,
      category: 'preference', keySlug: 'dm-only', content: 'DM preference for Alice',
    });
    coord.partnerMemoryStore.upsertMemory({
      partnerId: 'alice', scopeKind: 'group_private', scopeId: 'conv_grp',
      category: 'workflow', keySlug: 'alice-grp-note', content: 'Alice group-private checklist',
    });
    coord.partnerMemoryStore.upsertMemory({
      partnerId: 'bob', scopeKind: 'group_private', scopeId: 'conv_grp',
      category: 'fact', keySlug: 'bob-grp-note', content: 'Bob confidential group note',
    });

    // Direct helper check: Byte-0 prefix preserved
    const basePrompt = 'SYSTEM_OR_USER_HEAD\n\nPlease review the patch.';
    const dmOut = appendScopedPartnerMemoryTail({
      prompt: basePrompt, store, memoryStore: coord.partnerMemoryStore, conversationId: 'conv_dm_alice', partnerId: 'alice',
    });
    assert.ok(dmOut.startsWith(basePrompt));
    assert.ok(dmOut.endsWith('</partner_companion_memory>'));
    assert.match(dmOut, /DM preference for Alice/);
    assert.doesNotMatch(dmOut, /Alice group-private checklist/);

    // Coordinator integration check on group turn: Alice gets only her group_private memory at tail
    const aliceGroupRes = coord.assembleOutboundPromptWithMeta({
      conversationId: 'conv_grp', partnerId: 'alice', userText: 'Ship Lane A',
    });
    assert.ok(aliceGroupRes.prompt.startsWith('Ship Lane A'));
    assert.ok(aliceGroupRes.prompt.endsWith('</partner_group_private_memory>'));
    assert.match(aliceGroupRes.prompt, /Alice group-private checklist/);
    assert.doesNotMatch(aliceGroupRes.prompt, /DM preference for Alice/);
    assert.doesNotMatch(aliceGroupRes.prompt, /Bob confidential group note/);

    // Bob gets only Bob's group_private memory
    const bobGroupRes = coord.assembleOutboundPromptWithMeta({
      conversationId: 'conv_grp', partnerId: 'bob', userText: 'Audit Lane A',
    });
    assert.match(bobGroupRes.prompt, /Bob confidential group note/);
    assert.doesNotMatch(bobGroupRes.prompt, /Alice group-private checklist/);
  });
});

describe('Track T179 Lane A: blackboard.json MAX_DISK_DONE_AFFAIRS=20 Cap & Shared MEMORY.md', () => {
  it('caps done affairs to 20 most recent on disk while keeping active buckets and full SQLite history', () => {
    assert.equal(MAX_DISK_DONE_AFFAIRS, 20);
    const doneAll = Array.from({ length: 26 }, (_, i) =>
      makeAffair(i + 1, 'done', `2026-12-${String((i % 26) + 1).padStart(2, '0')}T12:00:00.000Z`),
    );
    const snapshot: GroupAffairsSnapshot = {
      done: doneAll,
      awaitingVerify: [makeAffair(101, 'awaiting_verify', '2026-12-27T00:00:00.000Z')],
      inProgress: [makeAffair(102, 'in_progress', '2026-12-27T00:00:00.000Z')],
      todo: [makeAffair(103, 'todo', '2026-12-27T00:00:00.000Z')],
      dropped: [makeAffair(104, 'dropped', '2026-12-27T00:00:00.000Z')],
    };

    const trimmed = trimDiskBlackboardAffairs(snapshot);
    assert.equal(trimmed.done.length, 20);
    assert.equal(trimmed.done[0]?.affairKey, 'A-26');
    assert.equal(trimmed.done[19]?.affairKey, 'A-7');
    assert.equal(trimmed.awaitingVerify.length, 1);
    assert.equal(trimmed.inProgress.length, 1);
    assert.equal(trimmed.todo.length, 1);
    assert.equal(trimmed.dropped?.length, 1);

    // Full end-to-end GroupBlackboardStore.projectBlackboardJson + SQLite retention
    const stateDir = makeTempDir('t179-bbcap-');
    const db = createTempDb();
    const bb = new GroupBlackboardStore(db, { mbotDir: stateDir });
    const affairsStore = new GroupAffairsStore(db);

    for (let i = 1; i <= 25; i += 1) {
      affairsStore.applyAffairPatches('conv_cap', [
        { action: 'ADD', affairKey: `A-${i}`, title: `Task ${i}` },
        { action: 'DONE', affairKey: `A-${i}`, outcome: `Completed ${i}`, verdict: 'passed' },
      ]);
    }
    affairsStore.applyAffairPatches('conv_cap', [
      { action: 'ADD', affairKey: 'A-26', title: 'Active task', status: 'in_progress' },
    ]);

    bb.applyDigestPatches('conv_cap', [
      { op: 'ADD', scopeType: 'group', prefix: 'S', content: 'Cap disk done affairs at 20' },
    ]);

    const bbPath = bb.projectBlackboardJson('conv_cap');
    assert.ok(bbPath);
    const diskJson = JSON.parse(fs.readFileSync(bbPath, 'utf8')) as BlackboardJsonProjection;
    assert.equal(diskJson.affairs?.done.length, 20);
    assert.equal(diskJson.affairs?.inProgress.length, 1);
    assert.equal(affairsStore.listAffairs('conv_cap').done.length, 25);

    const sharedMdPath = path.join(stateDir, 'groups', 'conv_cap', 'MEMORY.md');
    assert.equal(fs.existsSync(sharedMdPath), true);
    assert.match(fs.readFileSync(sharedMdPath, 'utf8'), /Cap disk done affairs at 20/);
  });
});
