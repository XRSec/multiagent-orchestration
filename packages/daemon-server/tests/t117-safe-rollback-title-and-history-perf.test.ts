/**
 * Purpose: Unit and regression tests for Track T117 (Safe Git Checkpoint Rollback Guard, AGY Title Sanitizer, and History Projection Perf).
 * Context: Verifies untracked/directory collision refusal, dry-run preview, undoable preRestoreRef, grapheme-safe title sanitization, and write-invalidated history cache.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/t117-safe-rollback-title-and-history-perf.test.ts`.
 * Prerequisites: Node >= 22.18.0 with built-in node:test, node:assert/strict, node:sqlite, and git CLI.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { PartnerOrchestrationHub } from '@multiagent/agent-bridge';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { GroupBlackboardStore } from '../src/blackboard/group-blackboard-store.ts';
import type { ChatMessageRecord, RegisteredPartnerRecord } from '../src/contracts.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { TurnSnapshotStore } from '../src/db/turn-snapshot-store.ts';
import { scanAntigravityRoot } from '../src/imports/antigravity-source.ts';
import { sanitizeImportedSessionTitle } from '../src/imports/antigravity-title-sanitizer.ts';
import { BlackboardCoordinator } from '../src/orchestrator/blackboard-coordinator.ts';
import {
  SettledMessageCountCache,
  countSettledMessages,
  paginateHistoryMessages,
  projectRewindMessageSplit,
} from '../src/orchestrator/conversation-history-projection.ts';
import { ConversationHistoryService } from '../src/orchestrator/conversation-history-service.ts';
import {
  captureHiddenGitCheckpoint,
  previewRestoreFromHiddenGitCheckpoint,
  restoreFilesFromHiddenGitCheckpoint,
} from '../src/orchestrator/git-ref-checkpoint.ts';
import type { PartnerSessionPool } from '../src/orchestrator/session-pool.ts';
import { WorkspaceSnapshotService } from '../src/orchestrator/workspace-snapshot-service.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()?.(); } catch { /* ignore */ }
  }
});

function makeTempDir(prefix = 'mbot-t117-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(repoDir: string, initialFiles: Record<string, string>): void {
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 't117@mbot.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'MBot T117'], { cwd: repoDir });
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
}

function makePartner(id: string): RegisteredPartnerRecord {
  return {
    partnerId: id,
    name: `Partner ${id}`,
    description: `Role ${id}`,
    defaultHarness: 'agy',
    modelTier: 'flash',
    allowedTools: ['read_file'],
    skills: [],
    mcpServers: [],
    runtimeEpochSha256: `sha-${id}`,
    updatedAt: new Date().toISOString(),
  };
}

