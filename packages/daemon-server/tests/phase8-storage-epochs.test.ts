/**
 * Purpose: Unit tests for Phase 8 SQLite schema migrations, GroupBlackboardStore peer/raw queries, and EpochStore lifecycle.
 * Context: Verifies idempotent DDL migrations, cwd/fact/inferred_intent entries, peer index filtering, L3 tail window, and epoch rollover.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/phase8-storage-epochs.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:sqlite and node:test.
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { initializeDatabase } from '../src/db/schema.ts';

function seedConversation(store: DaemonSqliteStore, id: string, cwd: string, title = id): void {
  const now = new Date().toISOString();
  store.createConversation({
    id,
    kind: 'dm',
    title,
    replyMode: 'all',
    cwd,
    keepAlive: true,
    members: [{ conversationId: id, partnerId: 'lead', harness: 'claude-code', role: 'lead', position: 0, lastSeenSeq: 0 }],
    createdAt: now,
    updatedAt: now,
  });
}

describe('Phase 8 SQLite migrations, GroupBlackboardStore & EpochStore', () => {
  it('applies idempotent migrations on legacy SQLite databases without data loss', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE partners (
        partner_id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
        default_harness TEXT NOT NULL, model_tier TEXT NOT NULL, allowed_tools_json TEXT NOT NULL,
        skills_json TEXT NOT NULL, mcp_servers_json TEXT NOT NULL, runtime_epoch_sha256 TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
        reply_mode TEXT NOT NULL, cwd TEXT NOT NULL, keep_alive INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE group_blackboard_entries (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, entry_seq INTEGER NOT NULL,
        actor_id TEXT NOT NULL, summary TEXT NOT NULL, raw_message_id TEXT,
        raw_bytes INTEGER NOT NULL DEFAULT 0, touched_files_json TEXT NOT NULL DEFAULT '[]',
        archived INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
        UNIQUE(conversation_id, entry_seq)
      );
    `);
    db.prepare(
      `INSERT INTO conversations (id, kind, title, reply_mode, cwd, keep_alive, created_at, updated_at)
       VALUES ('legacy-conv', 'dm', 'Legacy', 'all', '/repo/legacy', 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    ).run();
    db.prepare(
      `INSERT INTO group_blackboard_entries (id, conversation_id, entry_seq, actor_id, summary, created_at)
       VALUES ('legacy-e1', 'legacy-conv', 1, 'user', 'legacy entry', '2026-01-01T00:00:01Z')`,
    ).run();

    initializeDatabase(db);
    initializeDatabase(db);

    const convCols = (db.prepare('PRAGMA table_info(conversations)').all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(convCols.includes('distill_mode'));
    const entryCols = (db.prepare('PRAGMA table_info(group_blackboard_entries)').all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(entryCols.includes('cwd'));
    assert.ok(entryCols.includes('fact'));
    assert.ok(entryCols.includes('inferred_intent'));

    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name);
    assert.ok(indexes.includes('idx_blackboard_entries_cwd_created'));
    assert.ok(indexes.includes('idx_session_epochs_conv_partner_status'));

    const bb = new GroupBlackboardStore(db);
    assert.equal(bb.getConversationDistillMode('legacy-conv'), 'auto');
    const legacyEntry = bb.getRawEntry('legacy-conv', 'E-1');
    assert.equal(legacyEntry?.summary, 'legacy entry');
    assert.equal(legacyEntry?.cwd, null);
    db.close();
  });

  it('persists cwd/fact/inferredIntent on appendEntry and filters queryPeerActivityIndex by cwd and distill_mode', () => {
    const store = new DaemonSqliteStore(':memory:');
    const bb = new GroupBlackboardStore(store.db);
    seedConversation(store, 'conv-a', '/repo/alpha', 'Conv A');
    seedConversation(store, 'conv-b', '/repo/alpha', 'Conv B');
    seedConversation(store, 'conv-off', '/repo/alpha', 'Conv Off');
    seedConversation(store, 'conv-other', '/repo/beta', 'Conv Beta');

    assert.equal(bb.getConversationDistillMode('conv-off'), 'auto');
    bb.setConversationDistillMode('conv-off', 'off');
    assert.equal(bb.getConversationDistillMode('conv-off'), 'off');

    const ePlain = bb.appendEntry({ conversationId: 'conv-a', actorId: 'partner:lead', summary: 'plain entry' });
    assert.equal(ePlain.cwd, null);
    assert.equal(ePlain.fact, null);
    assert.equal(ePlain.inferredIntent, null);

    bb.appendEntry({
      conversationId: 'conv-b',
      actorId: 'partner:reviewer',
      summary: 'older review',
      cwd: '/repo/alpha',
      fact: 'Found 2 lint issues',
      inferredIntent: 'Prepare PR feedback',
      createdAt: '2026-12-04T01:00:00.000Z',
    });
    bb.appendEntry({
      conversationId: 'conv-b',
      actorId: 'partner:reviewer',
      summary: 'latest review',
      cwd: '/repo/alpha',
      fact: 'All tests passed after fix',
      inferredIntent: 'Approve merge',
      touchedFiles: ['src/index.ts'],
      createdAt: '2026-12-04T02:00:00.000Z',
    });
    bb.appendEntry({
      conversationId: 'conv-b',
      actorId: 'coder',
      summary: 'coder milestone',
      createdAt: '2026-12-04T01:30:00.000Z',
    });
    bb.appendEntry({
      conversationId: 'conv-off',
      actorId: 'partner:secret',
      summary: 'should be excluded',
      cwd: '/repo/alpha',
      createdAt: '2026-12-04T03:00:00.000Z',
    });
    bb.appendEntry({
      conversationId: 'conv-other',
      actorId: 'partner:reviewer',
      summary: 'other repo',
      cwd: '/repo/beta',
      createdAt: '2026-12-04T03:00:00.000Z',
    });

    const peers = bb.queryPeerActivityIndex({ cwd: '/repo/alpha', excludeConversationId: 'conv-a' });
    assert.equal(peers.length, 2);
    assert.equal(peers[0].partnerId, 'reviewer');
    assert.equal(peers[0].summary, 'latest review');
    assert.equal(peers[0].fact, 'All tests passed after fix');
    assert.equal(peers[0].inferredIntent, 'Approve merge');
    assert.deepEqual(peers[0].touchedFiles, ['src/index.ts']);
    assert.equal(peers[1].partnerId, 'coder');

    const reviewerOnly = bb.queryPeerActivityIndex({ cwd: '/repo/alpha', partnerId: 'reviewer' });
    assert.equal(reviewerOnly.length, 1);
    assert.equal(reviewerOnly[0].conversationId, 'conv-b');
    store.close();
  });

  it('reads last N non-empty user/partner messages chronologically in listRecentRawMessages', () => {
    const store = new DaemonSqliteStore(':memory:');
    const bb = new GroupBlackboardStore(store.db);
    seedConversation(store, 'conv-raw', '/repo/raw');

    const base = Date.now();
    const insertMsg = (id: string, seq: number, senderKind: 'user' | 'partner' | 'system', content: string) => {
      store.appendMessage({
        id,
        streamSeq: seq,
        conversationId: 'conv-raw',
        threadId: null,
        senderKind,
        senderId: senderKind === 'user' ? 'user' : 'lead',
        content,
        mentions: [],
        createdAt: new Date(base + seq * 1000).toISOString(),
      });
    };

    insertMsg('m1', 1, 'user', 'Turn 1 prompt');
    insertMsg('m2', 2, 'system', 'System notice should be ignored');
    insertMsg('m3', 3, 'partner', 'Turn 1 reply');
    insertMsg('m4', 4, 'user', '   ');
    insertMsg('m5', 5, 'user', 'Turn 2 prompt');
    insertMsg('m6', 6, 'partner', 'Turn 2 reply');
    insertMsg('m7', 7, 'user', 'Turn 3 prompt');

    assert.deepEqual(bb.listRecentRawMessages('conv-raw', 0), []);
    const tail = bb.listRecentRawMessages('conv-raw', 4);
    assert.deepEqual(
      tail.map((m) => [m.id, m.senderKind, m.content]),
      [
        ['m3', 'partner', 'Turn 1 reply'],
        ['m5', 'user', 'Turn 2 prompt'],
        ['m6', 'partner', 'Turn 2 reply'],
        ['m7', 'user', 'Turn 3 prompt'],
      ],
    );
    store.close();
  });

  it('tracks EpochStore lifecycle: ensureActiveEpoch, monotonic tokens, prewarm, and rotateEpoch', () => {
    const db = new DatabaseSync(':memory:');
    const epochs = new EpochStore(db);

    assert.equal(epochs.getActiveEpoch('conv-ep', 'coder'), undefined);
    const e0 = epochs.ensureActiveEpoch('conv-ep', 'coder', 0);
    assert.equal(e0.epochNo, 0);
    assert.equal(e0.status, 'active');
    assert.equal(e0.contextTokens, 0);
    assert.equal(epochs.ensureActiveEpoch('conv-ep', 'coder', 5).id, e0.id);

    const updated1 = epochs.updateEpochTokens(e0.id, 14_000, 'ext-session-0');
    assert.equal(updated1?.contextTokens, 14_000);
    assert.equal(updated1?.externalSessionId, 'ext-session-0');

    const ignoredSmaller = epochs.updateEpochTokens(e0.id, 250);
    assert.equal(ignoredSmaller?.contextTokens, 14_000);
    assert.equal(ignoredSmaller?.externalSessionId, 'ext-session-0');

    const prewarmed = epochs.savePrewarmedHandoff(e0.id, '{"l1":["pin-1"]}');
    assert.equal(prewarmed?.handoffPacketJson, '{"l1":["pin-1"]}');

    const e1 = epochs.rotateEpoch({
      conversationId: 'conv-ep',
      partnerId: 'coder',
      endEntrySeq: 42,
      handoffPacketJson: '{"l1":["pin-1"],"l2":"milestones"}',
      nextExternalSessionId: 'ext-session-1',
    });
    assert.equal(e1.epochNo, 1);
    assert.equal(e1.status, 'active');
    assert.equal(e1.startEntrySeq, 42);
    assert.equal(e1.contextTokens, 0);
    assert.equal(e1.externalSessionId, 'ext-session-1');
    assert.equal(epochs.getActiveEpoch('conv-ep', 'coder')?.id, e1.id);

    const all = epochs.listEpochs('conv-ep', 'coder');
    assert.equal(all.length, 2);
    assert.equal(all[0].status, 'closed');
    assert.equal(all[0].endEntrySeq, 42);
    assert.equal(all[0].handoffPacketJson, '{"l1":["pin-1"],"l2":"milestones"}');
    assert.ok(all[0].closedAt !== null);
    assert.equal(all[1].status, 'active');
    db.close();
  });
});
