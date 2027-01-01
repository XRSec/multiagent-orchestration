/**
 * Purpose: Regression and integration suite for A-209 storage leak fixes, bounded stream_events, orphan GC, and maintenance HTTP APIs.
 * Context: Tests permanent-delete orphan cleanup, periodic stream_events pruning, GET /api/maintenance/storage, and POST /api/maintenance/prune.
 * Exports/Usage: Run via `node --test --test-timeout=60000 packages/daemon-server/tests/a209-storage-maintenance-and-cleanup.test.ts`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`), @multiagent/agent-bridge/contracts, ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { HarnessAdapter, HarnessSessionHandle, OpenPartnerSessionRequest } from '@multiagent/agent-bridge/contracts';
import { createMbotDaemon } from '../src/index.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { pruneStreamEvents } from '../src/db/sqlite-maintenance.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { TurnSnapshotStore } from '../src/db/turn-snapshot-store.ts';
import { DispatchJobStore } from '../src/blackboard/dispatch-job-store.ts';
import { CompanionSessionStore } from '../src/blackboard/companion-session-store.ts';
import { EpochStore } from '../src/blackboard/epoch-store.ts';
import { threadScopeKey } from '../src/blackboard/thread-scope-helpers.ts';
import { removeConversationStateDirs } from '../src/orchestrator/conversation-cleanup-helper.ts';
import { cleanupOrphanAgyBrainDirs } from '../src/engines/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await Promise.resolve(cleanups.pop()?.());
});

function createSandbox(prefix = 'mbot-a209-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, '.mbot');
  const partnersRootDir = path.join(root, 'partners');
  const partnerDir = path.join(partnersRootDir, 'coder');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(partnerDir, { recursive: true });
  fs.writeFileSync(
    path.join(partnerDir, 'manifest.json'),
    JSON.stringify({
      id: 'coder',
      name: 'Coder',
      description: 'Test partner',
      defaultHarness: 'agy',
      modelTier: 'inherit',
      nativeTools: [],
      allowedTools: [],
      skills: [],
      mcpServers: [],
    }),
  );
  fs.writeFileSync(path.join(partnerDir, 'SOUL.md'), '# Coder\n');
  return { root, stateDir, partnersRootDir, dbPath: path.join(stateDir, 'daemon.sqlite') };
}

function createNoopAdapter(harness: 'agy' | 'claude-code'): HarnessAdapter {
  let seqSeed = 0;
  return {
    id: harness,
    async openSession(request: OpenPartnerSessionRequest): Promise<HarnessSessionHandle> {
      const sessionId = `noop_${harness}_${++seqSeed}`;
      return {
        sessionId,
        externalSessionId: `ext_${sessionId}`,
        partnerId: request.artifact.partnerId,
        harness,
        snapshot: request.artifact.snapshot,
        getState: () => ({
          sessionId, partnerId: request.artifact.partnerId, harness, cwd: request.cwd, state: 'idle', latestSeq: 0,
          runtimeEpochSha256: request.artifact.snapshot.runtimeEpochSha256, driftDetected: false, updatedAt: new Date().toISOString(),
        }),
        async sendPrompt({ turnId }) { return { turnId: turnId ?? 'turn_1' }; },
        async steer() { return { outcome: 'injected' }; },
        async respondPermission() {},
        async updateSessionConfig() {},
        async abort() {},
        async close() {},
        subscribe() { return () => {}; },
      };
    },
  };
}

function makeTestDaemon(sb: ReturnType<typeof createSandbox>) {
  const daemon = createMbotDaemon({
    host: '127.0.0.1',
    port: 0,
    dbPath: sb.dbPath,
    stateDir: sb.stateDir,
    workspaceRoot: sb.root,
    partnersRootDir: sb.partnersRootDir,
    seedOptionalBundled: false,
    adapters: { agy: createNoopAdapter('agy'), 'claude-code': createNoopAdapter('claude-code') },
    brokerMode: 'in-process',
    autoStartScheduler: false,
    autoStartAgyUsageRefresher: false,
    sseKeepaliveMs: 0,
  });
  cleanups.push(() => daemon.stop({ shutdownSessions: true }));
  return daemon;
}

const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function seedEpoch(
  epochStore: EpochStore,
  conversationId: string,
  partnerId: string,
  externalSessionId: string,
  harness: 'agy' | 'claude-code',
  startEntrySeq = 0,
) {
  const ep = epochStore.ensureActiveEpoch(conversationId, partnerId, startEntrySeq, harness);
  return epochStore.updateEpochTokens(ep.id, 100, externalSessionId, undefined, harness)!;
}

function seedManagedRun(
  mhStore: ManagedHarnessStore,
  input: {
    runId: string;
    parentConversationId: string;
    daemonSessionId: string;
    externalSessionId: string | null;
    status: 'running' | 'completed' | 'failed' | 'aborted';
    cwd: string;
    notifyOnComplete?: boolean;
  },
) {
  const now = new Date().toISOString();
  return mhStore.upsertRun({
    runId: input.runId,
    parentConversationId: input.parentConversationId,
    parentThreadId: null,
    parentPartnerId: 'coder',
    daemonSessionId: input.daemonSessionId,
    externalSessionId: input.externalSessionId,
    harness: 'agy',
    role: 'lead-code',
    title: input.runId,
    cwd: input.cwd,
    resolvedModel: 'gemini',
    modelSource: 'harness-default',
    effortLevel: 'high',
    permissionMode: 'bypass',
    status: input.status,
    brokerManaged: true,
    prompt: 'prompt',
    thinkingBuffer: '',
    textBuffer: '',
    toolCalls: [],
    finalOutput: null,
    errorMessage: null,
    contextTokens: 0,
    startedAt: now,
    updatedAt: now,
    completedAt: input.status === 'running' ? null : now,
    durationMs: null,
    notifyOnComplete: input.notifyOnComplete ?? false,
  });
}

describe('A-209 Fix 1: Permanent conversation delete orphan cleanup', () => {
  it('removes groups/<id>/blackboard.json and exclusive AGY brain & Claude tool-results while preserving shared sessions & transcripts', async () => {
    const sb = createSandbox();
    const daemon = makeTestDaemon(sb);
    const { store } = daemon.service;

    const convA = await daemon.service.createConversation({
      kind: 'group', title: 'Group A', replyMode: 'lead', cwd: sb.root, members: [{ partnerId: 'coder', harness: 'agy', role: 'lead' }],
    });
    const convB = await daemon.service.createConversation({
      kind: 'group', title: 'Group B', replyMode: 'lead', cwd: sb.root, members: [{ partnerId: 'coder', harness: 'agy', role: 'lead' }],
    });

    // 1. Group blackboard.json + workspace files + symlink traversal guard
    const groupDirA = path.join(sb.stateDir, 'groups', convA.id);
    fs.mkdirSync(groupDirA, { recursive: true });
    fs.writeFileSync(path.join(groupDirA, 'blackboard.json'), JSON.stringify({ entries: [] }));
    const wsDirA = path.join(sb.stateDir, 'workspaces', 'groups', convA.id);
    fs.mkdirSync(wsDirA, { recursive: true });
    fs.writeFileSync(path.join(wsDirA, 'notes.txt'), 'temp');

    const outsideTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-a209-outside-'));
    cleanups.push(() => fs.rmSync(outsideTarget, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outsideTarget, 'keep.txt'), 'safe');
    fs.symlinkSync(outsideTarget, path.join(sb.stateDir, 'groups', 'conv-symlink'));
    removeConversationStateDirs(sb.stateDir, 'conv-symlink');
    removeConversationStateDirs(sb.stateDir, '../outside');
    assert.equal(fs.existsSync(path.join(outsideTarget, 'keep.txt')), true);

    // 2. Seed external session references across all 4 tables
    const now = new Date().toISOString();
    store.upsertPartnerScopeSession({
      scopeKey: `${convA.id}::main::coder`, conversationId: convA.id, threadId: null, partnerId: 'coder',
      harness: 'agy', daemonSessionId: 'ds-a1', externalSessionId: 'agy-excl-1', runtimeEpochSha256: 'sha1', updatedAt: now,
    });
    const epochStore = new EpochStore(store.db);
    seedEpoch(epochStore, convA.id, 'coder', 'agy-shared-1', 'agy', 0);
    seedEpoch(epochStore, convB.id, 'coder', 'agy-shared-1', 'agy', 0);
    seedEpoch(epochStore, convA.id, 'coder2', 'claude-excl-1', 'claude-code', 1);
    seedEpoch(epochStore, convA.id, 'coder3', 'claude-shared-1', 'claude-code', 2);
    seedEpoch(epochStore, convB.id, 'coder2', 'claude-shared-1', 'claude-code', 0);

    const companionStore = new CompanionSessionStore(store.db);
    companionStore.upsert({
      conversationId: threadScopeKey(convA.id, 'thread-1'),
      daemonSessionId: 'ds-comp-a', externalSessionId: 'agy-comp-excl', harness: 'agy',
      model: null, cumulativeTokens: 0, updatedAt: now,
    });

    const managedStore = new ManagedHarnessStore(store.db);
    seedManagedRun(managedStore, {
      runId: 'run-a1', parentConversationId: convA.id, daemonSessionId: 'ds-mh-a',
      externalSessionId: 'agy-managed-excl', status: 'completed', cwd: sb.root,
    });

    // 3. Create disk artifacts for AGY & Claude
    const agyAccDir = path.join(sb.stateDir, 'engines', 'antigravity', 'accounts', 'acc-1', '.gemini', 'antigravity-cli');
    const agyConvDb = path.join(agyAccDir, 'conversations', 'agy-excl-1.pb');
    fs.mkdirSync(path.dirname(agyConvDb), { recursive: true });
    fs.writeFileSync(agyConvDb, 'keep-analytics');
    for (const id of ['agy-excl-1', 'agy-shared-1', 'agy-comp-excl', 'agy-managed-excl']) {
      const bDir = path.join(agyAccDir, 'brain', id);
      fs.mkdirSync(bDir, { recursive: true });
      fs.writeFileSync(path.join(bDir, 'trace.txt'), id);
    }

    const claudeProjDir = path.join(sb.stateDir, 'engines', 'claude', 'home', 'projects', '-proj-demo');
    for (const id of ['claude-excl-1', 'claude-shared-1']) {
      const trDir = path.join(claudeProjDir, id, 'tool-results');
      fs.mkdirSync(trDir, { recursive: true });
      fs.writeFileSync(path.join(trDir, 'out.txt'), id);
      fs.writeFileSync(path.join(claudeProjDir, `${id}.jsonl`), '{"type":"assistant"}\n');
    }
    const flatTrExcl = path.join(claudeProjDir, 'tool-results', 'claude-excl-1');
    fs.mkdirSync(flatTrExcl, { recursive: true });
    fs.writeFileSync(path.join(flatTrExcl, 'tool.txt'), 'flat');

    // Permanently delete convA
    const delRes = await daemon.service.deleteConversation(convA.id, { permanent: true });
    assert.equal(delRes.mode, 'permanent');

    // Verify group dirs & exclusive artifacts removed, shared & transcripts preserved
    assert.equal(fs.existsSync(groupDirA), false);
    assert.equal(fs.existsSync(wsDirA), false);
    assert.equal(fs.existsSync(path.join(agyAccDir, 'brain', 'agy-excl-1')), false);
    assert.equal(fs.existsSync(path.join(agyAccDir, 'brain', 'agy-comp-excl')), false);
    assert.equal(fs.existsSync(path.join(agyAccDir, 'brain', 'agy-managed-excl')), false);
    assert.equal(fs.existsSync(path.join(agyAccDir, 'brain', 'agy-shared-1')), true);
    assert.equal(fs.existsSync(agyConvDb), true);

    assert.equal(fs.existsSync(path.join(claudeProjDir, 'claude-excl-1', 'tool-results')), false);
    assert.equal(fs.existsSync(flatTrExcl), false);
    assert.equal(fs.existsSync(path.join(claudeProjDir, 'claude-excl-1.jsonl')), true);
    assert.equal(fs.existsSync(path.join(claudeProjDir, 'claude-shared-1', 'tool-results')), true);
    assert.equal(fs.existsSync(path.join(claudeProjDir, 'claude-shared-1.jsonl')), true);
  });
});

describe('A-209 Fix 2: Bounded stream_events periodic pruning', () => {
  it('trims stream_events via pruneStreamEvents and auto-bounds unbounded growth during checkpointAndShrink', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());

    for (let i = 1; i <= 10_600; i += 1) {
      store.appendStreamEvent({
        conversationId: 'conv-stream',
        payload: { type: 'partner_skipped', partnerId: 'coder', reason: 'not_mentioned' },
      });
    }
    const afterAutoRow = store.db.prepare('SELECT COUNT(*) AS cnt, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM stream_events').get() as {
      cnt: number; min_seq: number; max_seq: number;
    };
    // Triggered at 10,500 (pruned 500 -> 10,000), then 100 more appended -> 10,100 (< 10,600)
    assert.equal(afterAutoRow.max_seq, 10_600);
    assert.ok(afterAutoRow.cnt <= 10_500, `Expected periodic pruning to cap growth, got ${afterAutoRow.cnt}`);
    assert.ok(afterAutoRow.min_seq > 1, 'Expected oldest rows to have been pruned automatically');

    // Direct bounded prune preserving tail window
    const res = pruneStreamEvents(store.db, { keepLatest: 50 });
    assert.equal(res.remainingCount, 50);
    assert.ok(res.deletedCount > 0);
    assert.equal(res.cutoffSeq, 10_551);
  });
});

describe('A-209 Fix 3: Storage inventory, prose-preserving prune API & orphan GC', () => {
  it('serves GET /api/maintenance/storage and POST /api/maintenance/prune (dryRun -> apply) preserving prose & non-trajectory meta', async () => {
    const sb = createSandbox('mbot-a209-http-');
    const daemon = makeTestDaemon(sb);
    const addr = await daemon.start();
    const { store, media } = daemon.service;

    const conv = await daemon.service.createConversation({
      kind: 'group', title: 'Maint Group', replyMode: 'lead', cwd: sb.root, members: [{ partnerId: 'coder', harness: 'agy', role: 'lead' }],
    });
    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 20 * 86_400_000).toISOString();
    const freshIso = new Date(nowMs - 1 * 86_400_000).toISOString();

    const preservedMetaKeys = {
      attachments: [{ id: 'att-1', mimeType: 'image/png', url: 'mbot-media://blobs/abc.png' }],
      replyTo: { messageId: 'msg-0', senderId: 'user' },
      resolvedAskRequestIds: ['ask-1'],
      resolvedAskAnswers: { q1: 'yes' },
      askQuestionResolved: true,
      turn_error: { code: 'NONE', message: 'recovered' },
      epoch_rollover: { fromEpoch: 0, toEpoch: 1 },
      deliveryMode: 'queue',
      federated: { originPeerId: 'peer-1' },
      processSummary: { stepCount: 3, totalMs: 1200 },
    };

    const insertMsg = store.db.prepare(
      'INSERT INTO messages (id, stream_seq, conversation_id, thread_id, sender_kind, sender_id, content, mentions_json, turn_id, meta_json, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertMsg.run(
      'msg-old-prose', 1, conv.id, 'partner', 'coder', 'Important prose answer that MUST survive 100%.', '[]', 't1',
      JSON.stringify({ ...preservedMetaKeys, trajectory: { steps: [{ tool: 'read_file', big: 'X'.repeat(500) }] }, trajectoryRef: { harness: 'agy', externalSessionId: 'ext-old', turnId: 't1' } }),
      oldIso,
    );
    insertMsg.run(
      'msg-old-synthetic', 2, conv.id, 'partner', 'coder', '[Executed 4 tool steps]', '[]', 't2',
      JSON.stringify({ trajectory: { steps: [{ tool: 'bash' }] }, trajectoryRef: { harness: 'agy', externalSessionId: 'ext-old', turnId: 't2' } }),
      oldIso,
    );
    insertMsg.run(
      'msg-fresh', 3, conv.id, 'partner', 'coder', 'Fresh prose reply.', '[]', 't3',
      JSON.stringify({ trajectory: { steps: [{ tool: 'grep' }] }, trajectoryRef: { harness: 'agy', externalSessionId: 'ext-fresh', turnId: 't3' } }),
      freshIso,
    );

    // Snapshots (1 old, 1 fresh)
    const snapStore = new TurnSnapshotStore(store.db);
    snapStore.saveSnapshot({ conversationId: conv.id, threadId: null, userMessageId: 'u-old', messageRowId: 1, cwd: sb.root, repoRoot: sb.root, isGit: false, gitHeadSha: null, dirtyFiles: [] });
    snapStore.saveSnapshot({ conversationId: conv.id, threadId: null, userMessageId: 'u-fresh', messageRowId: 2, cwd: sb.root, repoRoot: sb.root, isGit: false, gitHeadSha: null, dirtyFiles: [] });
    store.db.prepare('UPDATE turn_file_snapshots SET created_at = ? WHERE user_message_id = ?').run(oldIso, 'u-old');

    // Managed harness runs
    const mhStore = new ManagedHarnessStore(store.db);
    for (const [runId, status, notifyOnComplete, notifiedAt, whenIso] of [
      ['run-compact-no-notify', 'completed', 0, null, oldIso],
      ['run-compact-notified', 'failed', 1, oldIso, oldIso],
      ['run-protect-unnotified', 'completed', 1, null, oldIso],
      ['run-protect-running', 'running', 0, null, oldIso],
      ['run-protect-fresh', 'completed', 0, null, freshIso],
    ] as const) {
      seedManagedRun(mhStore, {
        runId, parentConversationId: conv.id, daemonSessionId: `ds-${runId}`,
        externalSessionId: `ext-${runId}`, status, cwd: sb.root, notifyOnComplete: notifyOnComplete === 1,
      });
      store.db.prepare(
        "UPDATE managed_harness_runs SET thinking_buffer = ?, text_buffer = ?, tool_calls_json = ?, segments_json = ?, final_output = ?, completion_notified_at = ?, started_at = ?, updated_at = ?, completed_at = ? WHERE run_id = ?",
      ).run('think-buf', 'text-buf', '[{"id":"tc1"}]', '[{"kind":"text"}]', `final-${runId}`, notifiedAt, whenIso, whenIso, status === 'running' ? null : whenIso, runId);
    }

    // Dispatch job + stream events + media blobs
    new DispatchJobStore(store.db);
    for (let i = 0; i < 25; i += 1) {
      store.appendStreamEvent({ conversationId: conv.id, payload: { type: 'partner_skipped', partnerId: 'coder', reason: 'not_mentioned' } });
    }
    const keptBlob = await media.uploadMediaImage({ dataBase64: VALID_1X1_PNG_BASE64, label: 'kept' });
    media.syncGroupAvatarRef(conv.id, keptBlob.image.url);
    const orphanBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    // Insert an unreferenced PNG via valid 2x2 PNG bytes
    const orphanPng = Buffer.from(VALID_1X1_PNG_BASE64, 'base64');
    orphanPng[24] = 1; // keep valid header, write distinct fake blob directly into ledger+disk with valid hash
    assert.ok(orphanBytes.byteLength > 0);
    // Use uploadMediaImage with a slightly modified valid 1x1 PNG comment/tEXt? Simpler: create orphan unreferenced blob via media.ledger + blobStore
    const orphanHash = 'a'.repeat(64);
    await media.blobStore.writeBlob(Buffer.from(VALID_1X1_PNG_BASE64, 'base64'), orphanHash, 'png');
    media.ledger.upsertBlob({ hash: orphanHash, ext: 'png', mimeType: 'image/png', bytes: 68, width: 1, height: 1, label: 'orphan' });

    // 1. GET /api/maintenance/storage
    const invRes = await fetch(`${addr.baseUrl}/api/maintenance/storage`);
    assert.equal(invRes.status, 200);
    const invJson = (await invRes.json()) as { ok: boolean; data: { tables: { messages: { rowCount: number; contentBytes: number; trajectoryMessageCount: number }; managedHarnessRuns: { terminalCompactableCount: number }; groupDispatchJobs: { exists: boolean } }; processMemory: { rssBytes: number }; sqliteFiles: { sqliteBytes: number } } };
    assert.equal(invJson.ok, true);
    assert.equal(invJson.data.tables.messages.rowCount, 3);
    assert.ok(invJson.data.tables.messages.contentBytes > 0);
    assert.equal(invJson.data.tables.messages.trajectoryMessageCount, 3);
    assert.equal(invJson.data.tables.managedHarnessRuns.terminalCompactableCount, 3);
    assert.equal(invJson.data.tables.groupDispatchJobs.exists, true);
    assert.ok(invJson.data.processMemory.rssBytes > 0);
    assert.ok(invJson.data.sqliteFiles.sqliteBytes > 0);

    // 2. POST /api/maintenance/prune (default dryRun: true!)
    const dryRes = await fetch(`${addr.baseUrl}/api/maintenance/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pruneStreamEvents: true, retainStreamEvents: 10,
        pruneTurnFileSnapshots: true, retainSnapshotDays: 7,
        pruneManagedHarnessPayloads: true, retainRunDays: 7,
        pruneMessageTrajectories: true, retainTrajectoryDays: 14,
        gcOrphanMediaBlobs: true,
        vacuum: true,
      }),
    });
    assert.equal(dryRes.status, 200);
    const dryJson = (await dryRes.json()) as { ok: boolean; data: { dryRun: boolean; streamEvents: { candidateCount: number; deletedCount: number }; turnFileSnapshots: { candidateCount: number; affectedCount: number }; managedHarnessPayloads: { candidateCount: number; affectedCount: number }; messageTrajectories: { candidateCount: number; affectedCount: number; skippedSyntheticCount: number }; mediaBlobs: { candidateCount: number }; vacuum: { status: string; executed: boolean } } };
    assert.equal(dryJson.data.dryRun, true);
    assert.ok(dryJson.data.streamEvents.candidateCount >= 15);
    assert.equal(dryJson.data.streamEvents.deletedCount, 0);
    assert.equal(dryJson.data.turnFileSnapshots.candidateCount, 1);
    assert.equal(dryJson.data.turnFileSnapshots.affectedCount, 0);
    assert.equal(dryJson.data.managedHarnessPayloads.candidateCount, 2);
    assert.equal(dryJson.data.managedHarnessPayloads.affectedCount, 0);
    assert.equal(dryJson.data.messageTrajectories.candidateCount, 1);
    assert.equal(dryJson.data.messageTrajectories.skippedSyntheticCount, 1);
    assert.equal(dryJson.data.mediaBlobs.candidateCount, 1);
    assert.equal(dryJson.data.vacuum.status, 'busy');
    assert.equal(dryJson.data.vacuum.executed, false);

    // 3. Apply prune (dryRun: false)
    const applyRes = await fetch(`${addr.baseUrl}/api/maintenance/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: false,
        pruneStreamEvents: true, retainStreamEvents: 10,
        pruneTurnFileSnapshots: true, retainSnapshotDays: 7,
        pruneManagedHarnessPayloads: true, retainRunDays: 7,
        pruneMessageTrajectories: true, retainTrajectoryDays: 14,
        conversationId: conv.id,
        gcOrphanMediaBlobs: true,
      }),
    });
    assert.equal(applyRes.status, 200);
    const applyJson = (await applyRes.json()) as { ok: boolean; data: { dryRun: boolean; streamEvents: { remainingCount: number }; turnFileSnapshots: { affectedCount: number }; managedHarnessPayloads: { affectedCount: number }; messageTrajectories: { affectedCount: number; skippedSyntheticCount: number }; mediaBlobs: { removedHashes: string[] } } };
    assert.equal(applyJson.data.dryRun, false);
    assert.equal(applyJson.data.streamEvents.remainingCount, 10);
    assert.equal(applyJson.data.turnFileSnapshots.affectedCount, 1);
    assert.equal(applyJson.data.managedHarnessPayloads.affectedCount, 2);
    assert.equal(applyJson.data.messageTrajectories.affectedCount, 1);
    assert.equal(applyJson.data.messageTrajectories.skippedSyntheticCount, 1);
    assert.deepEqual(applyJson.data.mediaBlobs.removedHashes, [orphanHash]);

    // Now settle run-protect-running and verify idle vacuum dry_run -> completed
    store.db.prepare("UPDATE managed_harness_runs SET status = 'aborted' WHERE run_id = 'run-protect-running'").run();
    const vacDryRes = await fetch(`${addr.baseUrl}/api/maintenance/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vacuum: true }),
    });
    assert.equal(vacDryRes.status, 200);
    const vacDryJson = (await vacDryRes.json()) as { data: { dryRun: boolean; vacuum: { status: string; executed: boolean } } };
    assert.equal(vacDryJson.data.dryRun, true);
    assert.equal(vacDryJson.data.vacuum.status, 'dry_run');
    assert.equal(vacDryJson.data.vacuum.executed, false);

    const vacApplyRes = await fetch(`${addr.baseUrl}/api/maintenance/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: false, vacuum: true }),
    });
    assert.equal(vacApplyRes.status, 200);
    const vacApplyJson = (await vacApplyRes.json()) as { data: { dryRun: boolean; vacuum: { status: string; executed: boolean } } };
    assert.equal(vacApplyJson.data.dryRun, false);
    assert.equal(vacApplyJson.data.vacuum.status, 'completed');
    assert.equal(vacApplyJson.data.vacuum.executed, true);

    // Verify prose + ALL non-trajectory metadata + trajectoryRef preserved on msg-old-prose
    const oldProse = store.getMessageById('msg-old-prose');
    assert.equal(oldProse?.content, 'Important prose answer that MUST survive 100%.');
    assert.equal(oldProse?.meta?.trajectory, undefined);
    assert.deepEqual(oldProse?.meta?.trajectoryRef, { harness: 'agy', externalSessionId: 'ext-old', turnId: 't1' });
    for (const [k, v] of Object.entries(preservedMetaKeys)) {
      assert.deepEqual(oldProse?.meta?.[k], v, `Expected meta.${k} to be preserved`);
    }

    // Verify synthetic & fresh messages still have trajectory
    const oldSynthetic = store.getMessageById('msg-old-synthetic');
    assert.ok(oldSynthetic?.meta?.trajectory !== undefined);
    const freshMsg = store.getMessageById('msg-fresh');
    assert.ok(freshMsg?.meta?.trajectory !== undefined);

    // Verify managed run protection rules
    assert.equal(mhStore.getRun('run-compact-no-notify')?.finalOutput, 'final-run-compact-no-notify');
    assert.deepEqual(mhStore.getRun('run-compact-no-notify')?.toolCalls, []);
    assert.equal(mhStore.getRun('run-compact-no-notify')?.thinkingBuffer, '');
    assert.equal(mhStore.getRun('run-protect-unnotified')?.thinkingBuffer, 'think-buf');
    assert.equal(mhStore.getRun('run-protect-running')?.thinkingBuffer, 'think-buf');
    assert.equal(mhStore.getRun('run-protect-fresh')?.thinkingBuffer, 'think-buf');

    // Verify dropTrajectoryRef opt-in
    const dropRefRes = await fetch(`${addr.baseUrl}/api/maintenance/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: false, pruneMessageTrajectories: true, retainTrajectoryDays: 14, dropTrajectoryRef: true }),
    });
    assert.equal(dropRefRes.status, 200);
    assert.equal(store.getMessageById('msg-old-prose')?.meta?.trajectoryRef, undefined);
    assert.ok(store.getMessageById('msg-old-synthetic')?.meta?.trajectoryRef !== undefined);
  });

  it('protects active DB sessions in orphan AGY/Claude GC and blocks vacuum when daemon is busy', async () => {
    const sb = createSandbox('mbot-a209-gc-');
    const daemon = makeTestDaemon(sb);
    const addr = await daemon.start();
    const { store } = daemon.service;
    const conv = await daemon.service.createConversation({
      kind: 'group', title: 'GC Group', replyMode: 'lead', cwd: sb.root, members: [{ partnerId: 'coder', harness: 'agy', role: 'lead' }],
    });

    const nowMs = Date.now();
    const oldDate = new Date(nowMs - 10 * 86_400_000);
    const nowIso = new Date(nowMs).toISOString();

    // Active references in DB across the 4 protection queries
    store.upsertPartnerScopeSession({
      scopeKey: `${conv.id}::main::coder`, conversationId: conv.id, threadId: null, partnerId: 'coder',
      harness: 'agy', daemonSessionId: 'ds-gc-1', externalSessionId: 'sess-active-pts', runtimeEpochSha256: 'sha', updatedAt: nowIso,
    });
    const epochStore = new EpochStore(store.db);
    seedEpoch(epochStore, conv.id, 'coder', 'sess-active-epoch', 'agy', 0);
    seedEpoch(epochStore, conv.id, 'coder2', 'sess-closed-epoch', 'agy', 0);
    epochStore.rotateEpoch({ conversationId: conv.id, partnerId: 'coder2', endEntrySeq: 5, harness: 'agy' });
    new CompanionSessionStore(store.db).upsert({
      conversationId: conv.id, daemonSessionId: 'ds-comp', externalSessionId: 'sess-active-companion', harness: 'agy',
      model: null, cumulativeTokens: 0, updatedAt: nowIso,
    });
    seedManagedRun(new ManagedHarnessStore(store.db), {
      runId: 'run-queued', parentConversationId: conv.id, daemonSessionId: 'ds-mh-q',
      externalSessionId: 'sess-active-managed', status: 'running', cwd: sb.root,
    });
    store.db.prepare("UPDATE managed_harness_runs SET status = 'queued' WHERE run_id = 'run-queued'").run();

    // AGY brain dirs + Claude project dirs
    const brainRoot = path.join(sb.stateDir, 'engines', 'antigravity', 'accounts', 'acc-1', '.gemini', 'antigravity-cli', 'brain');
    for (const id of ['sess-active-pts', 'sess-active-epoch', 'sess-active-companion', 'sess-active-managed', 'sess-closed-epoch', 'sess-orphan-old']) {
      const dir = path.join(brainRoot, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'trace.txt'), id);
      fs.utimesSync(dir, oldDate, oldDate);
    }

    const claudeProj = path.join(sb.stateDir, 'engines', 'claude', 'home', 'projects', '-demo');
    for (const id of ['sess-active-pts', 'sess-orphan-old']) {
      const trDir = path.join(claudeProj, id, 'tool-results');
      fs.mkdirSync(trDir, { recursive: true });
      const trFile = path.join(trDir, 'big.txt');
      fs.writeFileSync(trFile, 'output');
      fs.utimesSync(trFile, oldDate, oldDate);
      fs.utimesSync(trDir, oldDate, oldDate);
      const jsonl = path.join(claudeProj, `${id}.jsonl`);
      fs.writeFileSync(jsonl, '{"type":"user"}\n');
      fs.utimesSync(jsonl, oldDate, oldDate);
    }

    // Exported engine helper check
    assert.equal(typeof cleanupOrphanAgyBrainDirs, 'function');

    // Run GC via HTTP API (includeClaudeTranscripts defaults false -> .jsonl preserved!)
    const gcRes = await fetch(`${addr.baseUrl}/api/maintenance/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: false,
        gcOrphanAgyBrains: true,
        agyBrainMaxAgeDays: 7,
        gcOrphanClaudeArtifacts: true,
        claudeMinAgeDays: 7,
      }),
    });
    assert.equal(gcRes.status, 200);
    const gcJson = (await gcRes.json()) as { data: { agyBrains: { deletedCount: number }; claudeArtifacts: { deletedCount: number; includeTranscripts: boolean } } };
    assert.equal(gcJson.data.agyBrains.deletedCount, 2);
    assert.equal(gcJson.data.claudeArtifacts.deletedCount, 1);
    assert.equal(gcJson.data.claudeArtifacts.includeTranscripts, false);

    // Active protected dirs survive; closed-epoch & unreferenced expired orphans are deleted
    for (const id of ['sess-active-pts', 'sess-active-epoch', 'sess-active-companion', 'sess-active-managed']) {
      assert.equal(fs.existsSync(path.join(brainRoot, id)), true);
    }
    assert.equal(fs.existsSync(path.join(brainRoot, 'sess-closed-epoch')), false);
    assert.equal(fs.existsSync(path.join(brainRoot, 'sess-orphan-old')), false);
    assert.equal(fs.existsSync(path.join(claudeProj, 'sess-active-pts', 'tool-results')), true);
    assert.equal(fs.existsSync(path.join(claudeProj, 'sess-orphan-old', 'tool-results')), false);
    assert.equal(fs.existsSync(path.join(claudeProj, 'sess-orphan-old.jsonl')), true);

    // Busy guard on vacuum (active running managed run triggers health.activeManagedRuns > 0)
    seedManagedRun(new ManagedHarnessStore(store.db), {
      runId: 'run-busy-now', parentConversationId: conv.id, daemonSessionId: 'ds-busy',
      externalSessionId: null, status: 'running', cwd: sb.root,
    });
    const busyRes = await fetch(`${addr.baseUrl}/api/maintenance/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: false, vacuum: true }),
    });
    assert.equal(busyRes.status, 200);
    const busyJson = (await busyRes.json()) as { data: { vacuum: { status: string; executed: boolean } } };
    assert.equal(busyJson.data.vacuum.status, 'busy');
    assert.equal(busyJson.data.vacuum.executed, false);
  });
});