describe('T117 Pillar 1: Safe Checkpoint Rollback Guard & Undoable Pre-Restore Ref', () => {
  it('detects untracked & directory collisions, refuses clobbering by default, supports forceOverwriteUntracked, and enables one-step undo via preRestoreRef', async () => {
    const repoDir = makeTempDir('mbot-t117-git-');
    initGitRepo(repoDir, {
      'safe.txt': 'checkpoint-safe\n',
      'notes.txt': 'checkpoint-notes\n',
      'removed-then-untracked.txt': 'checkpoint-committed\n',
      'collide-dir': 'checkpoint-file\n',
    });

    const cp = await captureHiddenGitCheckpoint({
      repoRoot: repoDir,
      conversationId: 'conv-guard',
      userMessageId: 'u-1',
      phase: 'pre',
    });
    assert.equal(cp.ok, true);

    // 1. Mutate safe.txt, untrack notes.txt via git rm --cached, commit-delete removed-then-untracked.txt + recreate untracked, and replace file collide-dir with a directory
    fs.writeFileSync(path.join(repoDir, 'safe.txt'), 'turn-edited-safe\n');
    execFileSync('git', ['rm', '--cached', 'notes.txt'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'valuable-untracked-notes\n');
    execFileSync('git', ['rm', 'removed-then-untracked.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'delete tracked file'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'removed-then-untracked.txt'), 'new-untracked-work\n');
    fs.rmSync(path.join(repoDir, 'collide-dir'));
    fs.mkdirSync(path.join(repoDir, 'collide-dir'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'collide-dir', 'inside.txt'), 'keep\n');
    fs.writeFileSync(path.join(repoDir, 'added-in-turn.txt'), 'turn-added\n');

    const preview = await previewRestoreFromHiddenGitCheckpoint(repoDir, cp.refName, [
      'safe.txt',
      'notes.txt',
      'removed-then-untracked.txt',
      'collide-dir',
      'added-in-turn.txt',
      '../outside.txt',
    ]);
    assert.equal(preview.ok, false);
    assert.deepEqual(preview.wouldRestore, ['safe.txt']);
    assert.deepEqual(preview.missingInRef, ['added-in-turn.txt']);
    assert.equal(preview.conflicts.find((c) => c.path === 'notes.txt')?.reason, 'untracked_collision');
    assert.equal(preview.conflicts.find((c) => c.path === 'removed-then-untracked.txt')?.reason, 'untracked_collision');
    assert.equal(preview.conflicts.find((c) => c.path === 'collide-dir')?.reason, 'directory_collision');
    assert.equal(preview.conflicts.find((c) => c.path === '../outside.txt')?.reason, 'invalid_path');

    // 2. Default restore refuses untracked collisions without modifying untracked files on disk, while restoring safe.txt and deleting added-in-turn.txt
    const defaultRes = await restoreFilesFromHiddenGitCheckpoint(repoDir, cp.refName, [
      'safe.txt',
      'notes.txt',
      'removed-then-untracked.txt',
      'added-in-turn.txt',
    ]);
    assert.equal(defaultRes.ok, false);
    assert.deepEqual(defaultRes.restored, ['safe.txt', 'added-in-turn.txt']);
    assert.deepEqual(defaultRes.failed.sort(), ['notes.txt', 'removed-then-untracked.txt']);
    assert.equal(defaultRes.conflicts?.length, 2);
    assert.equal(fs.readFileSync(path.join(repoDir, 'safe.txt'), 'utf8'), 'checkpoint-safe\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'notes.txt'), 'utf8'), 'valuable-untracked-notes\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'removed-then-untracked.txt'), 'utf8'), 'new-untracked-work\n');
    assert.equal(fs.existsSync(path.join(repoDir, 'added-in-turn.txt')), false);

    // 3. Re-mutate safe.txt & added-in-turn.txt, then restore with forceOverwriteUntracked: true & capturePreRestoreRef: true
    fs.writeFileSync(path.join(repoDir, 'safe.txt'), 'pre-rollback-safe\n');
    fs.writeFileSync(path.join(repoDir, 'added-in-turn.txt'), 'pre-rollback-added\n');
    const forcedRes = await restoreFilesFromHiddenGitCheckpoint(
      repoDir,
      cp.refName,
      ['safe.txt', 'notes.txt', 'removed-then-untracked.txt', 'added-in-turn.txt'],
      { forceOverwriteUntracked: true, capturePreRestoreRef: true, conversationId: 'conv-guard' },
    );
    assert.equal(forcedRes.ok, true);
    assert.ok(forcedRes.preRestoreRef, 'Expected preRestoreRef safety ref');
    assert.match(forcedRes.preRestoreRef!, /^refs\/mbot\/checkpoints\/conv-guard\/pre-restore-\d+-pre$/);
    assert.equal(fs.readFileSync(path.join(repoDir, 'safe.txt'), 'utf8'), 'checkpoint-safe\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'notes.txt'), 'utf8'), 'checkpoint-notes\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'removed-then-untracked.txt'), 'utf8'), 'checkpoint-committed\n');
    assert.equal(fs.existsSync(path.join(repoDir, 'added-in-turn.txt')), false);

    // 4. Undo the rollback itself using preRestoreRef -> exact pre-rollback state restored!
    const undoRes = await restoreFilesFromHiddenGitCheckpoint(
      repoDir,
      forcedRes.preRestoreRef!,
      ['safe.txt', 'notes.txt', 'removed-then-untracked.txt', 'added-in-turn.txt'],
      { forceOverwriteUntracked: true },
    );
    assert.equal(undoRes.ok, true);
    assert.equal(fs.readFileSync(path.join(repoDir, 'safe.txt'), 'utf8'), 'pre-rollback-safe\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'notes.txt'), 'utf8'), 'valuable-untracked-notes\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'removed-then-untracked.txt'), 'utf8'), 'new-untracked-work\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'added-in-turn.txt'), 'utf8'), 'pre-rollback-added\n');
  });

  it('wires previewRestore and restoreFromSnapshotGuarded on WorkspaceSnapshotService', async () => {
    const root = makeTempDir('mbot-t117-svc-');
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir, { 'app.ts': 'export const v = 1;\n', 'temp.ts': 'v1\n' });
    const db = new DatabaseSync(path.join(root, 'snap.db'));
    cleanups.push(() => db.close());
    const snapStore = new TurnSnapshotStore(db);
    const svc = new WorkspaceSnapshotService(snapStore);

    const snap = await svc.capturePreTurnSnapshot({
      conversationId: 'conv-svc', threadId: null, userMessageId: 'u-1', messageRowId: 1, cwd: repoDir,
    });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 2;\n');
    execFileSync('git', ['rm', '--cached', 'temp.ts'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'temp.ts'), 'untracked-edit\n');

    const preview = await svc.previewRestore(repoDir, snap);
    assert.equal(preview.ok, false);
    assert.deepEqual(preview.wouldRestore, ['app.ts']);
    assert.equal(preview.conflicts.length, 1);
    assert.equal(preview.conflicts[0].path, 'temp.ts');
    assert.equal(preview.conflicts[0].reason, 'untracked_collision');

    const guarded = await svc.restoreFromSnapshotGuarded(repoDir, snap, { capturePreRestoreRef: true });
    assert.equal(guarded.ok, false);
    assert.ok(guarded.preRestoreRef);
    assert.deepEqual(guarded.restored, ['app.ts']);
    assert.deepEqual(guarded.failed, ['temp.ts']);
    assert.equal(fs.readFileSync(path.join(repoDir, 'temp.ts'), 'utf8'), 'untracked-edit\n');
  });
});

