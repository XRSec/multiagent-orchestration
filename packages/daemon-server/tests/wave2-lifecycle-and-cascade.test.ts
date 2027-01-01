/**
 * Purpose: Wave 2 backend regression suite covering trajectory cache retention, async idle pool closing, orphan session reaping, stale dispatch reconciliation, cascade delete, and memory curation budget capping.
 * Context: Guards all Wave 2 lifecycle, leak, and data-retention fixes under deterministic in-memory/tmp fixtures.
 * Exports/Usage: Executed via `node --test packages/daemon-server/tests/wave2-lifecycle-and-cascade.test.ts`.
 * Prerequisites: Node >= 22.18.0 (`node:test`, `node:assert/strict`), @multiagent/agent-bridge, and ../src/*.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DispatchJobStore } from '../src/blackboard/dispatch-job-store.ts';
import { computeGroupBudgetSummary } from '../src/blackboard/memory-curation-budget.ts';
import { buildDeltaPage } from '../src/blackboard/memory-curation-pagination.ts';
import { ManagedHarnessStore } from '../src/db/managed-harness-store.ts';
import { PendingQueueStore } from '../src/db/pending-queue-store.ts';
import { DaemonSqliteStore } from '../src/db/sqlite-store.ts';
import { TurnSnapshotStore } from '../src/db/turn-snapshot-store.ts';
import { buildCompletedTurnMeta } from '../src/imports/trajectory-cache-reader.ts';
import { reconcileStaleDispatchQueue } from '../src/orchestrator/dispatch-turn.ts';
import { GroupWakeCoalescer } from '../src/orchestrator/group-wake-coalescer.ts';
import { IdleReleaseWatcher } from '../src/orchestrator/idle-release-watcher.ts';
import { ManagedHarnessIdlePool } from '../src/orchestrator/managed-harness-idle-pool.ts';
import { WorkbenchSettingsStore } from '../src/settings/settings-store.ts';
import { DEFAULT_IDLE_RELEASE_SETTINGS, buildScopeKey } from '../src/index.ts';
import type { ManagedHarnessRunRecord, WorkbenchSettings } from '../src/contracts.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await Promise.resolve(cleanups.pop()?.());
});

describe('Wave 2 backend regressions', () => {
  it('buildCompletedTurnMeta preserves multi-segment trajectories while omitting single-text-only blobs on disk', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-w2-traj-'));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const claudeProj = path.join(tmpRoot, '-repo');
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(path.join(claudeProj, 'sess-1.jsonl'), '{"type":"user"}\n', 'utf8');

    const store = { getConversation: () => ({ cwd: '/repo' }) };
    const singleText = buildCompletedTurnMeta({
      store,
      conversationId: 'c1',
      partnerId: 'lead',
      harness: 'claude-code',
      externalSessionId: 'sess-1',
      turnId: 't1',
      trajectory: { thinking: 'Only thinking', toolCalls: [] },
      roots: { claudeProjectsDir: tmpRoot },
    });
    assert.equal(singleText.trajectory, undefined);

    const multiSeg = buildCompletedTurnMeta({
      store,
      conversationId: 'c1',
      partnerId: 'lead',
      harness: 'claude-code',
      externalSessionId: 'sess-1',
      turnId: 't2',
      trajectory: {
        thinking: 'Checking',
        toolCalls: [{ toolCallId: 'tc1', canonicalName: 'read_file', kind: 'native', toolName: 'read_file', arguments: { Path: 'a.ts' }, status: 'completed', summary: 'Read a.ts' }],
        segments: [
          { kind: 'tools', callIds: ['tc1'], startedAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T00:00:01Z' },
          { kind: 'text', text: 'Done.', startedAt: '2026-12-23T00:00:02Z', updatedAt: '2026-12-23T00:00:03Z' },
        ],
      },
      roots: { claudeProjectsDir: tmpRoot },
    });
    const traj = multiSeg.trajectory as { segments?: unknown[]; toolCalls: Array<{ summary?: string }> } | undefined;
    assert.ok(traj);
    assert.equal(traj.segments?.length, 2);
    assert.equal(traj.toolCalls[0]?.summary, 'Read a.ts');
  });

  it('ManagedHarnessIdlePool.closeAll awaits async handle closures before resolving', async () => {
    const pool = new ManagedHarnessIdlePool({ ttlMs: 60_000, maxEntries: 4 });
    let closeFinished = false;
    const fakeHandle = {
      sessionId: 'sess-idle-1',
      close: async () => {
        await new Promise((r) => setTimeout(r, 25));
        closeFinished = true;
      },
    } as never;
    const parked = pool.park({
      runId: 'run-1',
      handle: fakeHandle,
      identity: { harness: 'agy', providerId: null, agyAccountId: null, geminiDir: null, binaryPathOverride: null },
    });
    assert.equal(parked, true);
    await pool.closeAll();
    assert.equal(closeFinished, true);
  });

  it('IdleReleaseWatcher reaps unowned resumable orphan broker sessions at >= primaryMinutes and enforces 30m non-resumable floor', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbot-w2-idle-'));
    cleanups.push(() => fs.rmSync(stateDir, { recursive: true, force: true }));
    let nowMs = 1_000_000;
    const closedOrphans: string[] = [];
    const baseSettings = new WorkbenchSettingsStore({ stateDir, workspaceRoot: '/repo' }).getSettings();
    const settings: WorkbenchSettings = {
      ...baseSettings,
      idleRelease: { ...DEFAULT_IDLE_RELEASE_SETTINGS, primaryMinutes: 15, companionMinutes: 5 },
    };
    const fakeBroker = {
      async listSessions() {
        return [
          { daemonSessionId: 'orphan-resumable', state: 'idle', harness: 'agy', partnerId: 'p1', externalSessionId: 'ext-1', cwd: '/repo', lastSeq: 1, activeTurnId: null, pendingPermissions: [] },
          { daemonSessionId: 'orphan-nores', state: 'idle', harness: 'agy', partnerId: 'p1', cwd: '/repo', lastSeq: 1, activeTurnId: null, pendingPermissions: [] },
        ].filter((s) => !closedOrphans.includes(s.daemonSessionId));
      },
      async request(method: string, params?: { daemonSessionId?: string }) {
        if (method === 'session.close' && params?.daemonSessionId) closedOrphans.push(params.daemonSessionId);
        return {};
      },
    } as never;
    const watcher = new IdleReleaseWatcher({
      getSettings: () => settings,
      listPrimaryCandidates: () => [],
      closePrimarySession: async () => false,
      listLivePrimaryDaemonIds: () => [],
      listLiveCompanionDaemonIds: () => [],
      hasKnownScopeDaemonSession: () => false,
      getQueuedMessageCount: () => 0,
      listPendingPermissions: () => [],
      listManagedHarnesses: () => [],
      listRoutines: () => [],
      getConversation: () => undefined,
      getBrokerClientIfConnected: () => fakeBroker,
      scanIntervalMs: 0,
      now: () => nowMs,
    });
    await watcher.scanNow();
    assert.deepEqual(closedOrphans, []);
    nowMs += 16 * 60_000;
    await watcher.scanNow();
    assert.deepEqual(closedOrphans, ['orphan-resumable']);
    nowMs += 15 * 60_000;
    await watcher.scanNow();
    assert.deepEqual(closedOrphans, ['orphan-resumable', 'orphan-nores']);
  });

  it('reconcileStaleDispatchQueue transitions stale running/waiting dispatch jobs cleanly', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const now = '2026-12-23T00:00:00.000Z';
    store.upsertPartner({
      partnerId: 'lead', name: 'lead', description: 'lead', defaultHarness: 'agy',
      modelTier: 'flash', allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'x', updatedAt: now,
    });
    store.createConversation({
      id: 'conv-rec', kind: 'group', title: 'Group', replyMode: 'lead', cwd: '/repo', keepAlive: true,
      members: [{ conversationId: 'conv-rec', partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });
    const jobStore = new DispatchJobStore(store.db);
    const job = jobStore.createJob({
      conversationId: 'conv-rec', threadId: null, cwd: '/repo', parentPartnerId: 'lead', targetPartnerId: 'coder',
      targetKind: 'subagent', runId: 'missing-run', mode: 'write', writePaths: ['src'], delivery: 'new', status: 'queued',
      title: 'Fix', brief: 'Fix bug',
    });
    jobStore.updateJob(job.id, { status: 'running' });

    const settled: string[] = [];
    const count = reconcileStaleDispatchQueue({
      store,
      jobStore,
      getManagedRun: (): ManagedHarnessRunRecord | undefined => undefined,
      isPartnerRunning: () => false,
      clearTouched: () => {},
      emitSnapshot: (cid) => settled.push(cid),
      drainCwd: () => {},
    });
    assert.equal(count, 1);
    assert.deepEqual(settled, ['conv-rec']);
    assert.equal(jobStore.getJob(job.id)?.status, 'failed');
  });

  it('deleteConversationCascade wipes all secondary dispatch, managed-run, wake, snapshot, stream, and queue tables', () => {
    const store = new DaemonSqliteStore(':memory:');
    cleanups.push(() => store.close());
    const now = '2026-12-23T00:00:00.000Z';
    store.upsertPartner({
      partnerId: 'lead', name: 'lead', description: 'lead', defaultHarness: 'agy',
      modelTier: 'flash', allowedTools: [], skills: [], mcpServers: [], runtimeEpochSha256: 'x', updatedAt: now,
    });
    const convId = 'conv-cascade';
    store.createConversation({
      id: convId, kind: 'group', title: 'Cascade Group', replyMode: 'lead', cwd: '/repo', keepAlive: true,
      members: [{ conversationId: convId, partnerId: 'lead', harness: 'agy', role: 'lead', position: 0, lastSeenSeq: 0 }],
      createdAt: now, updatedAt: now,
    });
    const jobStore = new DispatchJobStore(store.db);
    const managedStore = new ManagedHarnessStore(store.db);
    const pendingQueue = new PendingQueueStore(store.db);
    new TurnSnapshotStore(store.db);
    new GroupWakeCoalescer({ db: store.db });

    const job = jobStore.createJob({
      conversationId: convId, threadId: null, cwd: '/repo', parentPartnerId: 'lead', targetPartnerId: 'coder',
      targetKind: 'subagent', runId: 'run-c1', mode: 'read_only', writePaths: [], delivery: 'new', status: 'queued',
      title: 'Read', brief: 'Inspect',
    });
    jobStore.createQuestion({ jobId: job.id, conversationId: convId, threadId: null, fromPartnerId: 'coder', toLeadId: 'lead', question: 'Q?' });
    managedStore.upsertRun({
      runId: 'run-c1', parentConversationId: convId, parentThreadId: null, parentPartnerId: 'lead',
      daemonSessionId: 'ds-c1', externalSessionId: null, harness: 'agy', role: 'coder', title: 'Read',
      cwd: '/repo', requestedModel: null, resolvedModel: 'gemini-4-flash', modelSource: 'workbench-default',
      effortLevel: 'high', permissionMode: 'bypass', status: 'completed', brokerManaged: true, prompt: 'go',
      thinkingBuffer: '', textBuffer: '', toolCalls: [], finalOutput: 'ok', errorMessage: null,
      contextTokens: 0, startedAt: now, updatedAt: now, completedAt: now, durationMs: 100,
    });
    const scopeKey = buildScopeKey(convId, null, 'lead');
    pendingQueue.replaceScopeQueue(scopeKey, [{
      messageId: 'q1', senderId: 'user', recipientId: scopeKey, text: 'queued', deliveryMode: 'queue', createdAt: now, updatedAt: now,
    }]);
    store.appendStreamEvent({ conversationId: convId, payload: { type: 'conversation_deleted', conversationId: convId } });
    store.appendStreamEvent({ conversationId: convId, payload: { type: 'message_deleted', conversationId: convId, messageId: 'm0' } as never });
    store.db.prepare('INSERT INTO turn_file_snapshots (id, conversation_id, thread_id, user_message_id, message_row_id, cwd, is_git, dirty_files_json, created_at) VALUES (?, ?, NULL, ?, ?, ?, 0, ?, ?)').run('snap-1', convId, 'm1', 1, '/repo', '[]', now);
    store.db.prepare('INSERT INTO group_workflows (id, conversation_id, name, stages_json, updated_at) VALUES (?, ?, ?, ?, ?)').run('wf-1', convId, 'wf', '[]', now);
    store.db.prepare('INSERT INTO group_workflow_runs (run_id, conversation_id, workflow_id, workflow_name, status, stages_json, stage_states_json, activated_by, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('wfr-1', convId, 'wf-1', 'wf', 'running', '[]', '{}', 'lead', now, now);
    store.db.prepare('INSERT INTO group_pending_wakes (wake_key, conversation_id, partner_id, latest_user_message_id, count, latest_content_preview, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)').run('wk-1', convId, 'lead', 'm1', 'hi', now);

    const res = store.deleteConversationCascade(convId);
    assert.equal(res.deletedId, convId);

    for (const [table, col] of [
      ['turn_file_snapshots', 'conversation_id'], ['group_dispatch_jobs', 'conversation_id'],
      ['group_worker_questions', 'conversation_id'], ['group_workflows', 'conversation_id'], ['group_workflow_runs', 'conversation_id'],
      ['group_pending_wakes', 'conversation_id'], ['managed_harness_runs', 'parent_conversation_id'],
    ] as const) {
      const row = store.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${col} = ?`).get(convId) as { cnt: number };
      assert.equal(row.cnt, 0, `Expected ${table} to be cleared by cascade`);
    }
    const nonLifecycleStreamCnt = store.db.prepare("SELECT COUNT(*) AS cnt FROM stream_events WHERE conversation_id = ? AND json_extract(payload_json, '$.type') != 'conversation_deleted'").get(convId) as { cnt: number };
    assert.equal(nonLifecycleStreamCnt.cnt, 0);
    const tombstoneStreamCnt = store.db.prepare("SELECT COUNT(*) AS cnt FROM stream_events WHERE conversation_id = ? AND json_extract(payload_json, '$.type') = 'conversation_deleted'").get(convId) as { cnt: number };
    assert.equal(tombstoneStreamCnt.cnt, 1);
    const qCnt = store.db.prepare("SELECT COUNT(*) AS cnt FROM pending_queue_items WHERE scope_key LIKE 'conv-cascade::%'").get() as { cnt: number };
    assert.equal(qCnt.cnt, 0);
  });

  it('buildDeltaPage enforces strict maxBytes cap even when memories payload dominates budget', () => {
    const largeMemories = { summaries: Array.from({ length: 30 }, (_, i) => ({ key: `M-${i}`, content: 'M'.repeat(850) })) };
    const evidence = Array.from({ length: 20 }, (_, i) => ({
      evidenceId: `e-${i}`, kind: 'message', content: 'E'.repeat(900), createdAt: `2026-12-23T00:00:${String(i).padStart(2, '0')}Z`,
    }));
    const page = buildDeltaPage({
      allEvidence: evidence,
      memories: largeMemories,
      budget: computeGroupBudgetSummary([]),
      snapshotBound: 'snap-b',
      lastEvidenceId: 'e-19',
      start: 0,
      limit: 50,
      maxBytes: 40_000,
      includeMemories: true,
      hasBacklog: false,
      remainingCount: evidence.length,
    });
    const encodedBytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
    assert.ok(encodedBytes <= 40_000, `Expected encoded delta page <= 40000 bytes, got ${encodedBytes}`);
  });
});