describe('T117 Pillar 2: Antigravity Title Sanitizer & Source Projection', () => {
  it('strips nested XML context blocks, unwraps USER_REQUEST, falls back on empty/noise, and truncates safely by grapheme', () => {
    const wrapped = [
      '<group_blackboard mode="delta">',
      '<epoch_handoff epoch="1">old summary</epoch_handoff>',
      '</group_blackboard>',
      '<group_roster>lead=idle</group_roster>',
      '<task_brief>do things</task_brief>',
      '<perceived_intent>debug</perceived_intent>',
      '<system-reminder>keep clean</system-reminder>',
      '[MBot Context] conv=123',
      '<USER_REQUEST>\n  Fix   auth   flow \n now  \n</USER_REQUEST>',
    ].join('\n');
    assert.equal(sanitizeImportedSessionTitle(wrapped, 'sess-1'), 'Fix auth flow now');

    assert.equal(sanitizeImportedSessionTitle('<group_blackboard mode="full">truncated noise', 'sess-fallback'), 'sess-fallback');
    assert.equal(sanitizeImportedSessionTitle('   \n  ', 'sess-empty'), 'sess-empty');
    assert.equal(sanitizeImportedSessionTitle(null, 'sess-null'), 'sess-null');

    // Multi-codepoint ZWJ family emoji + CJK surrogate pair ('𠀀') must never split mid-cluster
    const emojiTitle = '👨‍👩‍👧‍👦👨‍👩‍👧‍👦𠀀𠀀👨‍👩‍👧‍👦';
    assert.equal(sanitizeImportedSessionTitle(emojiTitle, 'id', 5), emojiTitle);
    const truncated = sanitizeImportedSessionTitle(emojiTitle, 'id', 4);
    assert.equal(truncated, '👨‍👩‍👧‍👦👨‍👩‍👧‍👦𠀀…');
    assert.equal(Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(truncated)).length, 4);
  });

  it('applies sanitizeImportedSessionTitle inside scanAntigravityRoot', () => {
    const root = makeTempDir('mbot-t117-agy-');
    const dbPath = path.join(root, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER,
        last_modified_time TEXT, workspace_uris TEXT, agent_name TEXT,
        parent_conversation_id TEXT, nesting_depth INTEGER, app_data_dir TEXT
      );
    `);
    db.prepare(`
      INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'agy-1',
      '<group_blackboard>noise</group_blackboard>\n<USER_REQUEST>\nRefactor   history\n</USER_REQUEST>',
      3,
      '2026-12-10T00:00:00Z',
      '[]',
      '',
      '',
      0,
      'antigravity',
    );
    db.close();

    const logsDir = path.join(root, 'brain', 'agy-1', '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' })}\n`,
      'utf8',
    );

    const candidates = scanAntigravityRoot({ rootDir: root });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].summary.title, 'Refactor history');
  });
});

describe('T117 Pillar 3: History Projection Helpers, Read Dedup & Write-Invalidated Cache', () => {
  it('projects rewind splits, settled counts, pagination, and revision-keyed cache cleanly', () => {
    const msgs: ChatMessageRecord[] = [
      { rowId: 1, id: 'm1', streamSeq: 1, conversationId: 'c1', threadId: null, senderKind: 'user', senderId: 'u', content: 'hi', mentions: [], createdAt: '2026-12-01T00:00:00Z' },
      { rowId: 2, id: 'm2', streamSeq: 2, conversationId: 'c1', threadId: null, senderKind: 'partner', senderId: 'p', content: 'ok', mentions: [], createdAt: '2026-12-01T00:00:01Z' },
      { rowId: 3, id: 'm3', streamSeq: 3, conversationId: 'c1', threadId: null, senderKind: 'user', senderId: 'u', content: 'q', mentions: [], meta: { queuedPending: true }, createdAt: '2026-12-01T00:00:02Z' },
    ];
    assert.equal(countSettledMessages(msgs), 2);
    const split = projectRewindMessageSplit(msgs, 2, false);
    assert.equal(split.keptMessages.length, 2);
    assert.equal(split.removedMessages.length, 1);
    assert.equal(split.settledCount, 2);

    const page = paginateHistoryMessages(msgs, { latest: true, limit: 2 });
    assert.equal(page.hasMore, true);
    assert.deepEqual(page.messages.map((m) => m.id), ['m2', 'm3']);

    const cache = new SettledMessageCountCache();
    let computes = 0;
    assert.equal(cache.getOrCompute('c1', null, () => { computes += 1; return 2; }, 1), 2);
    assert.equal(cache.getOrCompute('c1', null, () => { computes += 1; return 99; }, 1), 2);
    assert.equal(computes, 1);
    // Revision change triggers recompute
    assert.equal(cache.getOrCompute('c1', null, () => { computes += 1; return 3; }, 2), 3);
    assert.equal(computes, 2);
    cache.invalidate('c1', null);
    assert.equal(cache.get('c1', null, 2), undefined);
  });

  it('eliminates duplicate getConversation reads in queue ops and invalidates settled count on append/rewind', async () => {
    const dir = makeTempDir('mbot-t117-hist-');
    const store = new DaemonSqliteStore(path.join(dir, 'daemon.db'));
    cleanups.push(() => store.close());
    store.upsertPartner(makePartner('lead'));
    const now = new Date().toISOString();
    const conv = store.createConversation({
      id: 'conv-hist',
      kind: 'dm',
      title: 'Perf Test',
      cwd: dir,
      replyMode: 'lead',
      keepAlive: false,
      createdAt: now,
      updatedAt: now,
      members: [{ conversationId: 'conv-hist', partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
    });

    const orchestration = new PartnerOrchestrationHub();
    const blackboardStore = new GroupBlackboardStore(store.db);
    const snapshotStore = new TurnSnapshotStore(store.db);
    const snapshotService = new WorkspaceSnapshotService(snapshotStore);
    const sessionPool = {
      orchestration,
      blackboardStore,
      listActiveTurnSnapshots: () => [],
      closeScopeSession: async () => {},
      clearScopeExternalSessionBinding: () => {},
    } as unknown as PartnerSessionPool;
    const blackboard = {
      epochStore: new EpochStore(store.db),
      awaitPendingRollovers: async () => {},
    } as unknown as BlackboardCoordinator;

    let getConvCalls = 0;
    const origGetConversation = store.getConversation.bind(store);
    store.getConversation = (id: string) => {
      getConvCalls += 1;
      return origGetConversation(id);
    };

    const history = new ConversationHistoryService({
      store,
      sessionPool,
      blackboard,
      snapshotStore,
      snapshotService,
      emitStreamEvent: (ev) => ({ seq: 1, timestamp: now, ...ev }),
    });

    const m1 = store.appendMessage({
      id: 'msg-1', streamSeq: 1, conversationId: conv.id, senderKind: 'user', senderId: 'user', content: 'hello',
    }).message;
    const m2 = store.appendMessage({
      id: 'msg-2', streamSeq: 2, conversationId: conv.id, senderKind: 'partner', senderId: 'lead', content: 'world',
    }).message;
    store.appendMessage({
      id: 'msg-q1', streamSeq: 3, conversationId: conv.id, senderKind: 'user', senderId: 'user', content: 'queued',
      meta: { queuedPending: true },
    });

    // Spy on DB query executions for settled count caching
    let sqlPrepareCount = 0;
    const origPrepare = store.db.prepare.bind(store.db);
    store.db.prepare = ((sql: string) => {
      if (sql.includes('COUNT(*) AS cnt FROM messages')) sqlPrepareCount += 1;
      return origPrepare(sql);
    }) as typeof store.db.prepare;

    assert.equal(history.getSettledMessageCount(conv.id, null), 2);
    assert.equal(history.getSettledMessageCount(conv.id, null), 2);
    assert.equal(sqlPrepareCount, 1, 'Second settled count read must hit cache with zero SQL queries');

    // Appending a settled message must invalidate cache automatically via store hook
    store.appendMessage({
      id: 'msg-3', streamSeq: 4, conversationId: conv.id, senderKind: 'partner', senderId: 'lead', content: 'next',
    });
    assert.equal(history.getSettledMessageCount(conv.id, null), 3);
    assert.equal(sqlPrepareCount, 2, 'Append must invalidate settled count cache');

    // Enqueue in orchestration hub and verify queue mutations call getConversation ONLY once each
    await orchestration.sendMessage({
      recipientId: `${conv.id}::main::lead`,
      text: 'queued',
      deliveryMode: 'queue',
      messageId: 'msg-q1',
      provenance: { callerId: 'user', callerKind: 'lead', attested: true },
    });
    getConvCalls = 0;
    history.updateConversationQueueItem(conv.id, 'msg-q1', { recipientId: 'lead', text: 'queued-edited' });
    assert.equal(getConvCalls, 1, 'updateConversationQueueItem must call getConversation only once');

    getConvCalls = 0;
    history.moveConversationQueueItem(conv.id, 'msg-q1', { recipientId: 'lead', newIndex: 0 });
    assert.equal(getConvCalls, 1, 'moveConversationQueueItem must call getConversation only once');

    getConvCalls = 0;
    history.cancelConversationQueueItem(conv.id, 'msg-q1', { recipientId: 'lead' });
    assert.equal(getConvCalls, 1, 'cancelConversationQueueItem must call getConversation only once');

    // Rewind truncates m2 + msg-3 and invalidates cache
    await history.commitConversationRewind(conv.id, { targetMessageId: m1.id, includeTarget: false, restoreFiles: false });
    assert.equal(history.getSettledMessageCount(conv.id, null), 1);
    assert.equal(m2.id, 'msg-2');
  });
});
